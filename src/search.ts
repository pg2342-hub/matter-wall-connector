/** Chunking and BM25 ranking over the documents a user is allowed to see. */
export interface Chunk {
  id: string; // <doc id>#<n>
  doc: string;
  matter: string;
  docName: string;
  text: string;
}

export function chunkText(doc: string, matter: string, docName: string, text: string, size = 1400): Chunk[] {
  const paras = text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
  const out: Chunk[] = [];
  let cur = "";
  const flush = () => {
    if (cur) out.push({ id: `${doc}#${out.length + 1}`, doc, matter, docName, text: cur });
    cur = "";
  };
  for (const p of paras) {
    if (p.length > size) {
      flush();
      for (let i = 0; i < p.length; i += size) {
        cur = p.slice(i, i + size);
        flush();
      }
      continue;
    }
    if (cur.length + p.length + 1 > size) flush();
    cur = cur ? `${cur} ${p}` : p;
  }
  flush();
  return out;
}

const STOP = new Set("the a an of and or to in on for by with is are was be this that it as at from what which who how does do our we any all".split(" "));
export function tokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9$][a-z0-9.,$]*[a-z0-9]|[a-z0-9]/g) ?? []).map((t) => t.replace(/,/g, "")).filter((t) => !STOP.has(t));
}

export class Bm25 {
  private df = new Map<string, number>();
  private tf: Map<string, number>[] = [];
  private len: number[] = [];
  private avg = 0;
  constructor(public chunks: Chunk[]) {
    for (const c of chunks) {
      const tf = new Map<string, number>();
      // The document name and matter id are indexed with the text, so a question that names a company finds its files.
      for (const t of tokens(`${c.docName} ${c.text}`)) tf.set(t, (tf.get(t) ?? 0) + 1);
      this.tf.push(tf);
      this.len.push([...tf.values()].reduce((a, b) => a + b, 0));
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    }
    this.avg = this.len.reduce((a, b) => a + b, 0) / Math.max(1, chunks.length);
  }
  search(q: string, k: number): { chunk: Chunk; score: number }[] {
    const qt = [...new Set(tokens(q))];
    const N = this.chunks.length;
    const scored = this.chunks.map((chunk, i) => {
      let s = 0;
      for (const t of qt) {
        const f = this.tf[i].get(t);
        if (!f) continue;
        const df = this.df.get(t)!;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * this.len[i]) / this.avg));
      }
      return { chunk, score: s };
    });
    return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id)).slice(0, k);
  }

  /**
   * Top k passages with near-duplicates collapsed. Firms often hold two filed copies of the same agreement
   * (one per party), and without this the copies crowd out half the slots.
   */
  searchDistinct(q: string, k: number, overlap = 0.8): { chunk: Chunk; score: number }[] {
    const out: { chunk: Chunk; score: number; set: Set<string> }[] = [];
    for (const h of this.search(q, k * 4)) {
      const set = new Set(tokens(h.chunk.text));
      const dup = out.some((o) => {
        let inter = 0;
        for (const t of set) if (o.set.has(t)) inter++;
        return inter / (set.size + o.set.size - inter) >= overlap;
      });
      if (!dup) out.push({ ...h, set });
      if (out.length === k) break;
    }
    return out.map(({ chunk, score }) => ({ chunk, score }));
  }
}
