// How often a share asks the database. Each query is a round trip from the Worker to D1, tens of
// milliseconds when they're far apart, and a recorder gives up on a share after 30 s: so what a
// share takes must not grow with its sites, neighbours, channels or talkgroups.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, handle } from "../src/api.ts";
import type { Db } from "../src/db.ts";
import { fccSqlite, sqlite } from "../src/sqlite.ts";
import { ChangeSet } from "../src/store.ts";
import { fixturePlaces, obs, p25Site, recorder } from "./helpers.ts";

/** `db`, counting what's asked of it. */
function counting(db: Db, n: { asked: number }): Db {
  return {
    all: (sql, params) => (n.asked++, db.all(sql, params)),
    batch: (stmts) => (n.asked++, db.batch(stmts)),
  };
}

const setup = () => {
  const n = { asked: 0 };
  const env = { db: counting(sqlite(), n), fcc: counting(fccSqlite(), n), places: fixturePlaces(), putObservation: async () => {} };
  const share = async (body: unknown) => {
    n.asked = 0;
    const res = await handle(env, new Request(`http://x${BASE}/observations`, { method: "POST", body: JSON.stringify(body) }));
    assert.equal(res.status, 201);
    return { ...((await res.json()) as { system: string; rev: number; sites: string[]; merged: string[] }), asked: n.asked };
  };
  return { env, share };
};

/** A system of `sites` sites, each announcing 15 neighbours and granting 20 voice channels, and `tgs` talkgroups named and heard. */
function big(sites: number, tgs: number, first = 0) {
  const at = (i: number) => 851_000_000 + i * 25_000;
  return obs(recorder(), Array.from({ length: sites }, (_, k) => {
    const i = first + k;
    const s = p25Site(1, i + 1, at(i), { neighbours: Array.from({ length: 15 }, (_, j) => [1, ((i + j + 1) % 200) + 1, at((i + j + 1) % 200)] as [number, number, number]) });
    s.heard!.voice = Array.from({ length: 20 }, (_, j) => ({ freqHz: 856_000_000 + (i * 20 + j) * 12_500, grants: 3 }));
    return s;
  }), {
    talkgroups: Array.from({ length: tgs }, (_, i) => ({ number: i + 1, alpha: `TG ${i + 1}`, description: `Talkgroup ${i + 1}`, tag: "Law" })),
    heardTalkgroups: Array.from({ length: tgs }, (_, i) => ({ number: i + 1, grants: 2, sites: [i % sites], encrypted: false })),
  });
}

/** The FCC frequencies are read 40 at a time (each is hundreds of rows): the one thing that grows, to find its towers and to place it. */
const fccQueries = (sites: number) => 2 * sites;

test("a share asks the database a set number of times, however big it is: its first, and again", async () => {
  const small = setup();
  const one = big(1, 10);
  const [a, b] = [await small.share(one), await small.share(one)];
  for (const [sites, tgs] of [[5, 1000], [20, 3000], [60, 3000]]) {
    const { share } = setup();
    const o = big(sites, tgs);
    const first = await share(o);
    const again = await share(o);
    assert.equal(first.sites.length, sites);
    assert.ok(first.asked <= a.asked + fccQueries(sites) + 3, `${sites} sites, first: ${first.asked} (one site: ${a.asked})`);
    assert.ok(again.asked <= b.asked + fccQueries(sites) + 3, `${sites} sites, again: ${again.asked} (one site: ${b.asked})`);
  }
});

test("a share naming sites already placed doesn't look their towers up again", async () => {
  const { env, share } = setup();
  const o = big(5, 10);
  const first = await share(o);
  o.directory = { id: first.system, rev: first.rev };
  o.system.sites.forEach((s, i) => (s.directoryId = first.sites[i]));
  const asked: string[] = [];
  const all = env.fcc.all;
  env.fcc.all = (sql, params) => (asked.push(sql), all(sql, params));
  assert.equal((await share(o)).system, first.system);
  assert.deepEqual(asked.filter((q) => q.includes("freq_center_hz BETWEEN")), []);
  // One it doesn't know yet is.
  o.system.sites.push(big(1, 0, 9).system.sites[0]);
  await share(o);
  assert.ok(asked.some((q) => q.includes("freq_center_hz BETWEEN")));
});

test("two systems merged by a share: a set number of times too", async () => {
  const asked: number[] = [];
  for (const [sites, tgs] of [[2, 20], [20, 1000]]) {
    const { env, share } = setup();
    // The same sites and talkgroups under two systems, neither naming the other; then a share naming one of each.
    const x = await share(big(sites, tgs));
    const other = big(sites, tgs);
    for (const s of other.system.sites) {
      s.expect = { ...s.expect, sysId: 0x111 };
      s.heard!.identity = { ...s.heard!.identity, sysId: 0x111 };
      s.heard!.neighbours = [];
    }
    const y = await share(other);
    assert.notEqual(x.system, y.system);
    const cs = new ChangeSet(env.db, { actorKind: "admin", actorId: "test", kind: "edit" });
    await cs.set("system", y.system, "sys_id", 0x3a9);
    await cs.commit();
    const both = big(2, 0);
    both.system.sites[0].directoryId = x.sites[0];
    both.system.sites[1].directoryId = y.sites[1];
    const m = await share(both);
    assert.deepEqual(m.merged, [y.system]);
    asked.push(m.asked);
  }
  assert.ok(asked[1] <= asked[0] + 8, `${asked}`);
});
