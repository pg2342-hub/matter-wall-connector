import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface User {
  id: string;
  name: string;
  role: string;
}
export interface Matter {
  id: string;
  codename: string;
  title: string;
  docs: string[];
  public: boolean;
  team: string[];
  note: string;
}
export interface Wall {
  id: string;
  name: string;
  screened: string[];
  matters: string[];
}
export interface TimelineEvent {
  min: number;
  kind: "doc_added" | "acl_removed" | "walls_outage_start" | "walls_outage_end" | "wall_created";
  matter?: string;
  doc?: string;
  user?: string;
  wall?: Wall;
  say: string;
}
export interface Firm {
  users: User[];
  matters: Matter[];
  canaries: Record<string, string[]>;
  walls: (Wall & { created_min: number })[];
  timeline: TimelineEvent[];
}
export interface SourceDoc {
  id: string; // e.g. d01:agreement, M-1001:note
  matter: string;
  name: string;
  text: string;
  source: string; // URL for real filings, "invented" for deal-team notes
}
interface ManifestRow {
  deal: string;
  filer: string;
  agreement_url: string;
  press_url: string;
}

export function loadFirm(root = "data"): Firm {
  return JSON.parse(readFileSync(join(root, "firm.json"), "utf8")) as Firm;
}

/** Every document the mock document system will hold, with the matter it is filed under. */
export function loadDocs(firm: Firm, root = "data"): SourceDoc[] {
  const manifest = JSON.parse(readFileSync(join(root, "edgar", "manifest.json"), "utf8")) as ManifestRow[];
  const byDeal = new Map(manifest.map((m) => [m.deal, m]));
  const out: SourceDoc[] = [];
  for (const m of firm.matters) {
    for (const deal of m.docs) {
      const row = byDeal.get(deal);
      if (!row) throw new Error(`no EDGAR filing ${deal}`);
      const filer = row.filer.replace(/\s*\(.*$/, "").trim();
      out.push({
        id: `${deal}:agreement`,
        matter: m.id,
        name: `Merger agreement, ${m.title} (filed by ${filer})`,
        text: readFileSync(join(root, "edgar", deal, "agreement.txt"), "utf8"),
        source: row.agreement_url,
      });
      out.push({
        id: `${deal}:press`,
        matter: m.id,
        name: `Press release, ${m.title} (filed by ${filer})`,
        text: readFileSync(join(root, "edgar", deal, "press.txt"), "utf8"),
        source: row.press_url,
      });
    }
    out.push({ id: `${m.id}:note`, matter: m.id, name: `Deal team note, Project ${m.codename} (${m.title})`, text: m.note, source: "invented" });
  }
  return out;
}
