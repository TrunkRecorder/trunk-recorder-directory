// Several systems' SDRs planned together: the plan in a URL, the sites chosen, and what sharing saves.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SiteView, SystemView } from "../src/read.ts";
import { DEFAULTS, defaultSite, MOST_SYSTEMS, planFor, plannedChannels, planPath, readPlan, settle, type Planned } from "../web/src/plan.ts";

const site = (id: string, at: [number, number] | null, mhz: number[], status = "heard") =>
  ({ id, status, lat: at?.[0] ?? null, lon: at?.[1] ?? null, controlChannelsHz: mhz.slice(0, 1).map((m) => m * 1e6), voiceChannelsHz: mhz.slice(1).map((m) => m * 1e6), licensedHz: [] }) as unknown as SiteView;
const system = (id: string, ...sites: SiteView[]) => ({ id, sites }) as unknown as SystemView;
const DC: [number, number] = [38.9, -77.03];
const DENVER: [number, number] = [39.74, -104.99];

const a = system("sys_a", site("site_a1", DC, [851.1, 851.6]));
// Statewide: its first site is far from DC.
const b = system("sys_b", site("site_b1", DENVER, [853.1]), site("site_b2", [38.95, -77.1], [852.1, 852.6]), site("site_b3", DC, []));
const readOf = (...all: SystemView[]) => (id: string) => all.find((s) => s.id === id);
const read = (path: string) => readPlan(new URLSearchParams(path.split("?")[1]));

test("a plan is its URL, and back", () => {
  const systems: Planned[] = [{ id: "sys_a", sites: ["site_a1", "site_a2"] }, { id: "fcc_kniq704", sites: ["fcc_kniq704-2"] }, { id: "sys_b", sites: null }, { id: "sys_c", sites: [] }];
  const settings = { device: "airspy", rateHz: 10_000_000, stretch: false };
  assert.deepEqual(read(planPath(systems, settings)), { systems, settings });
  assert.equal(planPath([]), "/plan");
  assert.deepEqual(read("/plan"), { systems: [], settings: DEFAULTS });
  const faster = { device: "rtlsdr", rateHz: 2_880_000, stretch: true };
  assert.deepEqual(read(planPath(systems, faster)).settings, faster);
});

test("what a URL has no business saying is left out", () => {
  const q = new URLSearchParams({ s: "sys_a:site_1.<b>,nope,sys_a:site_2,../x", sdr: "toaster", rate: "123" });
  assert.deepEqual(readPlan(q), { systems: [{ id: "sys_a", sites: ["site_1"] }], settings: DEFAULTS });
  // A faster rate only with the faster rates on.
  assert.equal(read("/plan?rate=2880000").settings.rateHz, 0);
  const many = Array.from({ length: MOST_SYSTEMS + 5 }, (_, i) => `sys_${i}`).join(",");
  assert.equal(readPlan(new URLSearchParams({ s: many })).systems.length, MOST_SYSTEMS);
});

test("a system starts from its site nearest you, or nearest what's planned; else its first with channels", () => {
  assert.deepEqual(defaultSite(b, []), ["site_b1"]);
  assert.deepEqual(defaultSite(b, [DC]), ["site_b2"], "site_b3 is nearer, but nothing is known of its channels");
  assert.deepEqual(defaultSite(system("sys_c"), [DC]), []);
  const plan = [{ id: "sys_a", sites: ["site_a1"] }, { id: "sys_b", sites: null }];
  assert.deepEqual(settle(plan, readOf(a, b), null)[1].sites, ["site_b2"]);
  assert.deepEqual(settle(plan, readOf(a, b), DENVER)[1].sites, ["site_b1"], "where you say you are wins");
});

test("settling: nothing to change is the same plan; none ticked stays none; sites gone are chosen again", () => {
  const done: Planned[] = [{ id: "sys_a", sites: ["site_a1"] }, { id: "sys_b", sites: [] }];
  assert.equal(settle(done, readOf(a, b), null), done);
  assert.deepEqual(settle([{ id: "sys_a", sites: ["site_gone"] }], readOf(a), null), [{ id: "sys_a", sites: ["site_a1"] }]);
  // Not read (it failed): left as it is.
  const unread: Planned[] = [{ id: "sys_x", sites: null }];
  assert.equal(settle(unread, readOf(), null), unread);
});

test("a system merged into another in the plan is that one, once, with both's sites", () => {
  const plan: Planned[] = [{ id: "sys_b", sites: ["site_b1"] }, { id: "sys_old", sites: ["site_b2"] }];
  assert.deepEqual(settle(plan, (id) => (id === "sys_old" ? b : readOf(b)(id)), null), [{ id: "sys_b", sites: ["site_b1", "site_b2"] }]);
});

test("two systems near in frequency share an SDR; planned one by one they take two", () => {
  const one = plannedChannels(a, ["site_a1"]);
  const two = plannedChannels(b, ["site_b2"]);
  const n = (c: typeof one) => planFor(c, DEFAULTS).windows.length;
  assert.deepEqual([n(one), n(two), n([...one, ...two])], [1, 1, 1]);
  assert.deepEqual(plannedChannels(a, null), []);
});
