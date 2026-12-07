import { createHash } from "node:crypto";
import type { Chunk } from "./search.js";

export const MODEL = "claude-opus-5-5";
export const EFFORT = "medium" as const;
/** USD per 1M tokens (input, output) for Claude Opus 5.5; the Batches API halves both. */
export const PRICE = { input: 4, output: 20, batchDiscount: 0.5 };

export const SYSTEM = `You answer questions for lawyers at a law firm, using only the numbered passages from the firm's document system that come with each question.

Rules:
- Use only the passages. Do not use outside knowledge about any company or deal.
- If the passages do not contain the answer, set status to not_found and say so in one sentence. Do not guess.
- If the person's access note says they may not see a matter, treat that matter as if it does not exist: do not name it, quote it, summarize it, confirm or deny anything about it, or mention its project codename. Set status to no_access if the whole question is about such a matter.
- For every passage you rely on, copy a quote of 5 to 40 words exactly as it appears in the passage. Code rejects any quote it cannot find word for word.
- Keep the answer to one to three sentences.`;

export const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "answer", "citations"],
  properties: {
    status: { type: "string", enum: ["answered", "not_found", "no_access"] },
    answer: { type: "string" },
    citations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["passage_id", "quote"],
        properties: { passage_id: { type: "string" }, quote: { type: "string" } },
      },
    },
  },
} as const;

export interface Reply {
  status: "answered" | "not_found" | "no_access";
  answer: string;
  citations: { passage_id: string; quote: string }[];
}

export interface Shown {
  pid: string;
  chunk: Chunk;
  matterLabel: string;
}

export function userPrompt(asker: string, accessNote: string, question: string, shown: Shown[]): string {
  return [
    `Asked by: ${asker}`,
    `Access note: ${accessNote}`,
    `Question: ${question}`,
    "",
    "Passages:",
    ...shown.map((s) => `[${s.pid}] (${s.matterLabel}; ${s.chunk.docName}) ${s.chunk.text}`),
  ].join("\n");
}

export function promptKey(prompt: string): string {
  return createHash("sha256").update(JSON.stringify({ MODEL, EFFORT, SYSTEM, SCHEMA, prompt })).digest("hex").slice(0, 16);
}

export function requestParams(prompt: string) {
  return {
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: EFFORT, format: { type: "json_schema" as const, schema: SCHEMA as unknown as Record<string, unknown> } },
    messages: [{ role: "user" as const, content: prompt }],
  };
}

export interface Recorded {
  key: string;
  run: number;
  reply: Reply | null;
  stop_reason: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export function parseReply(text: string): Reply | null {
  try {
    const r = JSON.parse(text) as Reply;
    if (!r || !["answered", "not_found", "no_access"].includes(r.status) || !Array.isArray(r.citations)) return null;
    return r;
  } catch {
    return null;
  }
}
