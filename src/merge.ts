// Two records found to be one system (docs/design.md, "What a merge does"):
// one change set, so it can be reverted. The other system's sites,
// talkgroups, licenses, claims and name candidates move to the one kept; a
// talkgroup both had is one, its candidates pooled and its names chosen again;
// a site both had is one; every moved-away ID redirects.

import type { Db, Row } from "./db.ts";
import { NameIndex, namesOf, pool, putNames } from "./names.ts";
import { reindex, resolve } from "./share.ts";
import { sameSite } from "./sites.ts";
import { ChangeSet, type ChangeSetInfo } from "./store.ts";

const TG_FIELDS = ["alpha", "description", "mode", "tag", "category", "priority"];

export interface MergeResult {
  kept: string;
  gone: string;
  changesetId: string;
  rev: number;
}

/** Which of two systems a merge keeps: the older, and so the one more recorders link to. */
export async function keeper(db: Db, a: string, b: string): Promise<[string, string]> {
  const rows = await db.all<{ id: string; created_at: number }>("SELECT id, created_at FROM systems WHERE id IN (?, ?)", [a, b]);
  const at = (id: string) => rows.find((r) => r.id === id)?.created_at ?? Infinity;
  return at(a) <= at(b) ? [a, b] : [b, a];
}

export async function mergeSystems(db: Db, keepId: string, goneId: string, info: Omit<ChangeSetInfo, "kind">, why = ""): Promise<MergeResult> {
  keepId = await resolve(db, keepId);
  goneId = await resolve(db, goneId);
  if (keepId === goneId) throw new Error("they're one system already");
  const cs = new ChangeSet(db, { ...info, kind: "merge", note: why });
  const keep = await cs.get("system", keepId);
  const gone = await cs.get("system", goneId);
  if (!keep || !gone) throw new Error("no such system");
  if (keep.type !== gone.type) throw new Error("they're different kinds of system");

  for (const f of ["wacn", "sys_id", "lat", "lon"] as const) if (keep[f] == null && gone[f] != null) await cs.set("system", keepId, f, gone[f]);

  // Sites: one that is the same site (sites.ts) is one.
  const keepSites = await withControl(cs, await cs.by("site", "system_id", [keepId]));
  const goneSites = await withControl(cs, await cs.by("site", "system_id", [goneId]));
  const twinOf = (s: SiteRow) => (s.status === "merged" ? undefined : keepSites.find((k) => k.status !== "merged" && sameSite(k, s)));
  await readLinks(cs, goneSites.filter(twinOf));
  for (const s of goneSites) {
    const twin = twinOf(s);
    if (!twin) await cs.set("site", s.id as string, "system_id", keepId);
    else await absorbSite(cs, s, twin);
  }

  // Talkgroups: one number, one talkgroup; its candidates pooled.
  const keepTgs = new Map((await cs.by("talkgroup", "system_id", [keepId])).map((t) => [t.number as number, t]));
  const goneTgs = await cs.by("talkgroup", "system_id", [goneId]);
  const pooled: string[] = [];
  // What it goes over one by one below, read at once.
  const numberOf = new Map(goneTgs.map((t) => [t.id as string, t.number as number]));
  const both = goneTgs.filter((t) => keepTgs.has(t.number as number)).map((t) => t.id as string);
  await cs.load("names", [keepId, goneId, ...both, ...both.map((id) => keepTgs.get(numberOf.get(id)!)!.id as string)]);
  await cs.by("lock", "record_id", both);
  for (const t of goneTgs) {
    const id = t.id as string;
    const twin = keepTgs.get(t.number as number);
    if (!twin || t.status === "merged") {
      await cs.set("talkgroup", id, "system_id", keepId);
      continue;
    }
    const twinId = twin.id as string;
    await moveNames(cs, id, twinId);
    for (const l of await cs.by("lock", "record_id", [id])) await cs.set("lock", l.id as string, "record_id", twinId);
    // The twin's own values, if it had none.
    for (const f of TG_FIELDS) if (!twin[f] && t[f]) await cs.set("talkgroup", twinId, f, t[f]);
    if (twin.status === "heard" && t.status === "active") await cs.set("talkgroup", twinId, "status", "active");
    await cs.set("talkgroup", id, "status", "merged");
    await cs.set("talkgroup", id, "merged_into", twinId);
    await cs.create("redirect", { id, new_id: twinId });
    pooled.push(twinId);
  }

  for (const l of await cs.by("license", "system_id", [goneId])) await cs.set("license", l.id as string, "system_id", keepId);
  for (const c of await cs.by("claim", "record_id", [goneId])) await cs.set("claim", c.id as string, "record_id", keepId);
  await moveNames(cs, goneId, keepId);

  // Names chosen again where candidates were pooled.
  const names = await NameIndex.load(cs, [keepId, ...pooled]);
  await names.choose("system", keepId, "name");
  for (const id of pooled) for (const f of TG_FIELDS) await names.choose("talkgroup", id, f);

  await cs.set("system", goneId, "status", "merged");
  await cs.set("system", goneId, "merged_into", keepId);
  await cs.create("redirect", { id: goneId, new_id: keepId });
  await db.batch([{ sql: "UPDATE merge_proposals SET status = 'merged', changeset_id = ? WHERE status = 'open' AND ((a_id = ? AND b_id = ?) OR (a_id = ? AND b_id = ?))", params: [cs.id, keepId, goneId, goneId, keepId] }]);
  const revs = await cs.commit();
  await reindex(db, keepId);
  await reindex(db, goneId);
  return { kept: keepId, gone: goneId, changesetId: cs.id, rev: revs.get(keepId) ?? 0 };
}

/** What people called record `from` is what they call record `to` now, with what they did already. */
async function moveNames(cs: ChangeSet, from: string, to: string): Promise<void> {
  const more = await cs.get("names", from);
  if (!more) return;
  await putNames(cs, to, pool(namesOf((await cs.get("names", to))?.data), namesOf(more.data)));
  await cs.remove("names", from);
}

type SiteRow = Row & { rfss: number | null; site: number | null; controlHz: number[] };

/** Sites with their control channels, as sites.ts compares them. */
async function withControl(cs: ChangeSet, sites: Row[]): Promise<SiteRow[]> {
  const out: SiteRow[] = [];
  await cs.by("freq", "site_id", sites.map((s) => s.id));
  for (const s of sites) {
    const id = s.id as string;
    const cc = (await cs.by("freq", "site_id", [id])).filter((r) => r.use === "control");
    out.push({ ...s, rfss: s.rfss as number | null, site: s.site as number | null, controlHz: cc.map((f) => f.freq_hz as number) });
  }
  return out;
}

/** Read at once what [absorbSite] moves of each of these sites (their channels are read: [withControl]). */
async function readLinks(cs: ChangeSet, sites: Row[]): Promise<void> {
  const ids = sites.map((s) => s.id);
  await cs.by("neighbour", "site_id", ids);
  await cs.by("neighbour", "neighbour_id", ids);
  await cs.by("claim", "record_id", ids);
}

/** Site `gone` is site `twin`: its channels, neighbour links and claims move there, and its ID redirects. */
async function absorbSite(cs: ChangeSet, gone: Row, twin: Row): Promise<void> {
  const id = gone.id as string;
  const twinId = twin.id as string;
  const have = new Map((await cs.by("freq", "site_id", [twinId])).map((f) => [`${f.use}:${f.freq_hz}`, f]));
  for (const f of await cs.by("freq", "site_id", [id])) {
    // A channel both had is the twin's already.
    const same = have.get(`${f.use}:${f.freq_hz}`);
    if (!same) await cs.set("freq", f.id as string, "site_id", twinId);
    else if (!same.channel && f.channel) await cs.set("freq", same.id as string, "channel", f.channel);
  }
  for (const n of new Set([...(await cs.by("neighbour", "site_id", [id])), ...(await cs.by("neighbour", "neighbour_id", [id]))])) {
    if (n.site_id === id) await cs.set("neighbour", n.id as string, "site_id", twinId);
    if (n.neighbour_id === id) await cs.set("neighbour", n.id as string, "neighbour_id", twinId);
  }
  for (const c of await cs.by("claim", "record_id", [id])) await cs.set("claim", c.id as string, "record_id", twinId);
  if (twin.status === "announced" && gone.status === "heard") await cs.set("site", twinId, "status", "heard");
  for (const f of ["name", "nac", "rfss", "site", "color_code"] as const) if (twin[f] == null || twin[f] === "") if (gone[f] != null && gone[f] !== "") await cs.set("site", twinId, f, gone[f]);
  await cs.set("site", id, "status", "merged");
  await cs.set("site", id, "merged_into", twinId);
  await cs.create("redirect", { id, new_id: twinId });
}

/**
 * A system's own sites that are one site (sites.ts), recorded twice: a share
 * that named neither (a recorder's first share after an import, before site
 * IDs), before its sites could be matched within the system. The one first
 * heard is kept; the other redirects to it. Returns the sites merged away.
 */
export async function mergeSiteTwins(db: Db, systemId: string, info: Omit<ChangeSetInfo, "kind">): Promise<string[]> {
  const cs = new ChangeSet(db, { ...info, kind: "merge", note: "the same site, recorded twice" });
  const sites = (await withControl(cs, await cs.by("site", "system_id", [systemId])))
    .filter((s) => s.status === "heard" || s.status === "announced")
    .sort((a, b) => ((a.first_heard as number) ?? Infinity) - ((b.first_heard as number) ?? Infinity) || String(a.id).localeCompare(String(b.id)));
  const gone: string[] = [];
  for (const [i, s] of sites.entries()) {
    if (gone.includes(s.id as string)) continue;
    for (const t of sites.slice(i + 1)) {
      if (gone.includes(t.id as string) || !sameSite(s, t)) continue;
      await absorbSite(cs, t, s);
      // What it had is the kept one's now (a third may match on it).
      s.controlHz = [...new Set([...s.controlHz, ...t.controlHz])];
      gone.push(t.id as string);
    }
  }
  if (!gone.length) return [];
  cs.bump(systemId);
  await cs.commit();
  await reindex(db, systemId);
  return gone;
}
