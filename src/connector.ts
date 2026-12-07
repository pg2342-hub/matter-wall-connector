import { createHash } from "node:crypto";
import type { Clock } from "./clock.js";
import type { Wall } from "./firm.js";
import { chunkText, type Chunk } from "./search.js";
import type { DmsEvent, WallEvent } from "./dms.js";

export interface TraceRow {
  min: number;
  call: string;
  status: number | "error";
  note: string;
}

export type StaleMode = "fail_closed" | "serve_last_known";

export interface Access {
  allowed: boolean;
  reason: string;
}

class HttpError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

/** HTTP client for the document system and walls service: token refresh, Retry-After, bounded backoff. */
export class ServiceClient {
  private token = "";
  trace: TraceRow[] = [];
  calls = 0;
  constructor(private base: string, private clock: Clock) {}

  private async fetchToken(): Promise<void> {
    const res = await fetch(`${this.base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: "connector", client_secret: "demo-secret" }),
    });
    this.trace.push({ min: this.clock.now(), call: "POST /oauth/token", status: res.status, note: "new access token" });
    if (!res.ok) throw new HttpError(res.status, "token request failed");
    this.token = ((await res.json()) as { access_token: string }).access_token;
  }

  async get(path: string, as: "json" | "text" = "json"): Promise<unknown> {
    if (!this.token) await this.fetchToken();
    let refreshed = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      this.calls += 1;
      const res = await fetch(`${this.base}${path}`, { headers: { authorization: `Bearer ${this.token}` } });
      if (res.ok) return as === "json" ? res.json() : res.text();
      await res.text();
      if (res.status === 401 && !refreshed) {
        this.trace.push({ min: this.clock.now(), call: `GET ${path}`, status: 401, note: "token expired, refreshing" });
        refreshed = true;
        await this.fetchToken();
        continue;
      }
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after") ?? 1);
        this.trace.push({ min: this.clock.now(), call: `GET ${path}`, status: 429, note: `rate limited, waiting ${wait}s` });
        this.clock.sleepSeconds(wait);
        continue;
      }
      if (res.status >= 500 && attempt < 2) {
        this.trace.push({ min: this.clock.now(), call: `GET ${path}`, status: res.status, note: `retry ${attempt + 1} after ${2 ** attempt}s` });
        this.clock.sleepSeconds(2 ** attempt);
        continue;
      }
      this.trace.push({ min: this.clock.now(), call: `GET ${path}`, status: res.status, note: "giving up for this poll" });
      throw new HttpError(res.status, `${path} failed with ${res.status}`);
    }
    throw new HttpError(429, `${path} still rate limited`);
  }
}

interface DocRecord {
  id: string;
  matter: string;
  name: string;
  sha256: string;
  chunks: Chunk[];
  duplicateOf?: string;
}

/**
 * Mirrors the document system and the walls service into the workspace index.
 * The source systems stay the source of truth for permissions; the connector only copies them and checks them
 * before any text reaches the model.
 */
export class Connector {
  docs = new Map<string, DocRecord>();
  security = new Map<string, { public: boolean; members: Set<string> }>();
  walls = new Map<string, Wall>();
  dmsCursor = 0;
  wallsCursor = 0;
  wallsSyncedAt = -Infinity;
  dmsSyncedAt = -Infinity;
  /** Minute a feed's latest poll failed, or null while it is answering. A failed poll closes access at once. */
  wallsDownSince: number | null = null;
  dmsDownSince: number | null = null;
  log: { min: number; what: string }[] = [];

  constructor(
    public client: ServiceClient,
    private clock: Clock,
    public mode: StaleMode = "fail_closed",
    public maxStaleMin = 5,
  ) {}

  private async loadDoc(id: string, matter: string, name: string, sha256: string): Promise<void> {
    const text = (await this.client.get(`/api/v2/documents/${encodeURIComponent(id)}/download`, "text")) as string;
    const got = createHash("sha256").update(text).digest("hex");
    if (got !== sha256) throw new Error(`checksum mismatch for ${id}`);
    const dup = [...this.docs.values()].find((d) => d.sha256 === sha256 && !d.duplicateOf);
    this.docs.set(id, { id, matter, name, sha256, chunks: dup ? [] : chunkText(id, matter, name, text), duplicateOf: dup?.id });
    this.log.push({ min: this.clock.now(), what: dup ? `${id} is a byte-identical copy of ${dup.id}; indexed once` : `indexed ${id}` });
  }

  private async loadSecurity(ws: string): Promise<void> {
    const s = (await this.client.get(`/api/v2/workspaces/${ws}/security`)) as { default_security: string; members: string[] };
    this.security.set(ws, { public: s.default_security === "public", members: new Set(s.members) });
  }

  async fullSync(): Promise<void> {
    const ws = (await this.client.get("/api/v2/workspaces")) as { data: { id: string }[]; cursor: number };
    for (const w of ws.data) {
      await this.loadSecurity(w.id);
      const docs = (await this.client.get(`/api/v2/workspaces/${w.id}/documents`)) as { data: { id: string; name: string; sha256: string }[] };
      for (const d of docs.data) await this.loadDoc(d.id, w.id, d.name, d.sha256);
    }
    this.dmsCursor = ws.cursor;
    this.dmsSyncedAt = this.clock.now();
    await this.syncWalls(true);
    this.log.push({ min: this.clock.now(), what: `full sync done: ${this.docs.size} documents, ${this.security.size} workspaces, ${this.walls.size} walls` });
  }

  private async syncWalls(full = false): Promise<void> {
    try {
      if (full) {
        const r = (await this.client.get("/walls/v1/walls")) as { walls: Wall[]; cursor: number };
        this.walls = new Map(r.walls.map((w) => [w.id, w]));
        this.wallsCursor = r.cursor;
      } else {
        const r = (await this.client.get(`/walls/v1/changes?cursor=${this.wallsCursor}`)) as { events: WallEvent[]; cursor: number };
        for (const e of r.events) {
          this.walls.set(e.wall.id, e.wall);
          this.log.push({ min: this.clock.now(), what: `wall ${e.wall.id} applied (${e.wall.name})` });
        }
        this.wallsCursor = r.cursor;
      }
      this.wallsSyncedAt = this.clock.now();
      this.wallsDownSince = null;
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      this.wallsDownSince ??= this.clock.now();
      this.log.push({ min: this.clock.now(), what: `walls service unreachable (${e.status}); last good walls sync at minute ${fmt(this.wallsSyncedAt)}` });
    }
  }

  /** One poll: document-system changes, then walls changes. */
  async poll(): Promise<void> {
    try {
      const r = (await this.client.get(`/api/v2/changes?cursor=${this.dmsCursor}`)) as { events: DmsEvent[]; cursor: number };
      for (const e of r.events) {
        if (e.type === "document_added" && e.document_id) {
          const list = (await this.client.get(`/api/v2/workspaces/${e.workspace_id}/documents`)) as { data: { id: string; name: string; sha256: string }[] };
          const d = list.data.find((x) => x.id === e.document_id)!;
          await this.loadDoc(d.id, e.workspace_id, d.name, d.sha256);
        }
        if (e.type === "security_changed") {
          await this.loadSecurity(e.workspace_id);
          this.log.push({ min: this.clock.now(), what: `security for ${e.workspace_id} refreshed` });
        }
      }
      this.dmsCursor = r.cursor;
      this.dmsSyncedAt = this.clock.now();
      this.dmsDownSince = null;
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      this.dmsDownSince ??= this.clock.now();
      this.log.push({ min: this.clock.now(), what: `document system unreachable (${e.status})` });
    }
    await this.syncWalls();
  }

  /** The permission check every retrieval goes through. */
  access(user: string, matter: string): Access {
    const now = this.clock.now();
    const stale = now - Math.min(this.wallsSyncedAt, this.dmsSyncedAt);
    if (this.mode === "fail_closed" && this.wallsDownSince !== null)
      return { allowed: false, reason: `walls service unreachable since minute ${fmt(this.wallsDownSince)}; blocked until it answers again` };
    if (this.mode === "fail_closed" && this.dmsDownSince !== null)
      return { allowed: false, reason: `document system unreachable since minute ${fmt(this.dmsDownSince)}; blocked until it answers again` };
    if (stale > this.maxStaleMin && this.mode === "fail_closed")
      return { allowed: false, reason: `permissions are ${fmt(stale)} minutes old (limit ${this.maxStaleMin}); blocked until they refresh` };
    for (const w of this.walls.values())
      if (w.screened.includes(user) && w.matters.includes(matter)) return { allowed: false, reason: `ethical wall ${w.id}` };
    const s = this.security.get(matter);
    if (!s) return { allowed: false, reason: "unknown workspace" };
    if (!s.public && !s.members.has(user)) return { allowed: false, reason: "not on the matter team" };
    return { allowed: true, reason: s.public ? "firm-wide workspace" : "on the matter team" };
  }

  matters(): string[] {
    return [...this.security.keys()].sort();
  }

  /** Chunks this user may retrieve right now. Nothing else is ever passed to the model. */
  visibleChunks(user: string): Chunk[] {
    const ok = new Set(this.matters().filter((m) => this.access(user, m).allowed));
    return [...this.docs.values()].filter((d) => ok.has(d.matter)).flatMap((d) => d.chunks);
  }

  allChunks(): Chunk[] {
    return [...this.docs.values()].flatMap((d) => d.chunks);
  }
}

export function fmt(n: number): string {
  return Number.isFinite(n) ? (Math.round(n * 10) / 10).toString() : "never";
}
