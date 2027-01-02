// A record's names in one row: what was kept the old way is there and can still be undone, one person's part is undone
// without anyone else's, and two shares at the same moment both count.

import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NameIndex } from "../src/names.ts";
import { ChangeSet, Raced } from "../src/store.ts";
import { backers, directory, obs, p25Site, recorder } from "./helpers.ts";

const site = p25Site(1, 1, 851e6);
type D = ReturnType<typeof directory>;
const alphas = async (d: D, id: string) => (await d.get(`/systems/${id}/talkgroups`)).json.talkgroups.map((t: any) => [t.number, t.alpha]);

/** The directory of fixtures/before-names.sql, made before migration 0013 and then brought up to date. */
function before(): D {
  const path = join(mkdtempSync(join(tmpdir(), "trd-")), "d.sqlite");
  const raw = new Database(path);
  raw.exec("CREATE TABLE d1_migrations (name TEXT PRIMARY KEY)");
  const dir = join(import.meta.dirname, "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql") && f < "0013").sort()) {
    raw.exec(readFileSync(join(dir, f), "utf8"));
    raw.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
  }
  raw.exec("DELETE FROM places");
  raw.exec(readFileSync(join(import.meta.dirname, "fixtures", "before-names.sql"), "utf8"));
  raw.close();
  return directory({ path });
}
const systems = (d: D) => d.db.raw.prepare("SELECT id, status FROM systems ORDER BY created_at").all() as { id: string; status: string }[];
const setOf = (d: D, sql: string) => (d.db.raw.prepare(sql).get() as { id: string }).id;

test("names kept the old way are all there: each value, and everyone who backs or backed it", async () => {
  const d = before();
  const old = d.db.raw.prepare("SELECT c.record_id AS record, c.field, c.value, s.actor, s.void AS gone, s.source FROM candidates c JOIN supporters s ON s.candidate_id = c.id").all() as any[];
  const key = (b: any) => JSON.stringify([b.record, b.field, b.value, b.actor, !!b.gone, b.source]);
  assert.ok(old.length > 20);
  assert.deepEqual(backers(d.db).map(key).sort(), old.map(key).sort());
  const [x] = systems(d);
  assert.deepEqual(await alphas(d, x.id), [[1, "One"], [2, "Two"], [3, "Three"], [66, "Junk"]]);
});

test("a share from before can be undone: its names go, and no one else's", async () => {
  const d = before();
  const [x] = systems(d);
  const r = await d.post("/actors/r_000000000d/revert", {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.conflicts, []);
  assert.equal(backers(d.db).filter((b) => b.actor === "r_000000000d").length, 0);
  assert.deepEqual(await alphas(d, x.id), [[1, "One"], [2, "Two"], [3, "Three"]]);
  // And that undone.
  await d.post(`/changesets/${r.json.changesetId}/revert`, {});
  assert.equal(backers(d.db).filter((b) => b.actor === "r_000000000d").length, 7);
  // One who changed their mind has the first again.
  const last = setOf(d, "SELECT id FROM changesets WHERE actor_id = 'r_000000000b' ORDER BY at DESC LIMIT 1");
  await d.post(`/changesets/${last}/revert`, {});
  assert.deepEqual(backers(d.db).filter((b) => b.actor === "r_000000000b" && b.field === "alpha" && !b.gone).map((b) => b.value).sort(), ["Two", "Uno"]);
});

test("a merge from before can be undone: each system has its own names again", async () => {
  const d = before();
  const [x, y] = systems(d);
  const r = await d.post(`/changesets/${setOf(d, "SELECT id FROM changesets WHERE kind = 'merge'")}/revert`, {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(systems(d).map((s) => s.status), ["active", "active"]);
  assert.deepEqual(await alphas(d, y.id), [[1, "Alone"], [3, "Three"]]);
  const of = (id: string) => (d.db.raw.prepare("SELECT id FROM talkgroups WHERE system_id = ?").all(id) as { id: string }[]).map((t) => t.id);
  const who = (id: string) => [...new Set(backers(d.db).filter((b) => of(id).includes(b.record)).map((b) => b.actor))].sort();
  assert.deepEqual(who(y.id), ["r_000000000c"]);
  assert.deepEqual(who(x.id), ["r_000000000a", "r_000000000b", "r_000000000d"]);
});

test("a merge now, and back: names pooled, then each system's own", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [site], { talkgroups: [{ number: 1, alpha: "One" }, { number: 2, alpha: "Two" }] }));
  const other = p25Site(1, 2, 852e6, { sysId: 0x111 });
  const b = await d.share(obs(recorder(), [other], { talkgroups: [{ number: 1, alpha: "Alone" }, { number: 3, alpha: "Three" }] }));
  const was = backers(d.db).map((x) => JSON.stringify(x)).sort();
  const m = await d.post("/merges", { a: a.json.system, b: b.json.system });
  const one = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups[0];
  assert.deepEqual([one.alpha, one.alternatives], ["One", [{ field: "alpha", value: "Alone", supporters: 1 }]]);
  assert.equal((await d.post(`/changesets/${m.json.changesetId}/revert`, {})).status, 200);
  assert.deepEqual(backers(d.db).map((x) => JSON.stringify(x)).sort(), was);
  assert.deepEqual(await alphas(d, b.json.system), [[1, "Alone"], [3, "Three"]]);
});

test("one recorder's junk undone: what others said since stays, and shows", async () => {
  const d = directory();
  const [bad, good] = [recorder(), recorder()];
  const a = await d.share(obs(bad, [site], { talkgroups: [{ number: 1, alpha: "Junk", tag: "Junk" }, { number: 2, alpha: "Junk" }] }));
  await d.share(obs(good, [site], { talkgroups: [{ number: 1, alpha: "Dispatch" }] }));
  await d.post(`/actors/${bad}/revert`, {});
  assert.equal(backers(d.db).filter((b) => b.actor === bad).length, 0);
  const tgs = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups;
  assert.deepEqual(tgs.map((t: any) => [t.number, t.alpha, t.tag]), [[1, "Dispatch", ""]]);
});

test("the same names changed by two at once: the second isn't written over the first, and a share tries again", async () => {
  const d = directory();
  const a = await d.share(obs(recorder(), [site], { talkgroups: [{ number: 1, alpha: "One" }] }));
  const tg = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups[0].id;
  const say = async (who: string) => {
    const cs = new ChangeSet(d.db, { actorKind: "recorder", actorId: who, kind: "share" });
    const names = await NameIndex.load(cs, [tg]);
    await names.assert("talkgroup", tg, "alpha", "One", who);
    return cs;
  };
  const [x, y] = [await say("r_x"), await say("r_y")];
  await x.commit();
  const sets = () => (d.db.raw.prepare("SELECT COUNT(*) AS n FROM changesets").get() as { n: number }).n;
  const n = sets();
  await assert.rejects(y.commit(), Raced);
  assert.equal(sets(), n, "none of it");
  // Both of these read before either has written.
  const all = d.db.all.bind(d.db);
  d.db.all = async (...q) => (await new Promise((ok) => setImmediate(ok)), all(...q)) as never;
  const both = [recorder(), recorder()];
  const r = await Promise.all(both.map((who) => d.share(obs(who, [site], { talkgroups: [{ number: 1, alpha: "One" }] }))));
  assert.deepEqual(r.map((q) => q.status), [201, 201]);
  assert.deepEqual(both.map((who) => backers(d.db).filter((b) => b.actor === who && b.value === "One").length), [1, 1]);
});

test("a share that changes several names of a talkgroup keeps one revision of them", async () => {
  const d = directory();
  const r = recorder();
  const o = obs(r, [site], { talkgroups: [{ number: 1, alpha: "One", description: "First", tag: "Law" }] });
  await d.share(o);
  o.talkgroups = [{ number: 1, alpha: "Uno", description: "Primero", tag: "Fire" }];
  await d.share(o);
  const last = d.db.raw.prepare("SELECT record_kind AS k, COUNT(*) AS n FROM revisions WHERE changeset_id = (SELECT id FROM changesets ORDER BY at DESC LIMIT 1) GROUP BY 1").all();
  assert.deepEqual(last, [{ k: "names", n: 1 }, { k: "talkgroup", n: 3 }]);
});
