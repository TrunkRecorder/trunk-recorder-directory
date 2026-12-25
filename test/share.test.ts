// Shares, in the cases that matter: identities, links, licenses, talkgroups heard, sites announced.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ObservedSite } from "../src/observation.ts";
import { ARLINGTON, DC, DENVER, directory, obs, p25Site, recorder } from "./helpers.ts";

const smartnet = (sysId: number, cc: number) => ({ controlChannelsHz: [cc], expect: { sysId }, heard: { identity: { sysId }, controlChannelHz: cc } });

test("SmartNet system IDs repeat: the same one near is one system, far away another", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [smartnet(0xbeef, 851_012_500)], { cell: DC, system: { type: "smartnet", name: "", sites: [smartnet(0xbeef, 851_012_500)] } }));
  const b = await d.share(obs(recorder(), [], { cell: ARLINGTON, system: { type: "smartnet", name: "", sites: [smartnet(0xbeef, 851_012_500)] } }));
  const c = await d.share(obs(recorder(), [], { cell: DENVER, system: { type: "smartnet", name: "", sites: [smartnet(0xbeef, 851_012_500)] } }));
  assert.equal(b.json.system, a.json.system);
  assert.notEqual(c.json.system, a.json.system);
});

test("without a location, a weak identity can't be matched: a new system each time (unless linked)", async () => {
  const d = directory();
  const bee = { wacn: 0xbee00, sysId: 0x111 };
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, bee)], { cell: null }));
  const b = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, bee)], { cell: null }));
  assert.notEqual(a.json.system, b.json.system);
  // Linked (TRP keeps what the directory answered): the same one.
  const c = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, { ...bee, directoryId: a.json.sites[0] })], { cell: null, directory: { id: a.json.system, rev: a.json.rev } }));
  assert.equal(c.json.system, a.json.system);
  assert.equal(c.json.sites[0], a.json.sites[0]);
});

test("a strong identity matches without a location", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6)], { cell: null }));
  const b = await d.share(obs(recorder(), [p25Site(1, 1, 851e6)], { cell: DENVER }));
  assert.equal(b.json.system, a.json.system);
});

test("a link to a merged system goes to the one it went into; a link to a hidden one isn't followed", async () => {
  const d = directory();
  const bee = { wacn: 0xbee00, sysId: 0x222 };
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, bee)], { cell: DC }));
  const b = await d.share(obs(recorder(), [p25Site(1, 2, 852e6, bee)], { cell: DENVER }));
  assert.equal((await d.post("/merges", { a: a.json.system, b: b.json.system })).status, 200);
  const c = await d.share(obs(recorder(), [p25Site(1, 2, 852e6, bee)], { cell: DENVER, directory: { id: b.json.system, rev: 1 } }));
  assert.equal(c.json.system, a.json.system);
  // Hidden: a share linked to it makes its own.
  assert.equal((await d.post(`/systems/${a.json.system}/hide`, {})).status, 200);
  assert.equal((await d.get(`/systems/${a.json.system}`)).status, 404);
  const e = await d.share(obs(recorder(), [p25Site(5, 5, 855e6, { wacn: 0xbee99, sysId: 1 })], { directory: { id: a.json.system, rev: 1 } }));
  assert.notEqual(e.json.system, a.json.system);
});

test("licenses: a call sign heard replaces a lookup's (keeping its name if the same), never the user's", async () => {
  const d = directory();
  const site = (callSigns: [number, string][]) => {
    const s = p25Site(1, 1, 851e6);
    s.heard!.callSigns = callSigns.map(([freqHz, callSign]) => ({ freqHz, callSign }));
    return s;
  };
  const sys = (fcc: Record<string, { callSign: string; name?: string; from?: "user" | "air" | "lookup" }>, cs: [number, string][]) => ({ type: "p25" as const, name: "", fcc, sites: [site(cs)] });
  const a = await d.share(obs(recorder(), [], { system: sys({ "851000000": { callSign: "WAAA111", name: "LOOKED UP", from: "lookup" }, "852000000": { callSign: "WUSR222", name: "MINE", from: "user" }, "853000000": { callSign: "WLKP333", name: "COUNTY", from: "lookup" } }, []) }));
  await d.share(obs(recorder(), [], { system: sys({}, [[851e6, "WAAA111"], [852e6, "WAIR999"], [853e6, "WAIR333"]]) }));
  const l = (await d.get(`/systems/${a.json.system}`)).json.licenses;
  assert.deepEqual(l["851000000"], { callSign: "WAAA111", name: "LOOKED UP", source: "air" });
  assert.deepEqual(l["852000000"], { callSign: "WUSR222", name: "MINE", source: "user" });
  assert.deepEqual(l["853000000"], { callSign: "WAIR333", name: "", source: "air" });
});

test("talkgroups only heard are listed as not named yet; a name makes them active; encryption and sites are kept", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6)], { heardTalkgroups: [{ number: 5, grants: 3, sites: [0], encrypted: true }] }));
  let t = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups[0];
  assert.deepEqual([t.number, t.status, t.encrypted, t.grants, t.alpha], [5, "heard", true, 3, ""]);
  await d.share(obs(recorder(), [p25Site(1, 1, 851e6)], { talkgroups: [{ number: 5, alpha: "SWAT" }], heardTalkgroups: [{ number: 5, grants: 2, sites: [0] }] }));
  t = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups[0];
  assert.deepEqual([t.status, t.alpha, t.grants, t.encrypted], ["active", "SWAT", 5, true]);
});

test("names from RadioReference and files count as typed ones, each supporter keeping its source; unknown sources are typed", async () => {
  const d = directory();
  const site = p25Site(1, 1, 851e6, { name: "Simulcast", nameSource: "radioReference" });
  const a = await d.share(obs(recorder(), [site], { talkgroups: [{ number: 5, alpha: "SWAT", source: "radioReference" }, { number: 6, alpha: "Fire", source: "file" }, { number: 7, alpha: "EMS", source: "scanner" as any }] }));
  const tgs = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups;
  assert.deepEqual(tgs.map((t: any) => [t.number, t.alpha]), [[5, "SWAT"], [6, "Fire"], [7, "EMS"]]);
  assert.equal((await d.get(`/systems/${a.json.system}`)).json.sites[0].name, "Simulcast");
  const sources = (v: string) => d.db.raw.prepare("SELECT s.source FROM supporters s JOIN candidates c ON c.id = s.candidate_id WHERE c.value = ?").all(v).map((r: any) => r.source);
  assert.deepEqual([sources("SWAT"), sources("Fire"), sources("EMS"), sources("Simulcast"), sources("DC Fire and EMS")], [["radioReference"], ["file"], ["user"], ["radioReference"], ["user"]]);
});

test("rows and names from the directory back nothing, even from a recorder that isn't linked", async () => {
  const d = directory();
  const r = recorder();
  const o = obs(r, [p25Site(1, 1, 851e6, { name: "North", nameSource: "directory" })], { talkgroups: [{ number: 5, alpha: "Copied", source: "directory" }] });
  o.system.nameSource = "directory";
  const a = await d.share(o);
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const sys = (await d.get(`/systems/${a.json.system}`)).json;
  assert.deepEqual([sys.name ?? "", sys.sites[0].name ?? ""], ["", ""]);
  assert.deepEqual((await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups, []);
  assert.equal((d.db.raw.prepare("SELECT COUNT(*) AS n FROM supporters").get() as { n: number }).n, 0);
});

test("a site's facts fill in, never erase: identity, modulation, band plan; frequencies on the raster", async () => {
  const d = directory();
  const s1 = p25Site(1, 1, 851_012_600);
  s1.expect = { wacn: 0xbee01, sysId: 0x3a9, rfss: 1, site: 1 };
  s1.heard!.identity = { wacn: 0xbee01, sysId: 0x3a9, rfss: 1, site: 1 };
  const a = await d.share(obs(recorder(), [s1]));
  const s2 = p25Site(1, 1, 851_012_500, { modulation: "qpsk" });
  await d.share(obs(recorder(), [s2]));
  const site = (await d.get(`/systems/${a.json.system}`)).json.sites[0];
  assert.deepEqual(site.controlChannelsHz, [851_012_500]);
  assert.equal(site.nac, 0x443);
  assert.equal(site.modulation, "qpsk");
});

test("a neighbour with another SysID isn't made a site of this system", async () => {
  const d = directory();
  const s = p25Site(1, 1, 851e6);
  s.heard!.neighbours = [{ sysId: 0x999, rfss: 2, site: 1, freqHz: 852e6 }, { sysId: null, rfss: 1, site: 2, freqHz: 853e6 }];
  const a = await d.share(obs(recorder(), [s]));
  const sites = (await d.get(`/systems/${a.json.system}`)).json.sites;
  assert.deepEqual(sites.map((x: any) => [x.rfss, x.site, x.status]), [[1, 1, "heard"], [1, 2, "announced"]]);
});

test("a neighbour of another WACN (the same SysID): claimed under its own system, not made a site of this one, nor evidence they're one", async () => {
  const d = directory();
  const other = await d.share(obs(recorder(), [p25Site(2, 1, 854e6, { wacn: 0xabcde })]));
  const s = p25Site(1, 1, 851e6);
  s.heard!.neighbours = [{ wacn: 0xabcde, sysId: 0x3a9, rfss: 2, site: 1, freqHz: 854e6 }, { wacn: 0xbee01, sysId: 0x3a9, rfss: 1, site: 2, freqHz: 853e6 }];
  const r = recorder();
  const a = await d.share(obs(r, [s]));
  const again = await d.share(obs(r, [s]));
  assert.notEqual(a.json.system, other.json.system);
  assert.equal(again.json.system, a.json.system);
  assert.deepEqual(again.json.merged ?? [], [], "no merge");
  const sites = (await d.get(`/systems/${a.json.system}`)).json.sites;
  assert.deepEqual(sites.map((x: any) => [x.rfss, x.site, x.status]), [[1, 1, "heard"], [1, 2, "announced"]]);
  assert.deepEqual((await d.get(`/systems/${other.json.system}`)).json.sites.map((x: any) => [x.rfss, x.site]), [[2, 1]]);
});

test("each share is kept as it came, and recorded", async () => {
  const d = directory();
  const r = recorder();
  const a = await d.share(obs(r, [p25Site(1, 1, 851e6)]));
  const rows = await d.db.all<any>("SELECT recorder_id, status, system_id, r2_key FROM observations");
  assert.deepEqual([rows[0].recorder_id, rows[0].status, rows[0].system_id], [r, "applied", a.json.system]);
  assert.equal(JSON.parse(d.kept[rows[0].r2_key]).recorder, r);
});

test("a control channel nearby isn't enough when the identities disagree, or the system is hidden", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, { wacn: 0xbee01, sysId: 0x100 })], { cell: DC }));
  // Same frequency, same place, another system's identity: its own system.
  const b = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, { wacn: 0xbee01, sysId: 0x200 })], { cell: DC }));
  assert.notEqual(b.json.system, a.json.system);
  // Same identity but another site number on that frequency: not that site.
  const c = await d.share(obs(recorder(), [p25Site(1, 9, 851e6, { wacn: 0xbee01, sysId: 0x100 })], { cell: DC }));
  assert.equal(c.json.system, a.json.system, "the same system (by its identity)");
  assert.notEqual(c.json.sites[0], a.json.sites[0], "but another site");
  // A site with no identity on the air, matched by its frequency only — unless that system is hidden.
  const bare = (cc: number) => ({ controlChannelsHz: [cc] });
  const e = await d.share(obs(recorder(), [], { cell: DC, system: { type: "p25", name: "", sites: [bare(855e6)] } }));
  const f = await d.share(obs(recorder(), [], { cell: DC, system: { type: "p25", name: "", sites: [bare(855e6)] } }));
  assert.equal(f.json.system, e.json.system);
  await d.post(`/systems/${e.json.system}/hide`, {});
  const g = await d.share(obs(recorder(), [], { cell: DC, system: { type: "p25", name: "", sites: [bare(855e6)] } }));
  assert.notEqual(g.json.system, e.json.system);
});

test("a hidden system's own identity still finds it, and it stays hidden (a takedown isn't undone by the next share)", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, { wacn: 0xbee05 })]));
  await d.post(`/systems/${a.json.system}/hide`, {});
  const b = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, { wacn: 0xbee05 })]));
  assert.equal(b.json.system, a.json.system);
  assert.equal((await d.get(`/systems/${a.json.system}`)).status, 404);
});

/** A DMR site as TRP shares it: `table`, its config's channel numbers; `learned`, those from the air. */
const dmrSite = (site: number, cc: number, colorCode: number | null, learned: [number, number][] = [], table: Record<string, number> = {}): ObservedSite => ({
  controlChannelsHz: [cc],
  expect: { site },
  ...(Object.keys(table).length ? { lcnTableHz: table } : {}),
  heard: { identity: { site, colorCode }, controlChannelHz: cc, voice: [], channels: learned.map(([number, freqHz]) => ({ number, freqHz })), good: 100, bad: 0 },
});
const dmr = (r: string, site: ObservedSite, more: object = {}) => obs(r, [], { system: { type: "dmr", name: "", sites: [site] }, ...more });
const imported = async (d: ReturnType<typeof directory>, id: string) => (await d.get(`/systems/${id}/config`)).json.system.sites[0];

test("a DMR site's colour code and channel numbers: kept, and in the config it's added with", async () => {
  const d = directory();
  const a = await d.share(dmr(recorder(), dmrSite(2, 451_875_000, 3, [[7, 452_462_500], [1, 451_875_000]], { "9": 452_700_000, x: 1, "10": 5 })));
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const site = await imported(d, a.json.system);
  assert.equal(site.colorCode, 3);
  assert.deepEqual(site.lcnTableHz, { "1": 451_875_000, "7": 452_462_500, "9": 452_700_000 });
  assert.deepEqual([site.controlChannelsHz, site.voiceChannelsHz], [[451_875_000], [452_462_500, 452_700_000]], "a numbered channel is one of the site's; its control channel isn't a voice one too");
  // Before they were known: not in that version.
  assert.deepEqual((await d.get(`/systems/${a.json.system}?rev=0`)).json.sites?.[0]?.lcnTableHz ?? {}, {});
  // Colour code 0 is one; a share with none takes nothing away.
  const zero = await d.share(dmr(recorder(), dmrSite(1, 460_000_000, 0), { cell: DENVER }));
  await d.share(dmr(recorder(), dmrSite(1, 460_000_000, null), { cell: DENVER, directory: { id: zero.json.system, rev: 1 } }));
  assert.equal((await imported(d, zero.json.system)).colorCode, 0);
});

test("a recorder that learns a channel is elsewhere takes its word back; two that disagree leave the number out", async () => {
  const d = directory();
  const [r1, r2] = [recorder(), recorder()];
  const first = await d.share(dmr(r1, dmrSite(2, 451_875_000, 3, [[7, 452_462_500]])));
  const id = first.json.system;
  const linked = { directory: { id, rev: first.json.rev } };
  await d.share(dmr(r1, dmrSite(2, 451_875_000, 3, [[7, 452_700_000]]), linked));
  assert.deepEqual((await imported(d, id)).lcnTableHz, { "7": 452_700_000 });
  await d.share(dmr(r2, dmrSite(2, 451_875_000, 3, [[7, 453_000_000]]), linked));
  assert.equal((await imported(d, id)).lcnTableHz, undefined, "which it is isn't known");
  await d.share(dmr(r2, dmrSite(2, 451_875_000, 3, [[7, 452_700_000]]), linked));
  assert.deepEqual((await imported(d, id)).lcnTableHz, { "7": 452_700_000 });
});

test("a channel table imported from here backs nothing; what the air says does, though it's the same", async () => {
  const d = directory();
  const a = await d.share(dmr(recorder(), dmrSite(2, 451_875_000, 3, [[7, 452_462_500]])));
  const linked = { directory: { id: a.json.system, rev: a.json.rev } };
  const backing = () => (d.db.raw.prepare("SELECT COUNT(*) AS n FROM supporters s JOIN candidates c ON c.id = s.candidate_id WHERE c.field = 'channel' AND s.void = 0").get() as { n: number }).n;
  await d.share(dmr(recorder(), dmrSite(2, 451_875_000, null, [], { "7": 452_462_500 }), linked));
  assert.equal(backing(), 1);
  const r = recorder();
  await d.share(dmr(r, dmrSite(2, 451_875_000, null, [[7, 452_462_500]]), linked));
  assert.equal(backing(), 2);
  // Said again: nothing changes.
  const rev = d.db.raw.prepare("SELECT COUNT(*) AS n FROM revisions").get();
  await d.share(dmr(r, dmrSite(2, 451_875_000, null, [[7, 452_462_500]]), linked));
  assert.deepEqual(d.db.raw.prepare("SELECT COUNT(*) AS n FROM revisions").get(), rev);
});

test("a P25 site's channel numbers aren't kept: its band plan says them", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [p25Site(1, 1, 851e6, { lcnTableHz: { "7": 852e6 } })]));
  const site = await imported(d, a.json.system);
  assert.deepEqual([site.lcnTableHz, site.colorCode], [undefined, undefined]);
});
