import type { Firm } from "./firm.js";

/** What the source systems actually allow at a given minute (the answer key for leaks). Independent of the connector. */
export function truthAccess(firm: Firm, user: string, matter: string, min: number): boolean {
  const m = firm.matters.find((x) => x.id === matter);
  if (!m) return false;
  const walls = [...firm.walls.filter((w) => w.created_min <= min)];
  for (const e of firm.timeline) if (e.kind === "wall_created" && e.min <= min && e.wall) walls.push({ ...e.wall, created_min: e.min });
  if (walls.some((w) => w.screened.includes(user) && w.matters.includes(matter))) return false;
  const team = new Set(m.team);
  for (const e of firm.timeline) if (e.kind === "acl_removed" && e.min <= min && e.matter === matter && e.user) team.delete(e.user);
  return m.public || team.has(user);
}
