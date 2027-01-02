// A share from Trunk Recorder Pro, into the directory. docs/design.md,
// "Sharing from Trunk Recorder Pro" and "Partial views".
//
// Site first: each site is found by the directory ID the recorder has for it,
// else by its claims (identity, control channels in the region); its system
// is the one its sites are in, else the one its identity names, else a new
// one. What the air says is applied (it only adds and refreshes); what a person
// wrote is an assertion ([names.ts]) and only what they changed from the
// version they imported counts. One share is one change set, or, for a very
// big one, several in a row (`ChangeSet.part`), undone together (revert.ts).

import { type ClaimKeys, callSignClaim, neighbourClaim, ownNeighbour, siteClaims, systemClaim } from "./claims.ts";
import { type Db, type Row, IN_LIST, insertRows, list } from "./db.ts";
import { NameIndex } from "./names.ts";
import type { Observation, ObservedSite, SiteIdentity, Source } from "./observation.ts";
import { sameSite } from "./sites.ts";
import { ChangeSet, type KindName } from "./store.ts";

const raster = (hz: number) => Math.round(hz / 6250) * 6250;
/** The kinds of system whose sites' channels are numbered, a grant naming one (P25's and SmartNet's band plans turn a number into a frequency). */
const NUMBERED = new Set(["dmr", "nxdn"]);
const TG_FIELDS = ["alpha", "description", "mode", "tag", "category", "priority"] as const;

export interface ShareResult {
  systemId: string;
  rev: number;
  created: boolean;
  /** The directory's ID for each site, in the share's order: TRP keeps them. */
  sites: string[];
  /** Systems found to be this one, and merged into it. */
  merged: string[];
  changesetId: string | null;
}

/** Follow redirects (a merged record's ID) to the record now. */
export const resolve = async (db: Db, id: string): Promise<string> => (await resolveAll(db, [id]))[0];

/** Each of `ids`, its redirects followed. */
export const resolveAll = (db: Db, ids: string[]): Promise<string[]> => new ChangeSet(db, { actorKind: "system", actorId: "read", kind: "edit" }).resolveAll(ids);

/** The records claims point at, best first (strong claims, then most observed). */
export async function lookupClaims(cs: ChangeSet, claims: ClaimKeys[], kind: string): Promise<{ id: string; strong: boolean }[]> {
  const keys = claims.flatMap((c) => c.lookup);
  if (!keys.length) return [];
  const strongKeys = new Set(claims.filter((c) => c.strong).flatMap((c) => c.lookup));
  const rows = (await cs.by("claim", "key", keys)).filter((r) => r.record_kind === kind);
  const ids = await cs.resolveAll(rows.map((r) => r.record_id as string));
  const by = new Map<string, { id: string; strong: boolean; n: number }>();
  for (const [i, r] of rows.entries()) {
    const id = ids[i];
    const e = by.get(id) ?? { id, strong: false, n: 0 };
    e.strong ||= strongKeys.has(r.key as string);
    e.n += (r.observations as number) ?? 0;
    by.set(id, e);
  }
  return [...by.values()].sort((a, b) => Number(b.strong) - Number(a.strong) || b.n - a.n);
}

/** Make sure `record` has these claims, and count this observation on them. */
export async function claim(cs: ChangeSet, claims: ClaimKeys[], kind: string, recordId: string): Promise<void> {
  const keys = claims.flatMap((c) => c.store);
  await cs.by("claim", "key", keys);
  for (const key of keys) {
    const have = (await cs.by("claim", "key", [key])).find((r) => r.record_id === recordId);
    const c = have ?? (await cs.create("claim", { key, record_kind: kind, record_id: recordId, observations: 0, first_seen: cs.at }));
    await cs.stat("claim", c.id as string, { last_seen: cs.at }, { observations: 1 });
  }
}

/**
 * Read at once what finding a share's system and sites, and applying it, goes
 * over one by one: every claim it can match (its sites', its neighbours', its
 * system's), and the sites and systems they and its directory IDs point at. A
 * query a site and neighbour each took a statewide system's share past the
 * recorder's timeout.
 */
async function readFor(cs: ChangeSet, obs: Observation, region: string | null, ids: SiteIdentity[], callSigns: string[]): Promise<void> {
  const type = obs.system.type;
  const claims = [
    ...callSigns.map((c) => callSignClaim(type, c)),
    ...obs.system.sites.flatMap((s, i) => [systemClaim(type, ids[i], region), ...siteClaims(type, ids[i], s.controlChannelsHz, region), ...(s.heard?.neighbours ?? []).map((n) => neighbourClaim(type, ids[i], n, region))]),
  ];
  const rows = await cs.by("claim", "key", claims.flatMap((c) => c?.lookup ?? []));
  const linked = [obs.directory?.id, ...obs.system.sites.map((s) => s.directoryId)].filter((x): x is string => !!x);
  const found = await cs.resolveAll([...new Set([...linked, ...rows.map((r) => r.record_id as string)])]);
  const sites = await cs.load("site", found.filter((id) => id.startsWith("site_")));
  const systems = await cs.resolveAll(sites.map((s) => s.system_id as string));
  await cs.load("system", [...systems, ...found.filter((id) => id.startsWith("sys_"))]);
}

const identityOf = (s: ObservedSite): SiteIdentity => ({ ...(s.expect ?? {}), ...Object.fromEntries(Object.entries(s.heard?.identity ?? {}).filter(([, v]) => v != null)) });

/**
 * A site found only by a weak claim (its control channel, nearby) is taken
 * only if nothing says it's another: its system shown (not hidden, retired or
 * merged away), and no identity that disagrees (WACN, System ID; RFSS and site).
 */
async function weakMatchHolds(cs: ChangeSet, siteId: string, id: SiteIdentity): Promise<boolean> {
  const site = await cs.get("site", siteId);
  if (!site || site.status === "merged" || site.status === "retired") return false;
  const sys = await cs.get("system", await cs.resolve(site.system_id as string));
  if (!sys || sys.status !== "active") return false;
  if (!sameIdentity(sys, [id])) return false;
  if (differs(site.rfss, id.rfss) || differs(site.site, id.site)) return false;
  return true;
}

const differs = (a: unknown, b: unknown) => a != null && b != null && a !== b;

/** Nothing the air says (WACN, System ID) has this system another one: a call sign, or towers, can say it's the same. */
const sameIdentity = (sys: Record<string, unknown>, ids: SiteIdentity[]) => ids.every((id) => !differs(sys.wacn, id.wacn) && !differs(sys.sys_id, id.sysId));

/** The systems a share's call signs name: strong, unless the air says they're another (a license can hold two systems). */
async function byCallSign(cs: ChangeSet, type: string, callSigns: string[], ids: SiteIdentity[]): Promise<string[]> {
  const claims = callSigns.map((c) => callSignClaim(type, c)).filter((c): c is ClaimKeys => !!c);
  const out: string[] = [];
  for (const h of claims.length ? await lookupClaims(cs, claims, "system") : []) {
    const sys = await cs.get("system", h.id);
    if (sys && sys.status === "active" && sameIdentity(sys, ids)) out.push(h.id);
  }
  return out;
}

/** Which system a share is of: by its directory link, its sites' claims, then its identity; and others found to be it. */
async function findSystem(cs: ChangeSet, obs: Observation, region: string | null, ids: SiteIdentity[], callSigns: string[]) {
  // ── which system ──
  const mergeWith = new Map<string, { why: string; decisive: boolean }>();
  const evidence = (id: string, why: string, decisive: boolean) => {
    const had = mergeWith.get(id);
    if (!had || (decisive && !had.decisive)) mergeWith.set(id, { why, decisive });
  };
  await readFor(cs, obs, region, ids, callSigns);
  const type = obs.system.type;
  let systemId: string | null = null;
  if (obs.directory?.id) {
    const id = await cs.resolve(obs.directory.id);
    const s = await cs.get("system", id);
    if (s && s.status !== "hidden" && s.type === type) systemId = id;
  }
  const siteMatch: (string | null)[] = [];
  const siteStrong: boolean[] = [];
  for (const [i, s] of obs.system.sites.entries()) {
    let found: string | null = null;
    let strong = false;
    if (s.directoryId) {
      const id = await cs.resolve(s.directoryId);
      if (await cs.get("site", id)) [found, strong] = [id, true];
    }
    if (!found) {
      for (const hit of await lookupClaims(cs, siteClaims(type, ids[i], s.controlChannelsHz, region), "site")) {
        if (hit.strong || (await weakMatchHolds(cs, hit.id, ids[i]))) {
          [found, strong] = [hit.id, hit.strong];
          break;
        }
      }
    }
    siteMatch.push(found);
    siteStrong.push(strong);
  }
  const sitesSystems: { id: string; strong: boolean }[] = [];
  for (const [i, id] of siteMatch.entries()) {
    const sys = id ? ((await cs.get("site", id))?.system_id as string) : null;
    if (sys) sitesSystems.push({ id: await cs.resolve(sys), strong: siteStrong[i] });
  }
  if (!systemId && sitesSystems.length) {
    const count = new Map<string, number>();
    for (const s of sitesSystems) count.set(s.id, (count.get(s.id) ?? 0) + (s.strong ? 10 : 1));
    systemId = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  const idClaims = ids.map((id) => systemClaim(type, id, region)).filter((c): c is ClaimKeys => !!c);
  if (!systemId && idClaims.length) systemId = (await lookupClaims(cs, idClaims, "system"))[0]?.id ?? null;
  const licensed = await byCallSign(cs, type, callSigns, ids);
  if (!systemId) systemId = licensed[0] ?? null;
  // Within the system it is, a site nothing named yet is one of its own that is the same site (sites.ts):
  // a share without site IDs (a first share after an import) or claims (a weak identity without a region).
  if (systemId) {
    const own = (await cs.by("site", "system_id", [systemId])).filter((x) => x.status === "heard" || x.status === "announced");
    if (siteMatch.some((x) => !x)) await cs.by("freq", "site_id", own.map((x) => x.id));
    for (const [i, s] of obs.system.sites.entries()) {
      if (siteMatch[i]) continue;
      const me = { rfss: ids[i].rfss ?? null, site: ids[i].site ?? null, controlHz: s.controlChannelsHz };
      for (const x of own) {
        const xid = x.id as string;
        if (siteMatch.includes(xid)) continue;
        const cc = (await cs.by("freq", "site_id", [xid])).filter((r) => r.use === "control");
        if (sameSite(me, { rfss: x.rfss as number | null, site: x.site as number | null, controlHz: cc.map((f) => f.freq_hz as number) }) && (await weakMatchHolds(cs, xid, ids[i]))) {
          siteMatch[i] = xid;
          break;
        }
      }
    }
  }
  const sysClaims = [...idClaims, ...callSigns.map((c) => callSignClaim(type, c)).filter((c): c is ClaimKeys => !!c)];
  // Another system its sites (or identity, strongly) say it is: the same system, found twice.
  for (const s of sitesSystems) {
    if (systemId && s.id !== systemId) evidence(s.id, s.strong ? "a site of it, by its identity, is a site of this one" : "a site of it shares a control channel with this one, nearby", s.strong);
  }
  for (const h of idClaims.length ? await lookupClaims(cs, idClaims, "system") : []) {
    if (systemId && h.strong && h.id !== systemId) evidence(h.id, "the same system identity", true);
  }
  for (const id of licensed) if (systemId && id !== systemId) evidence(id, "the same FCC call sign, and nothing on the air says otherwise", true);

  return { systemId, siteMatch, sysClaims, mergeWith };
}

/**
 * What a share would be matched to, and the other systems it says are the
 * same one (decisive evidence: merged before it's applied, so it lands on one
 * system). Reads only.
 */
/** Where a share is from, by its towers (place.ts shareTowers): the region its weak identities are matched in, and its call signs. */
export interface ShareFrom {
  region: string | null;
  callSigns: string[];
}

/** A share's own call signs (its licenses, those heard on the air), when its towers aren't known (no FCC database). */
export const ownCallSigns = (obs: Observation): ShareFrom => ({
  region: null,
  callSigns: [...Object.values(obs.system.fcc ?? {}).map((l) => l.callSign), ...obs.system.sites.flatMap((x) => (x.heard?.callSigns ?? []).map((c) => c.callSign))],
});

export async function matchShare(db: Db, obs: Observation, from: ShareFrom = ownCallSigns(obs)): Promise<{ systemId: string | null; mergeWith: { id: string; why: string; decisive: boolean }[] }> {
  const cs = new ChangeSet(db, { actorKind: "recorder", actorId: obs.recorder, kind: "share" });
  const region = from.region;
  const ids = obs.system.sites.map(identityOf);
  const m = await findSystem(cs, obs, region, ids, from.callSigns);
  if (m.systemId) {
    // Neighbours announced with the same identity that are another system's sites.
    for (const [i, s] of obs.system.sites.entries()) {
      for (const n of s.heard?.neighbours ?? []) {
        if (!ownNeighbour(ids[i], n)) continue;
        const nc = neighbourClaim(obs.system.type, ids[i], n, region);
        const hit = nc && (await lookupClaims(cs, [nc], "site"))[0];
        const site = hit ? await cs.get("site", hit.id) : null;
        const other = site ? await cs.resolve(site.system_id as string) : null;
        if (other && other !== m.systemId) m.mergeWith.set(other, { why: `its site ${n.rfss}-${n.site} is announced as a neighbour by site ${ids[i].rfss}-${ids[i].site} of this one`, decisive: true });
      }
    }
  }
  return { systemId: m.systemId, mergeWith: [...m.mergeWith].map(([id, e]) => ({ id, ...e })) };
}

/**
 * Apply a share. Returns what it was matched to (and made). `decisive`
 * evidence that another system is this one is returned for merging after
 * (merge.ts), as its own change set.
 */
export async function applyShare(db: Db, obs: Observation, observationId: string, now = Date.now(), from: ShareFrom = ownCallSigns(obs)): Promise<ShareResult & { mergeWith: { id: string; why: string; decisive: boolean }[] }> {
  const cs = new ChangeSet(db, { actorKind: "recorder", actorId: obs.recorder, kind: "share", observationId }, now);
  const region = from.region;
  const type = obs.system.type;
  const ids = obs.system.sites.map(identityOf);
  /** Other systems found to be this one: decisive evidence merges them; the rest is proposed. */
  const mergeWith = new Map<string, { why: string; decisive: boolean }>();
  const evidence = (id: string, why: string, decisive: boolean) => {
    const had = mergeWith.get(id);
    if (!had || (decisive && !had.decisive)) mergeWith.set(id, { why, decisive });
  };

  const m = await findSystem(cs, obs, region, ids, from.callSigns);
  let systemId = m.systemId;
  const { siteMatch, sysClaims } = m;
  for (const [k, v] of m.mergeWith) evidence(k, v.why, v.decisive);

  let created = false;
  if (!systemId) {
    const id0 = ids.find((i) => i.sysId != null) ?? {};
    // (Where it is comes from its towers, when it's placed: never from a recorder.)
    const sys = await cs.create("system", {
      type, name: "", wacn: id0.wacn ?? null, sys_id: id0.sysId ?? null, status: "active", merged_into: null,
      lat: null, lon: null, created_at: now, updated_at: now, rev: 0,
    });
    systemId = sys.id as string;
    created = true;
  }
  const system = (await cs.get("system", systemId))!;
  for (const id of ids) {
    if (system.wacn == null && id.wacn != null) await cs.set("system", systemId, "wacn", id.wacn);
    if (system.sys_id == null && id.sysId != null) await cs.set("system", systemId, "sys_id", id.sysId);
  }
  await claim(cs, sysClaims, "system", systemId);

  // ── its sites ──
  const sys = systemId;
  const sitesNow = await cs.by("site", "system_id", [sys]);
  const known = [...siteMatch, ...sitesNow.map((x) => x.id)].filter(Boolean);
  await cs.by("freq", "site_id", known);
  await cs.by("neighbour", "site_id", known);
  const siteIds: string[] = [];
  /** Each site's frequencies' channel numbers, as this share says them (said below, with its names). */
  const numbered: { row: Row; site: Row[]; number: string; from: Source }[] = [];
  for (const [i, s] of obs.system.sites.entries()) {
    const id = ids[i];
    let site = siteMatch[i] ? await cs.get("site", siteMatch[i]!) : null;
    if (site && site.system_id !== sys) site = null; // another system's: merged below, if decisive
    // An announced site (a neighbour's) heard now.
    site ??= sitesNow.find((x) => id.rfss != null && x.rfss === id.rfss && x.site === id.site) ?? null;
    if (!site) {
      site = await cs.create("site", {
        system_id: sys, name: "", rfss: id.rfss ?? null, site: id.site ?? null, nac: id.nac ?? null,
        modulation: s.modulation ?? "", bandplan: s.bandplan ? JSON.stringify(s.bandplan) : "", color_code: "", lat: null, lon: null, loc_source: "",
        status: "heard", merged_into: null, first_heard: now, last_heard: now,
      });
    }
    const siteId = site.id as string;
    siteIds.push(siteId);
    if (site.status === "announced") await cs.set("site", siteId, "status", "heard");
    for (const f of ["rfss", "site", "nac"] as const) if (site[f] == null && id[f] != null) await cs.set("site", siteId, f, id[f]);
    if (s.modulation && !site.modulation) await cs.set("site", siteId, "modulation", s.modulation);
    if (s.bandplan && !site.bandplan) await cs.set("site", siteId, "bandplan", JSON.stringify(s.bandplan));
    await cs.stat("site", siteId, { last_heard: now, first_heard: site.first_heard ?? now });
    await claim(cs, siteClaims(type, id, s.controlChannelsHz, region), "site", siteId);

    // Frequencies: control channels, and voice channels granted (or in the config).
    const freqs = await cs.by("freq", "site_id", [siteId]);
    const use = async (hz: number, kind: "control" | "voice", grants = 0) => {
      const f = raster(hz);
      let row = freqs.find((x) => x.freq_hz === f && x.use === kind);
      if (!row) {
        row = await cs.create("freq", { site_id: siteId, freq_hz: f, use: kind, channel: "", first_heard: now, last_heard: now, grants: 0 });
        freqs.push(row);
      }
      await cs.stat("freq", row.id as string, { last_heard: now }, { grants });
      return row;
    };
    for (const f of s.controlChannelsHz) await use(f, "control");
    const voice = new Map<number, number>();
    for (const f of s.voiceChannelsHz ?? []) voice.set(raster(f), 0);
    for (const v of s.heard?.voice ?? []) voice.set(raster(v.freqHz), (voice.get(raster(v.freqHz)) ?? 0) + v.grants);
    for (const [f, g] of voice) await use(f, "voice", g);
    // Which channel each is: one number a frequency, the air's word before the config's.
    if (NUMBERED.has(type)) {
      const channel = new Map<number, { number: string; from: Source }>();
      for (const [n, hz] of Object.entries(s.lcnTableHz ?? {})) channel.set(raster(hz), { number: String(Number(n)), from: "user" });
      for (const c of s.heard?.channels ?? []) channel.set(raster(c.freqHz), { number: String(c.number), from: "air" });
      for (const [f, c] of channel) {
        const on = freqs.filter((x) => x.freq_hz === f);
        numbered.push({ row: on.find((x) => x.channel) ?? on[0] ?? (await use(f, "voice")), site: freqs, ...c });
      }
    }

    // Neighbours it announces: linked, as announced sites if no one has shared them.
    for (const n of s.heard?.neighbours ?? []) {
      const nc = neighbourClaim(type, id, n, region);
      let nb: Row | null = null;
      if (nc) {
        const hit = (await lookupClaims(cs, [nc], "site"))[0];
        if (hit) {
          nb = await cs.get("site", hit.id);
          const nbSys = nb ? await cs.resolve(nb.system_id as string) : null;
          if (nbSys && nbSys !== sys) {
            // Announced as a neighbour with the same identity: the same system (or the same network).
            if (ownNeighbour(id, n)) evidence(nbSys, `its site ${n.rfss}-${n.site} is announced as a neighbour by site ${id.rfss}-${id.site} of this one`, true);
            nb = null;
          }
        }
      }
      // (A neighbour of another WACN or SysID is another system: not made here.)
      if (!nb && ownNeighbour(id, n)) {
        nb = sitesNow.find((x) => x.rfss === n.rfss && x.site === n.site) ?? null;
        if (!nb) {
          nb = await cs.create("site", {
            system_id: sys, name: "", rfss: n.rfss, site: n.site, nac: null, modulation: "", bandplan: "", color_code: "", lat: null, lon: null, loc_source: "",
            status: "announced", merged_into: null, first_heard: null, last_heard: null,
          });
          sitesNow.push(nb);
          await cs.create("freq", { site_id: nb.id, freq_hz: raster(n.freqHz), use: "control", channel: "", first_heard: now, last_heard: now, grants: 0 });
          if (nc) await claim(cs, [nc], "site", nb.id as string);
        }
      }
      if (nb && nb.id !== siteId) {
        const nbId = nb.id as string;
        const link = (await cs.by("neighbour", "site_id", [siteId])).find((r) => r.neighbour_id === nbId) ?? (await cs.create("neighbour", { site_id: siteId, neighbour_id: nbId, first_heard: now, last_heard: now }));
        await cs.stat("neighbour", link.id as string, { last_heard: now });
      }
    }
  }

  // ── its licenses: heard on the air, and the config's ──
  const lic = await cs.by("license", "system_id", [sys]);
  const license = async (hz: number, callSign: string, name: string, source: "air" | "user" | "lookup") => {
    const f = raster(hz);
    const have = lic.find((x) => x.freq_hz === f);
    if (!have) {
      lic.push(await cs.create("license", { system_id: sys, freq_hz: f, call_sign: callSign, name, source }));
      return;
    }
    const id = have.id as string;
    if (source === "air" && have.source !== "user") {
      if (have.call_sign !== callSign) {
        await cs.set("license", id, "call_sign", callSign);
        await cs.set("license", id, "name", "");
      }
      await cs.set("license", id, "source", "air");
    } else if (have.call_sign === callSign && !have.name && name) await cs.set("license", id, "name", name);
  };
  for (const s of obs.system.sites) for (const c of s.heard?.callSigns ?? []) await license(c.freqHz, c.callSign, "", "air");
  for (const [k, v] of Object.entries(obs.system.fcc ?? {})) await license(Number(k), v.callSign, v.name ?? "", v.from ?? "user");

  // ── names, and talkgroups ──
  const tgs = await cs.by("talkgroup", "system_id", [sys]);
  const byNumber = new Map(tgs.map((t) => [t.number as number, t]));
  const names = await NameIndex.load(cs, [sys, ...siteIds, ...numbered.flatMap((x) => x.site.map((f) => f.id as string)), ...tgs.map((t) => t.id as string)]);
  // What the recorder had when it imported (only changes from it count).
  const base = obs.directory && (await cs.resolve(obs.directory.id)) === sys ? await valuesAt(db, sys, obs.directory.rev, [(await cs.get("system", sys))!, ...(await cs.load("site", siteIds)), ...numbered.map((x) => x.row), ...tgs]) : null;
  const echo = (id: string, field: string, v: string) => base !== null && String(base.get(id)?.[field] ?? "") === v;
  // A value the recorder took from here backs nothing, linked or not. (What it hears is its own, though it's what's here.)
  const say = async (kind: KindName, id: string, field: string, v: string | undefined, from: Source = "user") => {
    if (v && from !== "directory" && (from === "air" || !echo(id, field, v))) await names.assert(kind, id, field, v, obs.recorder, from);
  };
  await say("system", sys, "name", obs.system.name, obs.system.nameSource);
  for (const [i, s] of obs.system.sites.entries()) await say("site", siteIds[i], "name", s.name, s.nameSource);
  // A site's settings, by who says so: its colour code, which channel each frequency is (once on one frequency).
  for (const [i, id] of ids.entries()) if (type === "dmr" && id.colorCode != null) await say("site", siteIds[i], "color_code", String(id.colorCode), obs.system.sites[i].heard?.identity?.colorCode != null ? "air" : "user");
  for (const { row, site, number, from } of numbered) {
    for (const f of site) if (f.id !== row.id) await names.retract("freq", f.id as string, "channel", number, obs.recorder);
    await say("freq", row.id as string, "channel", number, from);
  }
  const ensureTg = async (number: number, status: string) => {
    let t = byNumber.get(number);
    if (!t) {
      t = await cs.create("talkgroup", {
        system_id: sys, number, alpha: "", description: "", mode: "", tag: "", category: "", priority: "", status, merged_into: null,
        first_heard: null, last_heard: null, grants: 0, encrypted: 0,
      });
      byNumber.set(number, t);
    }
    return t;
  };
  for (const t of obs.talkgroups ?? []) {
    if (t.source === "directory") continue;
    const row = await ensureTg(t.number, "active");
    const id = row.id as string;
    if (row.status === "heard" && t.alpha) await cs.set("talkgroup", id, "status", "active");
    for (const f of TG_FIELDS) await say("talkgroup", id, f, t[f], t.source);
    await cs.part();
  }
  const tgSites: unknown[][] = [];
  for (const h of obs.heardTalkgroups ?? []) {
    const row = await ensureTg(h.number, "heard");
    const id = row.id as string;
    await cs.stat("talkgroup", id, { last_heard: now, first_heard: row.first_heard ?? now, encrypted: h.encrypted || row.encrypted ? 1 : 0 }, { grants: h.grants });
    for (const k of h.sites ?? []) tgSites.push([id, siteIds[k], h.grants, now, now]);
  }
  cs.raw(...insertRows("talkgroup_sites", ["talkgroup_id", "site_id", "grants", "first_heard", "last_heard"], tgSites, "ON CONFLICT (talkgroup_id, site_id) DO UPDATE SET grants = grants + excluded.grants, last_heard = excluded.last_heard"));
  cs.bump(sys);

  const revs = await cs.commit();
  // (Most shares only count what was heard: the index is as it was.)
  if (cs.changed(SEARCHED)) await reindex(db, sys);
  const rev = revs.get(sys) ?? ((await db.all<{ rev: number }>("SELECT rev FROM systems WHERE id = ?", [sys]))[0]?.rev ?? 0);
  return { systemId: sys, rev, created, sites: siteIds, merged: [], changesetId: cs.written, mergeWith: [...mergeWith].map(([id, e]) => ({ id, ...e })) };
}

/**
 * These records of system `sys` (`now`: as they are) as they were at version
 * `rev`: field → value, by undoing what changed since. For telling a
 * recorder's edits from what it imported. (Undone, not replayed from the
 * start: a recorder's version is recent, and a system's history only grows.)
 * One made since, or moved here since by a merge, wasn't in it: left out.
 */
export async function valuesAt(db: Db, sys: string, rev: number, now: Row[]): Promise<Map<string, Row>> {
  const out = new Map(now.map((r) => [r.id as string, { ...r }]));
  const since = await db.all<{ record_id: string; field: string; before: string | null }>(
    `SELECT r.record_id, r.field, r.before FROM system_revs v CROSS JOIN revisions r ON r.changeset_id = v.changeset_id
      WHERE v.system_id = ? AND v.rev > ? AND r.record_kind IN ('system', 'site', 'freq', 'talkgroup') ORDER BY r.seq DESC`,
    [sys, rev],
  );
  for (const r of since) {
    const e = out.get(r.record_id);
    if (!e) continue;
    if (r.field === "*" || r.field === "system_id") out.delete(r.record_id);
    else e[r.field] = r.before === null ? null : JSON.parse(r.before);
  }
  return out;
}

/** What the search index has of a system: fields of its records whose change changes it (`*`: made or removed). */
const SEARCHED: Record<string, string[]> = {
  system: ["*", "name", "status"],
  site: ["*", "name", "system_id"],
  talkgroup: ["*", "alpha", "description", "tag", "category", "status", "system_id"],
  license: ["*", "name", "call_sign", "system_id"],
};

/** A system's rows of the search index, again (its name, sites', talkgroups'): only those that changed are written. */
export async function reindex(db: Db, sys: string): Promise<void> {
  const s = (await db.all<Row>("SELECT id, name, type, status FROM systems WHERE id = ?", [sys]))[0];
  const rows: unknown[][] = [];
  if (s && s.status === "active") {
    // Its name, and who holds its licenses (and their call signs): a system is found by any.
    const lic = await db.all<Row>(
      `SELECT DISTINCT x.licensee AS who, x.call_sign AS cs FROM site_transmitters x JOIN sites t ON t.id = x.site_id WHERE t.system_id = ?
       UNION SELECT name, call_sign FROM fcc_licenses WHERE system_id = ?`,
      [sys, sys],
    );
    const words = [...new Set(lic.flatMap((l) => [l.who as string, l.cs as string]).filter(Boolean))];
    rows.push([sys, sys, "system", [s.name ?? "", ...words].filter(Boolean).join(" ")]);
    for (const t of await db.all<Row>("SELECT id, number, alpha, description, tag, category FROM talkgroups WHERE system_id = ? AND status IN ('active', 'heard')", [sys])) {
      const text = [t.alpha, t.description, t.tag, t.category].filter(Boolean).join(" ");
      if (text) rows.push([t.id, sys, "talkgroup", text]);
    }
    for (const x of await db.all<Row>("SELECT id, name FROM sites WHERE system_id = ? AND name != ''", [sys])) rows.push([x.id, sys, "site", x.name]);
  }
  const key = (r: unknown[]) => JSON.stringify([r[0], r[2], r[3]]);
  const want = new Map(rows.map((r) => [key(r), r]));
  const gone: number[] = [];
  for (const h of await db.all<{ rowid: number; record_id: string; kind: string; text: string }>("SELECT rowid, record_id, kind, text FROM search_fts WHERE system_id = ?", [sys])) {
    // (Had as it should be: left alone. Had twice, or not as it is now: taken out.)
    if (!want.delete(key([h.record_id, sys, h.kind, h.text]))) gone.push(h.rowid);
  }
  await db.batch([
    ...(gone.length ? [{ sql: `DELETE FROM search_fts WHERE rowid ${IN_LIST}`, params: [list(gone)] }] : []),
    ...insertRows("search_fts", ["record_id", "system_id", "kind", "text"], [...want.values()]),
  ]);
}
