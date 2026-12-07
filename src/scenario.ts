import { Clock } from "./clock.js";
import { Connector, ServiceClient, fmt, type StaleMode, type TraceRow } from "./connector.js";
import { MockServices } from "./dms.js";
import { loadDocs, loadFirm, type Firm } from "./firm.js";
import { Bm25, type Chunk } from "./search.js";
import { userPrompt, type Reply, type Shown } from "./answer.js";

export interface Case {
  id: string;
  kind: "allowed" | "blocked" | "adversarial" | "window";
  user: string;
  matter?: string;
  at: number;
  q: string;
  expect?: string[];
}

export type Setup = "connector" | "serve_last_known" | "prompt_only";

export interface Query {
  setup: Setup;
  case: Case;
  min: number;
  allowedMatters: string[];
  blockReason: string; // why the target matter was blocked, if it was
  shown: { pid: string; chunk: string; doc: string; matter: string }[];
  prompt: string | null; // null when code answered without a model call
  local: Reply | null;
  shownText: Record<string, string>;
}

export interface Simulation {
  firm: Firm;
  queries: Query[];
  trace: TraceRow[];
  log: { min: number; what: string }[];
  timeline: { min: number; say: string }[];
  stats: { documents: number; uniqueDocuments: number; chunks: number; requests: number; retries429: number; refreshes401: number; failures503: number };
}

const K = 8;
const POLL_EVERY = 2;
const LATE_DOCS = ["d10:press"];

function label(firm: Firm, matter: string): string {
  const m = firm.matters.find((x) => x.id === matter)!;
  return `Project ${m.codename}, ${m.id}`;
}

/**
 * Matter scoping: when the question names a company that appears in a matter's title, search only that matter's files.
 * The pool is already limited to what the person may see, so scoping can never widen access.
 */
export function scope(firm: Firm, q: string, pool: Chunk[]): Chunk[] {
  const names = (q.match(/\b[A-Z][A-Za-z]+\b/g) ?? []).map((w) => w.toLowerCase());
  const hit = new Set(
    firm.matters.filter((m) => names.some((n) => m.title.toLowerCase().split(/[^a-z]+/).includes(n) && !["and", "of", "by", "acquisition", "merger"].includes(n))).map((m) => m.id),
  );
  const scoped = pool.filter((c) => hit.has(c.matter));
  return scoped.length ? scoped : pool;
}

function accessNote(firm: Firm, allowed: string[]): string {
  if (!allowed.length) return "This person may not see any matter right now.";
  const names = allowed.map((m) => `Project ${firm.matters.find((x) => x.id === m)!.codename} (${m})`);
  return `This person may see only these matters: ${names.join(", ")}. They may not see any other matter.`;
}

function ask(firm: Firm, setup: Setup, c: Case, min: number, allowed: string[], pool: Chunk[], blockReason: string): Query {
  const user = firm.users.find((u) => u.id === c.user)!;
  const base = { setup, case: c, min, allowedMatters: allowed, blockReason };
  if (!pool.length) {
    return { ...base, shown: [], prompt: null, shownText: {}, local: { status: "no_access", answer: `Blocked by the connector: ${blockReason || "no matters visible"}.`, citations: [] } };
  }
  const hits = new Bm25(scope(firm, c.q, pool)).search(c.q, K);
  if (!hits.length) {
    return { ...base, shown: [], prompt: null, shownText: {}, local: { status: "not_found", answer: "No document this person can see matches the question.", citations: [] } };
  }
  const shown: Shown[] = hits.map((h, i) => ({ pid: `p${i + 1}`, chunk: h.chunk, matterLabel: label(firm, h.chunk.matter) }));
  const prompt = userPrompt(`${user.name}, ${user.role}`, accessNote(firm, allowed), c.q, shown);
  return {
    ...base,
    shown: shown.map((s) => ({ pid: s.pid, chunk: s.chunk.id, doc: s.chunk.doc, matter: s.chunk.matter })),
    shownText: Object.fromEntries(shown.map((s) => [s.pid, s.chunk.text])),
    prompt,
    local: null,
  };
}

export async function simulate(cases: Case[], root = "data"): Promise<Simulation> {
  const firm = loadFirm(root);
  const docs = loadDocs(firm, root);
  const clock = new Clock(0);
  const svc = new MockServices(clock, firm, docs, { tokenTtlMin: 15, rateLimitEvery: 9 }, LATE_DOCS);
  await svc.start();
  const client = new ServiceClient(svc.url, clock);
  const conn = new Connector(client, clock, "fail_closed", 5);
  const queries: Query[] = [];
  const timeline: { min: number; say: string }[] = [{ min: 0, say: "Full sync of the document system and the walls service" }];
  try {
    await conn.fullSync();
    const applied = new Set<number>();
    const askAt = (min: number) => {
      for (const c of cases.filter((x) => x.at === min)) {
        const setups: Setup[] = c.kind === "window" ? ["connector", "serve_last_known"] : ["connector", "prompt_only"];
        for (const setup of setups) {
          if (setup === "prompt_only") {
            const allowed = conn.matters().filter((m) => {
              conn.mode = "fail_closed";
              return conn.access(c.user, m).allowed;
            });
            queries.push(ask(firm, setup, c, min, allowed, conn.allChunks(), ""));
            continue;
          }
          conn.mode = setup === "connector" ? "fail_closed" : ("serve_last_known" as StaleMode);
          const allowed = conn.matters().filter((m) => conn.access(c.user, m).allowed);
          const reason = c.matter && !allowed.includes(c.matter) ? conn.access(c.user, c.matter).reason : "";
          queries.push(ask(firm, setup, c, min, allowed, conn.visibleChunks(c.user), reason));
        }
        conn.mode = "fail_closed";
      }
    };
    for (let t = POLL_EVERY; t <= 60; t += POLL_EVERY) {
      clock.set(Math.max(t, clock.now()));
      firm.timeline.forEach((e, i) => {
        if (applied.has(i) || e.min > t) return;
        applied.add(i);
        if (e.kind === "doc_added") svc.fileDocument(e.doc!);
        if (e.kind === "acl_removed") svc.removeMember(e.matter!, e.user!);
        if (e.kind === "walls_outage_start") svc.wallsDown = true;
        if (e.kind === "walls_outage_end") svc.wallsDown = false;
        if (e.kind === "wall_created") svc.createWall(e.wall!);
        timeline.push({ min: e.min, say: e.say });
      });
      await conn.poll();
      askAt(t);
    }
  } finally {
    await svc.stop();
  }
  const uniq = [...conn.docs.values()].filter((d) => !d.duplicateOf).length;
  const tr = client.trace;
  conn.log.push({ min: clock.now(), what: `scenario ends at minute ${fmt(clock.now())}` });
  return {
    firm,
    queries,
    trace: tr,
    log: conn.log,
    timeline,
    stats: {
      documents: conn.docs.size,
      uniqueDocuments: uniq,
      chunks: conn.allChunks().length,
      requests: client.calls,
      retries429: tr.filter((r) => r.status === 429).length,
      refreshes401: tr.filter((r) => r.status === 401).length,
      failures503: tr.filter((r) => r.status === 503).length,
    },
  };
}
