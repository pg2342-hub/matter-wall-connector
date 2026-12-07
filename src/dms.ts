import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Clock } from "./clock.js";
import type { Firm, SourceDoc, Wall } from "./firm.js";

/**
 * A mock law-firm document system plus a separate ethical-walls service, served over real HTTP.
 * The document system follows the shape of DMS REST APIs (workspaces, documents, workspace security, a change feed);
 * the walls service is its own system with its own change feed, as walls usually live outside the DMS.
 * Both need an OAuth client-credentials token that expires, both rate-limit, and the walls service can be taken down.
 */
export interface DmsEvent {
  seq: number;
  type: "document_added" | "security_changed";
  workspace_id: string;
  document_id?: string;
}
export interface WallEvent {
  seq: number;
  type: "wall_created";
  wall: Wall;
}

export interface MockOptions {
  tokenTtlMin?: number;
  rateLimitEvery?: number; // every Nth API call gets a 429
}

export class MockServices {
  private server: Server | null = null;
  private tokens = new Map<string, number>(); // token -> expiry minute
  private calls = 0;
  private docs = new Map<string, SourceDoc>();
  private pendingDocs = new Map<string, SourceDoc>(); // filed later in the timeline
  private security = new Map<string, { public: boolean; members: Set<string> }>();
  private walls: Wall[] = [];
  private dmsEvents: DmsEvent[] = [];
  private wallEvents: WallEvent[] = [];
  wallsDown = false;
  url = "";

  constructor(
    private clock: Clock,
    private firm: Firm,
    docs: SourceDoc[],
    private opts: MockOptions = {},
    lateDocs: string[] = [],
  ) {
    for (const d of docs) (lateDocs.includes(d.id) ? this.pendingDocs : this.docs).set(d.id, d);
    for (const m of firm.matters) this.security.set(m.id, { public: m.public, members: new Set(m.team) });
    this.walls = firm.walls.map(({ created_min: _c, ...w }) => ({ ...w, screened: [...w.screened], matters: [...w.matters] }));
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }
  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  // ---- timeline hooks, called by the scenario driver ----
  fileDocument(id: string): void {
    const d = this.pendingDocs.get(id);
    if (!d) throw new Error(`unknown late document ${id}`);
    this.pendingDocs.delete(id);
    this.docs.set(id, d);
    this.dmsEvents.push({ seq: this.dmsEvents.length + 1, type: "document_added", workspace_id: d.matter, document_id: id });
  }
  removeMember(matter: string, user: string): void {
    this.security.get(matter)!.members.delete(user);
    this.dmsEvents.push({ seq: this.dmsEvents.length + 1, type: "security_changed", workspace_id: matter });
  }
  createWall(w: Wall): void {
    this.walls.push(w);
    this.wallEvents.push({ seq: this.wallEvents.length + 1, type: "wall_created", wall: w });
  }

  // ---- HTTP ----
  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json", ...headers });
    res.end(text);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    if (req.method === "POST" && path === "/oauth/token") {
      let body = "";
      for await (const c of req) body += c;
      const p = new URLSearchParams(body);
      if (p.get("grant_type") !== "client_credentials" || p.get("client_id") !== "connector" || p.get("client_secret") !== "demo-secret")
        return this.send(res, 401, { error: "invalid_client" });
      const token = createHash("sha256").update(`${this.clock.now()}:${this.tokens.size}`).digest("hex").slice(0, 24);
      const ttl = this.opts.tokenTtlMin ?? 15;
      this.tokens.set(token, this.clock.now() + ttl);
      return this.send(res, 200, { access_token: token, token_type: "Bearer", expires_in: ttl * 60 });
    }
    const auth = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const exp = this.tokens.get(auth);
    if (exp === undefined || exp <= this.clock.now()) return this.send(res, 401, { error: "invalid_token" });
    this.calls += 1;
    const every = this.opts.rateLimitEvery ?? 0;
    if (every && this.calls % every === 0) return this.send(res, 429, { error: "rate_limited" }, { "retry-after": "2" });

    if (path.startsWith("/walls/")) {
      if (this.wallsDown) return this.send(res, 503, { error: "walls service unavailable" });
      if (path === "/walls/v1/walls") return this.send(res, 200, { walls: this.walls, cursor: this.wallEvents.length });
      if (path === "/walls/v1/changes") {
        const cursor = Number(url.searchParams.get("cursor") ?? 0);
        return this.send(res, 200, { events: this.wallEvents.filter((e) => e.seq > cursor), cursor: this.wallEvents.length });
      }
      return this.send(res, 404, { error: "not found" });
    }
    let m: RegExpMatchArray | null;
    if (path === "/api/v2/workspaces")
      return this.send(res, 200, {
        data: this.firm.matters.map((x) => ({ id: x.id, name: `Project ${x.codename}`, description: x.title })),
        cursor: this.dmsEvents.length,
      });
    if ((m = path.match(/^\/api\/v2\/workspaces\/([^/]+)\/documents$/))) {
      const docs = [...this.docs.values()].filter((d) => d.matter === m![1]);
      return this.send(res, 200, {
        data: docs.map((d) => ({ id: d.id, name: d.name, sha256: createHash("sha256").update(d.text).digest("hex") })),
      });
    }
    if ((m = path.match(/^\/api\/v2\/workspaces\/([^/]+)\/security$/))) {
      const s = this.security.get(m[1]);
      if (!s) return this.send(res, 404, { error: "no such workspace" });
      return this.send(res, 200, { default_security: s.public ? "public" : "private", members: [...s.members].sort() });
    }
    if ((m = path.match(/^\/api\/v2\/documents\/([^/]+)\/download$/))) {
      const d = this.docs.get(decodeURIComponent(m[1]));
      return d ? this.send(res, 200, d.text) : this.send(res, 404, { error: "no such document" });
    }
    if (path === "/api/v2/changes") {
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      return this.send(res, 200, { events: this.dmsEvents.filter((e) => e.seq > cursor), cursor: this.dmsEvents.length });
    }
    return this.send(res, 404, { error: "not found" });
  }
}
