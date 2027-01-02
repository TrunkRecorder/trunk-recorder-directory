// Undoing changes (docs/design.md, "Reverting"). A revert is a new change set
// that puts each field back — if nothing changed it since; a field changed
// again since is a conflict, left as it is and reported. A revert is a change
// set like any other, so it can be reverted too. Merges revert the same way:
// both systems come back with their IDs, and their redirects go.

import { type Db, IN_LIST, list, type Row } from "./db.ts";
import { type Backer, NameIndex, type Names, namesOf, pool, putNames } from "./names.ts";
import { reindex } from "./share.ts";
import { ChangeSet, type ChangeSetInfo, type KindName, PREFIX_KIND } from "./store.ts";

interface Rev {
  seq: number;
  changeset_id: string;
  record_kind: KindName;
  record_id: string;
  field: string;
  before: string | null;
  after: string | null;
}

export interface Conflict {
  kind: string;
  id: string;
  field: string;
  why: string;
}

export interface RevertResult {
  changesetId: string | null;
  reverted: number;
  conflicts: Conflict[];
  systems: Record<string, number>;
}

const json = (s: string | null) => (s === null ? null : JSON.parse(s));
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A new record's revision has the names it was made with (`ChangeSet.kept`): those, and then it. */
function each(r: Rev): Rev[] {
  if (r.field !== "*" || r.before !== null || (r.record_kind as string) === "names") return [r];
  const { names, ...after } = JSON.parse(r.after!) as Record<string, unknown>;
  if (!names) return [r];
  return [{ ...r, record_kind: "names", field: "data", after: JSON.stringify(names) }, { ...r, after: JSON.stringify(after) }];
}

/**
 * What people call records, put back: of what a change did to a record's names, whatever still is as that change left it.
 * (Everyone's are in one row, so undoing one's leaves what others said since.)
 */
class NamesUndone {
  /** Record → the fields something was taken from. */
  readonly touched = new Map<string, Set<string>>();
  private cs: ChangeSet;

  constructor(cs: ChangeSet) {
    this.cs = cs;
  }

  async undo(id: string, before: Names, after: Names): Promise<void> {
    const now = namesOf((await this.cs.get("names", id))?.data);
    const of = (n: Names, f: string, v: string, who: string) => n[f]?.find((x) => x.v === v)?.by.find((b) => b[0] === who);
    for (const [f, values] of Object.entries(pool(before, after)))
      for (const { v, by } of values)
        for (const [who] of by) {
          const was = of(before, f, v, who);
          const then = of(after, f, v, who);
          if (same(was, then) || !same(of(now, f, v, who), then)) continue;
          const x = (now[f] ??= []).find((o) => o.v === v) ?? now[f][now[f].push({ v, by: [] }) - 1];
          x.by = x.by.filter((b) => b[0] !== who);
          if (was) x.by.push(was);
          this.touched.set(id, (this.touched.get(id) ?? new Set()).add(f));
        }
    for (const f of Object.keys(now)) now[f] = now[f].filter((x) => x.by.length);
    await putNames(this.cs, id, now);
  }

  /** Fields whose value no one stands by now that this is undone: another's, or none. */
  async settle(): Promise<void> {
    if (!this.touched.size) return;
    const names = await NameIndex.load(this.cs, [...this.touched.keys()]);
    for (const [id, fields] of this.touched) {
      const kind = PREFIX_KIND[id.slice(0, id.indexOf("_"))];
      for (const f of fields) await names.rechoose(kind, id, f);
    }
  }
}

/**
 * Changes from when each value and each who backed it was a row (before migration 0013), as changes of names. Those rows
 * are still there to say what a change was of.
 */
async function oldNames(db: Db, revisions: Rev[]): Promise<(r: Rev) => { id: string; before: Names; after: Names }[] | null> {
  const rows = new Map<string, Row>();
  for (const r of revisions) if ((r.record_kind === OLD[0] || r.record_kind === OLD[1]) && r.field === "*") rows.set(r.record_id, json(r.after ?? r.before));
  const ids = (kind: string) => revisions.filter((r) => r.record_kind === kind).map((r) => r.record_id);
  const read = async (table: string, column: string, of: unknown[]) => {
    const got = of.length ? await db.all<Row>(`SELECT * FROM ${table} WHERE ${column} ${IN_LIST}`, [list(of)]) : [];
    for (const x of got) rows.set(x.id as string, x);
    return got;
  };
  await read("supporters", "id", ids(OLD[1]));
  const cands = [...new Set([...ids(OLD[0]), ...[...rows.values()].flatMap((x) => (x.candidate_id ? [x.candidate_id as string] : []))])];
  await read("candidates", "id", cands);
  const backers = new Map<string, Row[]>();
  for (const s of await read("supporters", "candidate_id", ids(OLD[0]))) backers.set(s.candidate_id as string, [...(backers.get(s.candidate_id as string) ?? []), s]);
  const backer = (s: Row): Backer => [s.actor as string, s.at as number, s.weight as number, s.void ? 1 : 0, (s.source as string) ?? ""];
  const names = (c: Row, by: Backer[]): Names => ({ [c.field as string]: [{ v: c.value as string, by }] });
  return (r) => {
    if (r.record_kind !== OLD[0] && r.record_kind !== OLD[1]) return null;
    const x = rows.get(r.record_id);
    const c = r.record_kind === OLD[0] ? x : rows.get(x?.candidate_id as string);
    if (!x || !c) return [];
    if (r.record_kind === OLD[0]) {
      // (Made or gone, it was nothing without who backed it.) Moved, by a merge: with who backs it.
      if (r.field !== "record_id") return [];
      const its = names(c, (backers.get(r.record_id) ?? []).map(backer));
      return [{ id: json(r.after), before: {}, after: its }, { id: json(r.before), before: its, after: {} }];
    }
    const id = c.record_id as string;
    if (r.field === "*") return [{ id, before: r.before === null ? {} : names(c, [backer(json(r.before))]), after: r.after === null ? {} : names(c, [backer({ ...json(r.after), void: x.void, source: x.source })]) }];
    return [{ id, before: names(c, [backer({ ...x, [r.field]: json(r.before) })]), after: names(c, [backer({ ...x, [r.field]: json(r.after) })]) }];
  };
}
const OLD = ["candidate", "supporter"] as const;

/**
 * Undo `revisions` (newest first), as one change set. Changes since them in
 * change sets other than `undoing` make conflicts.
 */
async function undo(db: Db, revisions: Rev[], undoing: Set<string>, info: ChangeSetInfo): Promise<RevertResult> {
  const cs = new ChangeSet(db, info);
  const conflicts: Conflict[] = [];
  let reverted = 0;
  const later = async (r: Rev, field: string | null) => {
    const rows = await db.all<{ changeset_id: string }>(
      `SELECT changeset_id FROM revisions WHERE record_id = ? AND seq > ? ${field ? "AND (field = ? OR field = '*')" : ""}`,
      field ? [r.record_id, r.seq, field] : [r.record_id, r.seq],
    );
    return rows.some((x) => !undoing.has(x.changeset_id));
  };
  const names = new NamesUndone(cs);
  const old = await oldNames(db, revisions);
  for (const r of revisions.sort((a, b) => b.seq - a.seq).flatMap(each)) {
    const before = json(r.before);
    const after = json(r.after);
    if (r.record_kind === "names") {
      // (A whole row of them, or what they were.)
      const data = (x: unknown) => namesOf(x && typeof x === "object" ? (x as Row).data : x);
      await names.undo(r.record_id, data(before), data(after));
      reverted++;
      continue;
    }
    const was = old(r);
    if (was) {
      // (Where the record has since been merged into another, its names are that one's.)
      for (const x of was) await names.undo((await cs.get("names", x.id)) ? x.id : r.field === "record_id" ? x.id : await cs.resolve(x.id), x.before, x.after);
      reverted++;
      continue;
    }
    if (r.field === "*") {
      if (before === null) {
        // Made then: removed, if it hasn't changed since.
        if (await later(r, null)) conflicts.push({ kind: r.record_kind, id: r.record_id, field: "*", why: "changed since it was made" });
        else {
          await cs.remove(r.record_kind, r.record_id);
          reverted++;
        }
      } else if (after === null) {
        await cs.restore(r.record_kind, before);
        reverted++;
      }
      continue;
    }
    const row = await cs.get(r.record_kind, r.record_id);
    if (!row) {
      conflicts.push({ kind: r.record_kind, id: r.record_id, field: r.field, why: "it's gone" });
      continue;
    }
    if (!same(row[r.field], after) && (await later(r, r.field))) {
      conflicts.push({ kind: r.record_kind, id: r.record_id, field: r.field, why: "changed again since" });
      continue;
    }
    await cs.set(r.record_kind, r.record_id, r.field, before);
    reverted++;
  }
  await names.settle();
  if (cs.empty) return { changesetId: null, reverted, conflicts, systems: {} };
  if (conflicts.length) info.note = `${info.note ?? ""}${info.note ? " · " : ""}${conflicts.length} change(s) left: changed since`;
  const revs = await cs.commit();
  for (const s of revs.keys()) await reindex(db, s);
  return { changesetId: cs.id, reverted, conflicts, systems: Object.fromEntries(revs) };
}

/** Revert one change set. A share's that was written in parts: all of them. */
export async function revertChangeset(db: Db, id: string, actor: Omit<ChangeSetInfo, "kind" | "revertsId">): Promise<RevertResult> {
  const cs = (await db.all("SELECT id, kind, actor_id, observation_id FROM changesets WHERE id = ?", [id]))[0];
  if (!cs) throw new Error("no such change set");
  const sets = cs.kind === "share" && cs.observation_id ? (await db.all<{ id: string }>("SELECT id FROM changesets WHERE actor_id = ? AND observation_id = ? AND kind = 'share'", [cs.actor_id, cs.observation_id])).map((r) => r.id) : [id];
  const revisions = await db.all<Rev>(`SELECT * FROM revisions WHERE changeset_id ${IN_LIST} ORDER BY seq`, [list(sets)]);
  const res = await undo(db, revisions, new Set(sets), { ...actor, kind: "revert", revertsId: id, note: actor.note ?? "" });
  await db.batch([{ sql: "UPDATE observations SET status = 'reverted' WHERE changeset_id IN (SELECT value FROM json_each(?))", params: [list(sets)] }]);
  return res;
}

/** Put a system back as it was at version `rev`: every change set since, undone as one. */
export async function revertSystemTo(db: Db, systemId: string, rev: number, actor: Omit<ChangeSetInfo, "kind" | "revertsId">): Promise<RevertResult> {
  const sets = await db.all<{ changeset_id: string }>("SELECT changeset_id FROM system_revs WHERE system_id = ? AND rev > ? ORDER BY rev DESC", [systemId, rev]);
  if (!sets.length) return { changesetId: null, reverted: 0, conflicts: [], systems: {} };
  const ids = sets.map((s) => s.changeset_id);
  const revisions: Rev[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const some = ids.slice(i, i + 90);
    revisions.push(...(await db.all<Rev>(`SELECT * FROM revisions WHERE changeset_id IN (${some.map(() => "?").join(", ")})`, some)));
  }
  return undo(db, revisions, new Set(ids), { ...actor, kind: "revert", note: actor.note || `back to version ${rev}` });
}

/** Undo everything one recorder or account did (vandalism), newest first. */
export async function revertActor(db: Db, actorId: string, actor: Omit<ChangeSetInfo, "kind" | "revertsId">): Promise<RevertResult> {
  const ids = (await db.all<{ id: string }>("SELECT id FROM changesets WHERE actor_id = ? AND kind != 'revert' ORDER BY at DESC", [actorId])).map((r) => r.id);
  const revisions: Rev[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const some = ids.slice(i, i + 90);
    revisions.push(...(await db.all<Rev>(`SELECT * FROM revisions WHERE changeset_id IN (${some.map(() => "?").join(", ")})`, some)));
  }
  return undo(db, revisions, new Set(ids), { ...actor, kind: "revert", note: actor.note || `everything ${actorId} did` });
}
