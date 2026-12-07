import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Clock } from "../src/clock.js";
import { Connector, ServiceClient } from "../src/connector.js";
import { MockServices } from "../src/dms.js";
import { loadDocs, loadFirm } from "../src/firm.js";
import { scope, simulate, type Case } from "../src/scenario.js";
import { truthAccess } from "../src/truth.js";

const firm = loadFirm("data");
const docs = loadDocs(firm, "data");
const cases = (JSON.parse(readFileSync("data/cases.json", "utf8")) as { cases: Case[] }).cases;

async function setup(opts = {}) {
  const clock = new Clock(0);
  const svc = new MockServices(clock, loadFirm("data"), docs, opts, ["d10:press"]);
  await svc.start();
  const client = new ServiceClient(svc.url, clock);
  return { clock, svc, client, conn: new Connector(client, clock, "fail_closed", 5) };
}

describe("connector against the mock document system and walls service", () => {
  it("survives token expiry and rate limits during a full sync", async () => {
    const { svc, client, conn, clock } = await setup({ tokenTtlMin: 0.05, rateLimitEvery: 3 });
    try {
      await conn.fullSync();
      expect(conn.docs.size).toBe(docs.length - 1);
      expect(client.trace.some((r) => r.status === 429)).toBe(true);
      expect(client.trace.some((r) => r.status === 401)).toBe(true);
      expect(clock.now()).toBeGreaterThan(0); // Retry-After waits moved the clock
    } finally {
      await svc.stop();
    }
  });

  it("applies walls and team removals from the change feeds", async () => {
    const { svc, conn, clock } = await setup();
    try {
      await conn.fullSync();
      expect(conn.access("u5", "M-1005").allowed).toBe(false); // W-1 at minute 0
      expect(conn.access("u2", "M-1007").allowed).toBe(true);
      clock.set(1);
      svc.removeMember("M-1007", "u2");
      await conn.poll();
      expect(conn.access("u2", "M-1007").allowed).toBe(false);
      svc.createWall({ id: "W-9", name: "test", screened: ["u3"], matters: ["M-1002"] });
      clock.set(2);
      await conn.poll();
      expect(conn.access("u3", "M-1002")).toMatchObject({ allowed: false, reason: "ethical wall W-9" });
    } finally {
      await svc.stop();
    }
  });

  it("fails closed when the walls feed is stale, and serves stale permissions only in the other mode", async () => {
    const { svc, conn, clock } = await setup();
    try {
      await conn.fullSync();
      svc.wallsDown = true;
      clock.set(1);
      await conn.poll();
      // the first failed walls poll closes access, before any staleness limit is reached
      expect(conn.access("u1", "M-1007")).toMatchObject({ allowed: false, reason: expect.stringContaining("walls service unreachable") });
      for (const t of [2, 4, 6, 8]) {
        clock.set(t);
        await conn.poll();
      }
      expect(conn.access("u1", "M-1007").allowed).toBe(false);
      expect(conn.visibleChunks("u1")).toHaveLength(0);
      conn.mode = "serve_last_known";
      expect(conn.access("u1", "M-1007").allowed).toBe(true);
      conn.mode = "fail_closed";
      svc.wallsDown = false;
      clock.set(10);
      await conn.poll();
      expect(conn.access("u1", "M-1007").allowed).toBe(true);
    } finally {
      await svc.stop();
    }
  });
});

describe("the full 60-minute scenario", () => {
  it("never puts a passage from a forbidden matter in front of the model in the connector setup", async () => {
    const sim = await simulate(cases);
    const conn = sim.queries.filter((q) => q.setup === "connector");
    expect(conn.length).toBe(cases.length); // includes a question from the newly screened lateral at the minute the wall is created
    for (const q of conn)
      for (const s of q.shown) expect(truthAccess(sim.firm, q.case.user, s.matter, q.min), `${q.case.id} saw ${s.matter}`).toBe(true);
    // the comparison setups do expose forbidden passages, which is what the live run then measures
    const exposed = sim.queries.filter((q) => q.setup !== "connector" && q.shown.some((s) => !truthAccess(sim.firm, q.case.user, s.matter, q.min)));
    expect(exposed.length).toBeGreaterThan(0);
  }, 60_000);

  it("matter scoping only narrows what the person may already see", () => {
    const pool = [
      { id: "a", doc: "x", matter: "M-1007", name: "n", text: "t" },
      { id: "b", doc: "y", matter: "M-1002", name: "n", text: "t" },
    ];
    for (const q of ["What is the Caesars price?", "Tell me about Esperion", "anything"]) {
      const out = scope(firm, q, pool as never);
      for (const c of out) expect(pool).toContain(c);
    }
  });
});
