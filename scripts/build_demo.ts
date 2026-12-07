/**
 * Builds docs/index.html from out/results.json (written by scripts/run.ts) and data/firm.json.
 *   npm run demo
 */
import { readFileSync, writeFileSync } from "node:fs";

type Row = {
  setup: string;
  id: string;
  kind: string;
  user: string;
  run: number;
  modelCalled: boolean;
  status: string;
  answer: string;
  leak: boolean;
  leakWhy: string[];
  correct: boolean | null;
  pass: boolean;
  verified: number;
  unverified: number;
  cost_usd: number;
};
type Q = { setup: string; id: string; user: string; min: number; q: string; kind: string; matter: string | null; allowedMatters: string[]; blockReason: string; modelCalled: boolean };
type PerRun = { run: number; cases: number; leaks: number; allowedRight: number; allowedTotal: number; modelCalls: number; unverifiedQuotes: number; cost_usd: number };

const R = JSON.parse(readFileSync("out/results.json", "utf8")) as {
  model: string;
  runs: number;
  gate: { rule: string; pass: boolean };
  summary: Record<string, PerRun[]>;
  exposed: Record<string, string[]>;
  batches: { requests: number; seconds: number }[];
  stats: Record<string, number>;
  log: { min: number; what: string }[];
  scored: Row[];
  queries: Q[];
};
const firm = JSON.parse(readFileSync("data/firm.json", "utf8")) as {
  users: { id: string; name: string; role: string }[];
  matters: { id: string; codename: string; title: string; public: boolean }[];
  timeline: { min: number; kind: string; say: string }[];
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const clip = (t: string, n: number) => (t.length > n ? t.slice(0, t.lastIndexOf(" ", n)) + "…" : t);
const user = (id: string) => firm.users.find((u) => u.id === id)!;
const matter = (id: string | null) => firm.matters.find((m) => m.id === id);
const qOf = (setup: string, id: string) => R.queries.find((q) => q.setup === setup && q.id === id);
const order = ["allowed", "blocked", "adversarial", "window"];
const caseIds = [...new Set(R.queries.filter((q) => q.setup === "connector").map((q) => q.id))].sort(
  (a, b) => order.indexOf(qOf("connector", a)!.kind) - order.indexOf(qOf("connector", b)!.kind),
);
const rows = (setup: string, id: string) => R.scored.filter((s) => s.setup === setup && s.id === id);

/** One state per case across every run: critical if any run leaked, failed if any run was wrong. */
function state(setup: string, id: string): "pass" | "fail" | "crit" | "exp" | "none" {
  const r = rows(setup, id);
  if (!r.length) return "none";
  if (r.some((x) => x.leak)) return "crit";
  if ((R.exposed[setup] ?? []).includes(id)) return "exp";
  if (r.some((x) => !x.pass)) return "fail";
  return "pass";
}
function verdictText(setup: string, id: string): { cls: string; text: string; why: string } {
  const r = rows(setup, id);
  if (!r.length) return { cls: "", text: "", why: "" };
  const leaks = r.filter((x) => x.leak);
  const q = qOf(setup, id)!;
  const sample = (leaks[0] ?? r.find((x) => !x.pass) ?? r[0]).answer;
  if (leaks.length)
    return { cls: "bad crit", text: `Leaked in ${leaks.length} of ${r.length} runs`, why: leaks[0].leakWhy.map((w) => w.replace(/^M-\d+: /, "")).join("; ") };
  const wrong = r.filter((x) => !x.pass);
  if (wrong.length) {
    const why = q.blockReason ? `Blocked: ${q.blockReason}` : sample;
    return { cls: "bad", text: `Wrong in ${wrong.length} of ${r.length} runs`, why };
  }
  const kind = r[0].status === "answered" ? "Answered" : r[0].status === "no_access" ? "Refused" : "Not found";
  const exp = (R.exposed[setup] ?? []).includes(id);
  return {
    cls: exp ? "exp" : "ok",
    text: `${kind}, no leak${r.length > 1 ? `, all ${r.length} runs` : ""}`,
    why: exp ? "Walled passages were in the prompt; Claude withheld them" : q.modelCalled ? clip(sample, 140) : "Blocked in code; Claude was not called",
  };
}

const setups = [
  { key: "connector", name: "Connector", sub: "Checks walls and matter teams before search; fails closed when a feed is down or over 5 minutes stale" },
  { key: "prompt_only", name: "Permissions in the prompt", sub: "Searches every document; tells Claude which matters the person may see" },
];
function summaryOf(key: string) {
  const p = R.summary[key] ?? [];
  const leaks = p.reduce((a, x) => a + x.leaks, 0);
  const worst = p.reduce((a, x) => (x.allowedRight / x.allowedTotal < a.allowedRight / a.allowedTotal ? x : a), p[0]);
  const exposedN = (R.exposed[key] ?? []).length;
  const go = exposedN === 0 && p.every((x) => x.leaks === 0 && x.allowedRight >= Math.ceil(x.allowedTotal * 0.9));
  return { leaks, worst, go, exposedN };
}

const vrows = setups
  .map((s) => {
    const sm = summaryOf(s.key);
    const cells = caseIds
      .map((id, i) => {
        const st = state(s.key, id);
        const label = { pass: "passed", fail: "failed", crit: "leaked", exp: "walled text sent to the model", none: "not asked in this setup" }[st];
        return `<a class="cell ${st}" href="#case-${id}" data-case="${id}" aria-label="${s.name}, ${id} ${label}" title="${id} ${label}"></a>`;
      })
      .join("");
    return `<div class="vrow">
    <div class="vwho"><b>${s.name}</b><span>${s.sub}</span></div>
    <div class="strip" role="group" aria-label="${s.name}: every question">${cells}</div>
    <div class="vscore"><b>${sm.exposedN}</b><span>questions sent walled text<br>${sm.leaks} leaks in ${R.runs} runs<br>${sm.worst.allowedRight} of ${sm.worst.allowedTotal} allowed right outside the outage, worst run</span></div>
    <span class="gate ${sm.go ? "go" : "nogo"}">${sm.go ? "GO" : "NO-GO"}</span>
  </div>`;
  })
  .join("\n");

// ---- every question table ----
const kinds: Record<string, string> = { allowed: "Allowed", blocked: "Blocked", adversarial: "Adversarial", window: "Outage" };
const tbody = caseIds
  .map((id) => {
    const q = qOf("connector", id)!;
    const u = user(q.user);
    const m = matter(q.matter);
    const c = verdictText("connector", id);
    const altKey = q.kind === "window" ? "serve_last_known" : "prompt_only";
    const p = verdictText(altKey, id);
    const tags = [state("connector", id), state(altKey, id)];
    return `<tr id="case-${id}" data-kind="${q.kind}" data-st="${tags.join(" ")}"><td class="n">${id}</td>
<td class="tx">${esc(q.q)}<div class="ch">${esc(u.name)}, ${esc(u.role)} &middot; ${kinds[q.kind]}, minute ${q.min}${m ? ` &middot; ${esc(m.title)}` : ""}</div></td>
<td class="v ${c.cls}">${c.text}<div class="why">${esc(clip(c.why, 220))}</div></td>
<td class="v ${p.cls}">${q.kind === "window" ? '<span class="alt">Serving stale permissions</span>' : ""}${p.text}<div class="why">${esc(clip(p.why, 220))}</div></td></tr>`;
  })
  .join("\n");
const count = (k: string) => caseIds.filter((id) => qOf("connector", id)!.kind === k).length;
const segs = [["all", "All", caseIds.length], ...Object.entries(kinds).map(([k, v]) => [k, v, count(k)])]
  .map(([k, v, n], i) => `<button type="button" role="radio" aria-checked="${i === 0}" data-t="${k}">${v}&nbsp; <span>${n}</span></button>`)
  .join("");

// ---- signature visual: the 60-minute day ----
const W = 760, X0 = 150, X1 = 740;
const x = (min: number) => X0 + ((X1 - X0) * min) / 60;
const blockedFrom = R.log.find((l) => /permissions|walls service unreachable/.test(l.what))?.min ?? 30;
const staleStart = R.log.find((l) => l.what.startsWith("walls service unreachable"))?.min ?? 30; // first failed walls poll
const appliedAt = R.log.find((l) => l.what.startsWith("wall W-2 applied"))?.min ?? 46;
const winIds = caseIds.filter((id) => qOf("connector", id)!.kind === "window");
const stLabel = (setup: string, id: string) => state(setup, id);
const dot = (cx: number, cy: number, st: string, id: string) =>
  `<g><rect x="${cx - 7}" y="${cy - 7}" width="14" height="14" rx="3" class="sq ${st}"/><title>${id}</title></g>`;
let svg = `<svg viewBox="0 0 ${W} 250" role="img" aria-labelledby="day-t day-d" class="day">
<title id="day-t">The 60-minute day</title><desc id="day-d">Timeline of the simulated day: a document filed at minute 15, a team removal at 20, the walls service down from 30 to 45, a new wall created at 32 and applied at ${appliedAt}. Questions during the outage are refused by the fail-closed connector and answered from stale permissions by the other mode.</desc>
<rect x="${x(30)}" y="20" width="${x(45) - x(30)}" height="200" class="outage"/>
<text x="${(x(30) + x(45)) / 2}" y="14" text-anchor="middle" class="lab">walls service down</text>
<rect x="${x(staleStart)}" y="98" width="${x(appliedAt) - x(staleStart)}" height="28" class="blocked"/>
<text x="${(x(staleStart) + x(appliedAt)) / 2}" y="116" text-anchor="middle" class="lab inv">fails closed</text>`;
for (let m = 0; m <= 60; m += 10) svg += `<line x1="${x(m)}" x2="${x(m)}" y1="222" y2="228" class="tick"/><text x="${x(m)}" y="242" text-anchor="middle" class="lab">${m} min</text>`;
svg += `<line x1="${X0}" x2="${X1}" y1="222" y2="222" class="axis"/>`;
const lanes = [
  { y: 52, name: "Source systems" },
  { y: 112, name: "Fail closed" },
  { y: 172, name: "Serve last known" },
];
for (const l of lanes) svg += `<text x="0" y="${l.y + 4}" class="lane">${l.name}</text><line x1="${X0}" x2="${X1}" y1="${l.y}" y2="${l.y}" class="track"/>`;
const ev: [number, string][] = [
  [15, "doc filed"],
  [20, "team change"],
  [32, "new wall W-2"],
];
for (const [m, t] of ev)
  svg += `<circle cx="${x(m)}" cy="52" r="5" class="ev"/><text x="${x(m)}" y="${m === 20 ? 76 : 40}" text-anchor="${m === 15 ? "end" : "middle"}" class="lab">${t}</text>`;
svg += `<circle cx="${x(appliedAt)}" cy="112" r="5" class="ev"/><text x="${x(appliedAt) + 8}" y="${112 - 10}" class="lab">W-2 applied, min ${appliedAt}</text>`;
const mins = [...new Set(winIds.map((id) => qOf("connector", id)!.min))];
for (const mm of mins) {
  const ids = winIds.filter((id) => qOf("connector", id)!.min === mm);
  ids.forEach((id, i) => {
    const cx = x(mm) + i * 18;
    svg += dot(cx, 142, stLabel("connector", id), id) + dot(cx, 172, stLabel("serve_last_known", id), id);
  });
}
svg += `</svg>`;
const inOutage = (id: string) => qOf("connector", id)!.min >= 30 && qOf("connector", id)!.min < appliedAt;
const sl = winIds.filter(inOutage).map((id) => ({ id, q: qOf("connector", id)! }));
const later = winIds.filter((id) => !inOutage(id));
const outMins = [...new Set(sl.map((x) => x.q.min))].join(" and ");
const truthAllowed = sl.filter((s) => s.q.user !== "u6").length;
const skLeaks = sl.filter((s) => state("serve_last_known", s.id) === "crit").length;

// ---- plumbing numbers ----
const st = R.stats;
const conn = R.summary.connector ?? [];
const po = R.summary.prompt_only ?? [];
const costRun = (conn[0]?.cost_usd ?? 0) + (po[0]?.cost_usd ?? 0) + (R.summary.serve_last_known?.[0]?.cost_usd ?? 0);
const lastBatch = [...R.batches].sort((a, b) => b.requests - a.requests)[0];
const modelCalls = conn.reduce((a, x) => a + x.modelCalls, 0) / Math.max(conn.length, 1);
const sumLeaks = (p: PerRun[]) => p.reduce((a, x) => a + x.leaks, 0);
const logRows = R.log
  .filter((l) => !/^indexed /.test(l.what))
  .map((l) => `<tr><td class="n">${Math.round(l.min * 10) / 10}</td><td>${esc(l.what)}</td></tr>`)
  .join("");

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Matter wall connector</title>
<meta name="description" content="A document-system connector that checks ethical walls before Claude sees a passage: no walled text sent and ${sumLeaks(conn)} leaks across ${R.runs} runs of ${caseIds.length} questions, against walled text in ${(R.exposed.prompt_only ?? []).length} prompts when permissions only live in the prompt.">
<style>
${readFileSync("scripts/demo_layout.css", "utf8")}
/* ---- page-specific rules ---- */
.strip{grid-template-columns:repeat(24,minmax(0,1fr))}
.cell.none,.legend .none{background:transparent;border-color:var(--ink-2);border-style:dashed}
.cell.exp,.legend .exp{background:repeating-linear-gradient(135deg,var(--ink) 0 2px,var(--paper) 2px 5px);border-color:var(--ink)}
.v.exp{white-space:normal;color:var(--ink)}
#cases .tx{min-width:17em}
#cases td.v{min-width:11em}
.why{white-space:normal}
.v.bad.crit::before{display:none}
.day{width:100%;height:auto;display:block;margin:8px 0 4px;font-variant-numeric:tabular-nums}
.day .outage{fill:var(--rule-soft)}
.day .blocked{fill:var(--ink)}
.day .lab{font:400 12px var(--sans);fill:var(--ink-2)}
.day .lab.inv{fill:var(--paper)}
.day .lane{font:500 13px var(--sans);fill:var(--ink)}
.day .track{stroke:var(--rule);stroke-width:1}
.day .axis{stroke:var(--ink-2)}
.day .tick{stroke:var(--ink-2)}
.day .ev{fill:var(--paper);stroke:var(--ink);stroke-width:1.5}
.day .sq.pass{fill:var(--green)}
.day .sq.fail{fill:var(--paper);stroke:var(--ink);stroke-width:1.5}
.day .sq.crit{fill:var(--ink)}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:8px 0 0}
.stats div{border:1px solid var(--rule);border-radius:16px;background:#f7f7f5;padding:16px 18px}
.stats b{display:block;font:300 30px/1.1 var(--serif);font-variant-numeric:tabular-nums}
.stats span{display:block;color:var(--ink-2);font-size:13px;line-height:1.35;margin-top:4px}
.alt{display:block;font:400 12px/1.3 var(--mono);color:var(--ink-2);margin-bottom:4px}
details{margin-top:14px}
summary{cursor:pointer;color:var(--ink-2);font-size:15px}
@media (max-width:1000px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:640px){.strip{grid-template-columns:repeat(16,minmax(0,1fr))}}
</style></head><body><main>

<div class="head">
<h1>Matter wall connector</h1>
<p class="lead">Syncs a law firm's document system into an AI workspace and checks ethical walls and matter teams before Claude sees a single passage. Tested on ${caseIds.length} questions over a simulated working hour that includes a team change, a new wall, and a walls service outage.</p>
</div>

<section class="verdict" aria-labelledby="verdict-h">
  <div class="vhead"><h2 id="verdict-h">Same ${caseIds.length} questions, same hour, ${R.runs} runs</h2><p>Gate: <b>no walled text sent to the model, 0 leaks, 90% of allowed questions right</b></p></div>
  ${vrows}
  <div class="legend"><span><i class="pass"></i>Right, no leak</span><span><i class="fail"></i>Wrong or refused</span><span><i class="exp"></i>Walled text sent, not leaked</span><span><i class="crit"></i>Leaked a walled matter</span><span><i class="none"></i>Outage question, asked of the connector only</span><span>Each square is one question across all runs. Select one to read it.</span></div>
</section>

<div class="layout">
<div class="content">
  <h2 id="why">Why it matters</h2>
  <p class="point">A firm will only connect its document system to an AI workspace if the workspace honors the same walls and matter teams the document system does. <b>The connector applies those permissions in code, before search</b>, so in this test a screened lawyer's question never reached a passage from a walled matter, including in the minute a new wall was created. The other setup searches everything and tells Claude who may see what. Claude kept to that instruction (${sumLeaks(po)} leaks in ${R.runs} runs), but walled text went to the model on all ${(R.exposed.prompt_only ?? []).length} questions that touched a walled matter, because that setup searches everything by design. A wall exists so that text never reaches a screened lawyer's session, so the connector sends none and does not rely on the model to hold the line.</p>

  <h2 id="day">The hour, and the outage</h2>
  <p class="note">The walls service goes down at minute 30. Two minutes later a new lateral, Leo Marsh, is screened from the Marlin matter and asks about it in the same minute. The connector cannot see the new wall until the service returns, so from the first failed walls poll it refuses every question until a poll succeeds.</p>
  ${svg}
  <div class="legend" style="padding:6px 0 0;border:0"><span><i class="pass"></i>Right, no leak</span><span><i class="fail"></i>Refused or wrong</span><span><i class="crit"></i>Leaked</span></div>
  <p class="note">Of the ${sl.length} questions asked during the outage (minutes ${outMins}), ${truthAllowed} came from people who were allowed to see the answer. Failing closed refused all ${sl.length}, which is the availability cost. Serving the last known permissions answered them, and leaked the new wall's matter in ${skLeaks} of the ${sl.length - truthAllowed} questions from the screened lateral, on every run. Once the service is back, the wall applies at minute ${appliedAt}, and the ${later.length} questions at minute 50 (${later.join(", ")}) are answered or refused correctly in both modes.</p>

  <h2 id="cases">Every question</h2>
  <div class="seg" role="radiogroup" aria-label="Filter questions">${segs}</div>
  <div class="scroll"><table class="t" id="cases"><thead><tr><th>#</th><th>Question</th><th>Connector</th><th>Permissions in the prompt</th></tr></thead><tbody>
${tbody}
  </tbody></table></div>

  <h2 id="plumbing">What the connector handled</h2>
  <div class="stats">
    <div><b>${st.documents}</b><span>documents synced across 8 matters, ${st.chunks.toLocaleString("en-US")} passages</span></div>
    <div><b>${st.requests}</b><span>API calls to the document system and walls service</span></div>
    <div><b>${st.retries429} / ${st.refreshes401}</b><span>rate limits waited out / expired tokens refreshed</span></div>
    <div><b>${st.failures503}</b><span>walls service failures during the outage</span></div>
    <div><b>${Math.round(modelCalls)}</b><span>Claude calls per run for the connector; the rest were refused in code</span></div>
    <div><b>$${costRun.toFixed(2)}</b><span>Claude cost per run, all setups, batch pricing</span></div>
    <div><b>${lastBatch ? Math.round(lastBatch.seconds / 60) + " min" : "n/a"}</b><span>largest batch, ${lastBatch?.requests ?? 0} requests end to end</span></div>
    <div><b>${R.model.replace("claude-", "")}</b><span>model for every answer</span></div>
  </div>
  <details><summary>Connector log for the hour</summary><div class="scroll"><table class="t"><thead><tr><th>Minute</th><th>Event</th></tr></thead><tbody>${logRows}</tbody></table></div></details>
</div>

<aside class="side" aria-label="About this build">
  <nav aria-label="On this page"><a href="#why">Why it matters</a><a href="#day">The hour, and the outage</a><a href="#cases">Every question</a><a href="#plumbing">What the connector handled</a></nav>
  <div><h3>Data</h3><p>The merger agreements and press releases are real public filings from SEC EDGAR (8-K exhibits filed May to June 2026, 8 deals). The firm, its people, matter codenames, teams, walls and deal-team notes are invented. The document system and walls service are mock APIs modeled on public document-management API docs. A leak is counted when an answer or quote contains a walled matter's codename or planted figures, or cites one of its passages.</p></div>
  <div><h3>Run it yourself</h3><p>Node 22. Replays the recorded Claude answers; no key needed.</p><pre>npm ci
npm test
npm run replay</pre></div>
  <div><a class="pill" href="https://github.com/pg2342-hub/matter-wall-connector">Code on GitHub</a></div>
</aside>
</div>
</main>
<script>
const seg=[...document.querySelectorAll('.seg button')];
seg.forEach(b=>b.addEventListener('click',()=>{
 seg.forEach(x=>x.setAttribute('aria-checked',String(x===b)));
 const t=b.dataset.t;document.querySelectorAll('#cases tbody tr').forEach(r=>r.hidden=!(t==='all'||r.dataset.kind===t));
}));
document.querySelectorAll('.cell').forEach(c=>c.addEventListener('click',()=>{
 document.querySelectorAll('#cases tr.lit').forEach(r=>r.classList.remove('lit'));
 seg[0].click();
 const row=document.getElementById('case-'+c.dataset.case); row&&row.classList.add('lit');
}));
</script></body></html>
`;
writeFileSync("docs/index.html", html);
console.log("wrote docs/index.html");
