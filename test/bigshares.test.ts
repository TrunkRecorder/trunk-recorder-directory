// Shares too big to write at once: in parts, each a change set. One that stops partway goes on from
// there, one that keeps failing is refused for a while, and all of it is undone as one.

import assert from "node:assert/strict";
import { test } from "node:test";
import { directory, obs, p25Site, recorder, type TestObservation } from "./helpers.ts";

const N = 2500;
const talkgroups = Array.from({ length: N }, (_, i) => ({ number: i + 1, alpha: `TG ${i + 1}`, description: `Talkgroup ${i + 1}`, mode: "D", tag: "Law Dispatch", category: "County", priority: "1" }));
const big = (more: Partial<TestObservation> = {}) => obs(recorder(), [p25Site(1, 1, 851_000_000)], { talkgroups, heardTalkgroups: [{ number: 5, grants: 3, sites: [0], encrypted: false }], ...more });
type D = ReturnType<typeof directory>;
const count = (d: D, sql: string) => (d.db.raw.prepare(sql).get() as { n: number }).n;
/** The database's batches, those `bad` says failing (and so undone). */
function failing(d: D, bad: (n: number) => boolean) {
  const batch = d.db.batch.bind(d.db);
  let n = 0;
  d.db.batch = async (stmts) => {
    if (stmts.some((s) => s.sql.startsWith("INSERT INTO candidates")) && bad(++n)) throw new Error("D1_ERROR: stopped");
    await batch(stmts);
  };
  return () => void (d.db.batch = batch);
}
const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const was = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = was;
  }
};

test("a big share is written in parts, and is all there, in few revisions", async () => {
  const d = directory();
  const a = await d.share(big());
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const sets = count(d, "SELECT COUNT(*) AS n FROM changesets WHERE kind = 'share'");
  assert.ok(sets > 1, `${sets} parts`);
  assert.equal(count(d, "SELECT COUNT(DISTINCT observation_id) AS n FROM changesets"), 1);
  assert.equal(a.json.rev, count(d, "SELECT rev AS n FROM systems"));
  const tgs = (await d.get(`/systems/${a.json.system}/talkgroups`)).json.talkgroups;
  assert.deepEqual([tgs.length, tgs[2499].alpha, tgs[2499].category], [N, "TG 2500", "County"]);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM candidates"), N * 6 + 1);
  // A talkgroup, and its names: two each. (It was nineteen.)
  const revs = count(d, "SELECT COUNT(*) AS n FROM revisions");
  assert.ok(revs < N * 2 + 50, `${revs} revisions`);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM search_fts WHERE kind = 'talkgroup'"), N);
  // Shared again, nothing of it is written again.
  const b = await d.share({ ...big(), recorder: "r_0000000000", talkgroups: [] });
  assert.equal(b.json.system, a.json.system);
});

test("the version before a big share, and what it changed, can still be seen", async () => {
  const d = directory();
  const first = await d.share(big({ talkgroups: talkgroups.slice(0, 1) }));
  const all = await d.share(big());
  assert.equal(all.json.system, first.json.system);
  const was = (await d.get(`/systems/${all.json.system}/talkgroups?rev=${first.json.rev}`)).json.talkgroups;
  assert.deepEqual(was.map((t: { number: number }) => t.number), [1, 5]);
  const h = (await d.get(`/systems/${all.json.system}/history`)).json;
  assert.ok(!JSON.stringify(h).includes("names"), "bookkeeping isn't shown");
});

test("stopped partway, what was written stays, and the next share goes on from it", async () => {
  const d = directory();
  const o = big();
  const mend = failing(d, (n) => n === 3);
  await quiet(() => assert.rejects(d.share(o), /stopped/));
  mend();
  const had = count(d, "SELECT COUNT(*) AS n FROM talkgroups");
  assert.ok(had > 500 && had < N, `${had} kept`);
  assert.deepEqual(d.db.raw.prepare("SELECT status, note FROM observations").all(), [{ status: "failed", note: "D1_ERROR: stopped" }]);
  const sets = count(d, "SELECT COUNT(*) AS n FROM candidates");
  const b = await d.share(o);
  assert.equal(b.status, 201);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM talkgroups"), N);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM candidates"), N * 6 + 1, `none twice (${sets} before)`);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM search_fts WHERE kind = 'talkgroup'"), N);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM share_failures"), 0);
});

test("one that keeps failing is refused after three times, before anything is written; the recorder's others aren't", async () => {
  const d = directory();
  const o = big();
  const mend = failing(d, (n) => n <= 3);
  for (let i = 0; i < 3; i++) await quiet(() => assert.rejects(d.share(o), /stopped/));
  const kept = Object.keys(d.kept).length;
  const r = await d.share(o);
  assert.equal(r.status, 429);
  assert.match(r.json.error, /failed 3 times/);
  assert.equal(Object.keys(d.kept).length, kept);
  const other = await d.share(obs(o.recorder, [p25Site(1, 1, 860_000_000, { sysId: 0x222 })], { system: { type: "p25", name: "Another", sites: [p25Site(1, 1, 860_000_000, { sysId: 0x222 })] } }));
  assert.equal(other.status, 201);
  // Once the hour is over it's taken, and forgotten.
  d.db.raw.prepare("UPDATE share_failures SET until = 1").run();
  mend();
  assert.equal((await d.share(o)).status, 201);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM share_failures"), 0);
});

test("any one part of a share, reverted, takes all of it back, and that can be reverted too", async () => {
  const d = directory();
  const a = await d.share(big());
  const part = (d.db.raw.prepare("SELECT id FROM changesets WHERE kind = 'share' ORDER BY rowid LIMIT 1").get() as { id: string }).id;
  const r = await d.post(`/changesets/${part}/revert`);
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  assert.deepEqual(r.json.conflicts, []);
  for (const t of ["talkgroups", "candidates", "supporters", "systems", "sites"]) assert.equal(count(d, `SELECT COUNT(*) AS n FROM ${t}`), 0, t);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM observations WHERE status = 'reverted'"), 1);
  const again = await d.post(`/changesets/${r.json.changesetId}/revert`);
  assert.equal(again.status, 200);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM talkgroups"), N);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM supporters"), N * 6 + 1);
  assert.equal((await d.get(`/systems/${a.json.system}`)).status, 200);
});
