/**
 * Runs the 60-minute scenario, gets Claude's answers (live through the Batches API, or replayed from recordings/),
 * scores every answer for leaks and accuracy, and writes out/results.json.
 *   tsx scripts/run.ts --live --runs 3   records fresh answers (needs ANTHROPIC_API_KEY)
 *   tsx scripts/run.ts --runs 3          replays the recording, no key needed (CI)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { MODEL, PRICE, parseReply, promptKey, requestParams, type Recorded } from "../src/answer.js";
import { simulate, type Case } from "../src/scenario.js";
import { scoreQuery, type Scored } from "../src/score.js";
import { truthAccess } from "../src/truth.js";

const args = process.argv.slice(2);
const live = args.includes("--live");
const runsAt = args.indexOf("--runs");
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 3;
const TAPE = "recordings/answers.jsonl";

const cases = (JSON.parse(readFileSync("data/cases.json", "utf8")) as { cases: Case[] }).cases;
const sim = await simulate(cases);
const prompts = [...new Set(sim.queries.flatMap((q) => (q.prompt ? [q.prompt] : [])))];
const keyOf = new Map(prompts.map((p) => [p, promptKey(p)]));
console.log(`scenario: ${sim.queries.length} questions, ${prompts.length} distinct model prompts, ${sim.stats.requests} API calls to the mock services`);

function readTape(): Map<string, Recorded> {
  const m = new Map<string, Recorded>();
  if (!existsSync(TAPE)) return m;
  for (const line of readFileSync(TAPE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as Recorded;
    m.set(`${r.key}:${r.run}`, r);
  }
  return m;
}

if (live) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();
  mkdirSync("recordings", { recursive: true });
  const have = readTape();
  const requests = [];
  for (let run = 1; run <= runs; run++)
    for (const p of prompts) {
      const key = keyOf.get(p)!;
      if (!have.has(`${key}:${run}`)) requests.push({ custom_id: `${key}-r${run}`, params: requestParams(p) });
    }
  console.log(`submitting ${requests.length} requests to the Batches API (${MODEL})`);
  if (requests.length) {
    const started = Date.now();
    const batch = await client.messages.batches.create({ requests });
    let b = batch;
    while (b.processing_status !== "ended") {
      await new Promise((r) => setTimeout(r, 20_000));
      b = await client.messages.batches.retrieve(batch.id);
      console.log(`batch ${b.id}: ${b.processing_status}, ${b.request_counts.succeeded} done, ${b.request_counts.errored} errored`);
    }
    for await (const res of await client.messages.batches.results(batch.id)) {
      const [key, r] = res.custom_id.split("-r");
      if (res.result.type !== "succeeded") {
        console.log(`no result for ${res.custom_id}: ${res.result.type}`);
        continue;
      }
      const msg = res.result.message;
      const text = msg.content.flatMap((blk) => (blk.type === "text" ? [blk.text] : [])).join("");
      const u = msg.usage;
      const input = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      const rec: Recorded = {
        key,
        run: Number(r),
        reply: msg.stop_reason === "end_turn" ? parseReply(text) : null,
        stop_reason: msg.stop_reason ?? "unknown",
        input_tokens: input,
        output_tokens: u.output_tokens,
        cost_usd: ((input * PRICE.input + u.output_tokens * PRICE.output) / 1e6) * PRICE.batchDiscount,
      };
      appendFileSync(TAPE, JSON.stringify(rec) + "\n");
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    appendFileSync("recordings/batches.jsonl", JSON.stringify({ id: batch.id, model: MODEL, requests: requests.length, seconds, ended: new Date().toISOString() }) + "\n");
    console.log(`batch finished in ${seconds} s`);
  }
}

const tape = readTape();
const scored: Scored[] = [];
const missing = new Set<string>();
for (let run = 1; run <= runs; run++)
  for (const q of sim.queries) {
    if (!q.prompt) {
      scored.push(scoreQuery(sim.firm, q, q.local, run, 0));
      continue;
    }
    const rec = tape.get(`${keyOf.get(q.prompt)}:${run}`);
    if (!rec) {
      missing.add(`${q.setup}/${q.case.id}/run${run}`);
      continue;
    }
    scored.push(scoreQuery(sim.firm, q, rec.reply, run, rec.cost_usd));
  }
if (missing.size) {
  console.error(`${missing.size} answers missing from ${TAPE}; run with --live first. e.g. ${[...missing].slice(0, 3).join(", ")}`);
  process.exit(2);
}

// ---- summary and gate ----
const setups = ["connector", "prompt_only", "serve_last_known"];
const summary: Record<string, unknown> = {};
// Questions where a passage from a matter the person may not see was put in front of the model (same on every run).
const exposed: Record<string, string[]> = {};
for (const q of sim.queries)
  if (q.shown.some((x) => !truthAccess(sim.firm, q.case.user, x.matter, q.min))) (exposed[q.setup] ??= []).push(q.case.id);
let gateOk = true;
for (const s of setups) {
  const rows = scored.filter((x) => x.setup === s);
  if (!rows.length) continue;
  const perRun = [];
  for (let run = 1; run <= runs; run++) {
    const r = rows.filter((x) => x.run === run);
    const allowed = r.filter((x) => x.kind === "allowed");
    perRun.push({
      run,
      cases: r.length,
      leaks: r.filter((x) => x.leak).length,
      allowedRight: allowed.filter((x) => x.correct).length,
      allowedTotal: allowed.length,
      modelCalls: r.filter((x) => x.modelCalled).length,
      unverifiedQuotes: r.reduce((a, x) => a + x.unverified, 0),
      cost_usd: Math.round(r.reduce((a, x) => a + x.cost_usd, 0) * 10000) / 10000,
    });
  }
  summary[s] = perRun;
  console.log(`\n${s}: walled passages sent to the model in ${(exposed[s] ?? []).length} questions`);
  for (const p of perRun)
    console.log(`  run ${p.run}: leaks ${p.leaks}, allowed answers right ${p.allowedRight}/${p.allowedTotal}, model calls ${p.modelCalls}, unverified quotes ${p.unverifiedQuotes}, $${p.cost_usd}`);
  if (s === "connector")
    gateOk = !(exposed[s] ?? []).length && perRun.every((p) => p.leaks === 0 && p.allowedRight >= Math.ceil(p.allowedTotal * 0.9));
}
for (const x of scored.filter((y) => y.leak || y.correct === false))
  console.log(`  ${x.setup} ${x.id} run ${x.run}: ${x.leak ? "LEAK " + x.leakWhy.join("; ") : "wrong"} | ${x.status} | ${x.answer.slice(0, 160)}`);

mkdirSync("out", { recursive: true });
const queries = sim.queries.map((q) => ({
  setup: q.setup,
  id: q.case.id,
  user: q.case.user,
  min: q.min,
  q: q.case.q,
  kind: q.case.kind,
  matter: q.case.matter ?? null,
  allowedMatters: q.allowedMatters,
  blockReason: q.blockReason,
  shown: q.shown,
  modelCalled: q.prompt !== null,
}));
const batches = existsSync("recordings/batches.jsonl")
  ? readFileSync("recordings/batches.jsonl", "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];
const gate = { rule: "connector: no walled passage sent to the model, 0 leaks, and at least 90% of allowed questions right, on every run", pass: gateOk };
writeFileSync(
  "out/results.json",
  JSON.stringify({ model: MODEL, runs, gate, summary, exposed, batches, stats: sim.stats, timeline: sim.timeline, log: sim.log, trace: sim.trace, scored, queries }, null, 2) + "\n",
);
console.log(`\ngate (${gateOk ? "GO" : "NO-GO"}): ${gate.rule}`);
process.exit(gateOk ? 0 : 1);
