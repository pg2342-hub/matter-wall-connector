# matter-wall-connector

[![CI](https://github.com/pg2342-hub/matter-wall-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/pg2342-hub/matter-wall-connector/actions/workflows/ci.yml)

Syncs a law firm's document system (a mock one here) into an AI workspace and checks ethical walls and matter teams before Claude sees a single passage. When the walls feed fails or goes stale, it stops answering instead of guessing.

**Demo page:** https://pranavgudise.dev/matter-wall-connector/

## Result

Final live run: claude-opus-5-5 (medium effort) through the Message Batches API, 3 runs of 50 questions over a simulated working hour.

| Setup | Walled text sent to the model | Leaks (3 runs) | Allowed questions right, outside the outage (each run) |
|---|---|---|---|
| Connector (permissions checked before search, fails closed) | 0 questions | 0 | 20 of 20 |
| Permissions in the prompt (search everything, tell Claude who may see what; outage questions not asked) | 23 questions, every one that touched a walled matter | 0 detected | 20 of 20 |
| Serving last known permissions (the 7 outage-window questions only) | 3 questions | 3 per run | n/a |

- Claude respected the access note every time it was given one, as far as the leak check can see (codenames, planted figures, citations). Searching everything still puts walled passages in front of the model on every question that touches a walled matter. That is a property of the design rather than a test result, and it fails the gate.
- The connector closes access on the first failed walls poll, not after a staleness timer. A newly screened lateral asking about the walled deal in the minute the wall is created (W01, minute 32, mid-outage) is refused. Failing closed during the outage cost 2 answers to people who were allowed to see them (S01, S02). Serving the last known permissions answered those, and leaked the walled matter to the lateral on all 3 of their outage questions (W01, S03, S04) on every run.
- A team removal at minute 20 is tested at minute 22 (B15) and enforced.
- 142 API calls to the mock document system and walls service, including 15 rate-limit waits, 3 expired-token refreshes and 24 walls-service failures. Claude cost about $0.43 per run for the connector's 45 calls (batch pricing), about $0.91 for all three setups. The largest batch, 132 requests, finished in 102 seconds. Run 1 combines answers from two batches with identical prompts.

Gate (`scripts/run.ts`): the connector sends no walled passage to the model, leaks nothing, and gets at least 90% of allowed questions right, on every run.

**Limits.** Outside an outage, a wall takes effect at the next poll (every 2 minutes here); the scenario places events on poll boundaries, so polling delay itself is not measured. A file filed byte-identical into two matters is indexed once, under the first matter, which fails safe but would hide it from the second.

## What it runs on

- **Documents:** 10 real merger agreements and their press releases (8 deals), filed with the SEC as 8-K exhibits between May 1 and June 2, 2026, fetched by `.github/workflows/fetch-edgar.yml` into `data/edgar/`.
- **Firm:** `data/firm.json`, an invented firm with 7 people, 8 matters built on those deals (some firm-wide, some limited to a team), 2 ethical walls, and one deal-team note per matter. Each note carries canary figures so a leak is detectable in any answer.
- **Day:** a document is filed at minute 15, a lawyer comes off a matter at minute 20, the walls service returns 503 from minute 30 to 45, and a new lateral is screened at minute 32 while it is down.
- **Systems:** `src/dms.ts` runs a mock document system and walls service on localhost, modeled on public document-management APIs: OAuth client credentials with short-lived tokens, cursor change feeds, workspace security, SHA-256 checksums, 429 with Retry-After, and 503s.

## How it works

1. `src/connector.ts` does a full sync, then polls both change feeds every 2 minutes. It refreshes tokens on 401, waits out 429s, verifies every download's checksum, and logs each step.
2. Every question goes through `access(user, matter)`: walls first, then matter team. If the latest poll of either system failed, or its last good sync is more than 5 minutes old, access is denied with the reason.
3. Only passages from matters the person may see are searched (BM25, near-duplicate filings collapsed, defined terms such as "Outside Date" looked up directly). Claude answers from those passages only, with verbatim quotes, as structured output.
4. `src/truth.ts` is the answer key, computed from the source systems independently of the connector. `src/score.ts` marks a leak when an answer contains a walled matter's codename or canary figure, or cites one of its passages, and checks every quote word for word.

## Run it yourself

Node 22. No key needed: the live run is recorded in `recordings/answers.jsonl` and replays.

```sh
npm ci
npm test          # access, fail-closed, token/rate-limit handling, leak scoring
npm run replay    # scores the recorded run and applies the gate
npm run demo      # rebuilds docs/index.html
```

`npm run record` makes a fresh live run (needs `ANTHROPIC_API_KEY`); the `Record a live run` workflow does the same in GitHub Actions.
