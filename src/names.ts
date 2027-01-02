// What a person wrote (a talkgroup's name, a site's name, a tag) is an
// assertion: a candidate value, backed by its supporters. The value shown is
// the best-supported one; a challenger must lead by a margin to replace it,
// so names don't flip between two camps; a steward's lock beats everything.
// docs/design.md, "Choosing between names".
//
// All of a record's are one row (`names`): field → its values, each with who backs
// it. A NameIndex holds them, and the locks, in memory for a change set (one read
// each), so a share of thousands of talkgroups doesn't make thousands of queries.

import type { Row } from "./db.ts";
import type { Source } from "./observation.ts";
import type { ChangeSet, KindName } from "./store.ts";

/** How far a challenger must lead the value shown to replace it (supporters' weight). */
export const TEXT_MARGIN = 2;
/** Settings (mode, tag, category, priority) change on any lead. */
export const SETTING_MARGIN = 0.5;
/** Support halves in this long. */
export const HALF_LIFE_MS = 365 * 24 * 3600 * 1000;

export const TEXT_FIELDS = new Set(["alpha", "description", "name"]);

/** Who backs a value: who, when they first said so, their weight, whether they've since said otherwise, and where they had it from. */
export type Backer = [actor: string, at: number, weight: number, void_: 0 | 1, source: string];
export interface Value {
  v: string;
  by: Backer[];
}
export type Names = Record<string, Value[]>;

/** Put `b` among a value's backers: each is there once, the one that counts kept. */
function back(x: Value, b: Backer): void {
  const i = x.by.findIndex((o) => o[0] === b[0]);
  if (i < 0) x.by.push(b);
  else if (x.by[i][3] && !b[3]) x.by[i] = b;
}

/** `names` and `more` as one (what a merge does): every value, with everyone who backs it. */
export function pool(names: Names, more: Names): Names {
  const out: Names = {};
  for (const from of [names, more])
    for (const [f, values] of Object.entries(from))
      for (const { v, by } of values) {
        const has = (out[f] ??= []);
        let x = has.find((o) => o.v === v);
        if (!x) has.push((x = { v, by: [] }));
        for (const b of by) back(x, [...b]);
      }
  return out;
}

/** A row's `data`. */
export const namesOf = (data: unknown): Names => (data ? pool(JSON.parse(data as string) as Names, {}) : {});

/** Write a record's names as `names`: made, changed, or gone if there are none. */
export async function putNames(cs: ChangeSet, id: string, names: Names): Promise<void> {
  const some = Object.fromEntries(Object.entries(names).filter(([, v]) => v.length));
  const row = await cs.get("names", id);
  if (!Object.keys(some).length) return void (row && (await cs.remove("names", id)));
  if (row) await cs.set("names", id, "data", JSON.stringify(some));
  else await cs.create("names", { record_id: id, v: 0, data: JSON.stringify(some) });
}

export class NameIndex {
  private names = new Map<string, Names>();
  /** record id → field → locks. */
  private locks = new Map<string, Map<string, Row[]>>();
  private quarantined = new Set<string>();

  readonly cs: ChangeSet;

  private constructor(cs: ChangeSet) {
    this.cs = cs;
  }

  /** The names of these records (a system, its sites and talkgroups), read once. */
  static async load(cs: ChangeSet, recordIds: string[]): Promise<NameIndex> {
    const x = new NameIndex(cs);
    x.quarantined = new Set((await cs.db.all<{ actor: string }>("SELECT actor FROM quarantined")).map((r) => r.actor));
    for (const r of await cs.load("names", recordIds)) x.names.set(r.record_id as string, namesOf(r.data));
    for (const l of await cs.by("lock", "record_id", recordIds)) x.addLock(l);
    return x;
  }

  private addLock(l: Row) {
    const byField = this.locks.get(l.record_id as string) ?? new Map<string, Row[]>();
    this.locks.set(l.record_id as string, byField);
    byField.set(l.field as string, [...(byField.get(l.field as string) ?? []), l]);
  }

  /** What's been given for a record's field. */
  values(id: string, field: string): Value[] {
    return this.names.get(id)?.[field] ?? [];
  }

  /** A value's support now: its backers' weights, halving each year, quarantined ones left out. */
  score(x: Value): number {
    let n = 0;
    for (const [actor, at, weight, gone] of x.by) {
      if (gone || this.quarantined.has(actor)) continue;
      n += weight * 0.5 ** ((this.cs.at - at) / HALF_LIFE_MS);
    }
    return n;
  }

  /**
   * `actor` says `field` of record `id` is `value` (from `source`, kept with
   * its support): its support goes to that
   * candidate (and leaves any other it backed for the field), and the value
   * shown is chosen again.
   */
  async assert(kind: KindName, id: string, field: string, value: string, actor: string, source: Source = "user", weight = 1): Promise<void> {
    const names = this.names.get(id) ?? {};
    this.names.set(id, names);
    const values = (names[field] ??= []);
    let changed = false;
    let said = values.find((x) => x.v === value);
    if (!said) values.push((said = { v: value, by: [] }));
    for (const x of values) {
      if (x === said) continue;
      for (const b of x.by) if (b[0] === actor && !b[3]) changed = !!(b[3] = 1);
    }
    const mine = said.by.find((b) => b[0] === actor);
    if (!mine) changed = !!said.by.push([actor, this.cs.at, weight, 0, source]);
    else if (mine[3] || mine[4] !== source) {
      [mine[3], mine[4]] = [0, source];
      changed = true;
    }
    if (changed) await putNames(this.cs, id, names);
    await this.choose(kind, id, field);
  }

  /** `actor` no longer says `field` of record `id` is `value`: its support goes, and the field is empty when no one says anything of it any more. */
  async retract(kind: KindName, id: string, field: string, value: string, actor: string): Promise<void> {
    const mine = this.values(id, field).filter((x) => x.v === value).flatMap((x) => x.by).filter((b) => b[0] === actor && !b[3]);
    if (!mine.length) return;
    for (const b of mine) b[3] = 1;
    await putNames(this.cs, id, this.names.get(id)!);
    await this.choose(kind, id, field);
    if (!this.backed(id, field) && !this.locks.get(id)?.get(field)?.length) await this.cs.set(kind, id, field, "");
  }

  /** Anyone stands by a value of the field (or by `value`). */
  backed(id: string, field: string, value?: string): boolean {
    return this.values(id, field).some((x) => (value === undefined || x.v === value) && this.score(x) > 0);
  }

  /** The field's value is no longer one anyone stands by: another that someone does, or none. */
  async rechoose(kind: KindName, id: string, field: string): Promise<void> {
    const row = await this.cs.get(kind, id);
    if (!row || !row[field] || this.locks.get(id)?.get(field)?.length || this.backed(id, field, String(row[field]))) return;
    if (this.backed(id, field)) await this.choose(kind, id, field);
    else await this.cs.set(kind, id, field, "");
  }

  /** Set the field to its locked value, or to the best-supported candidate if it leads by the margin. */
  async choose(kind: KindName, id: string, field: string): Promise<void> {
    const cs = this.cs;
    const row = await cs.get(kind, id);
    if (!row) return;
    const locks = this.locks.get(id)?.get(field) ?? [];
    if (locks.length) {
      // The latest (in the same millisecond: the one added last).
      const lock = locks.reduce((a, b) => ((b.at as number) >= (a.at as number) ? b : a));
      await cs.set(kind, id, field, lock.value);
      return;
    }
    const scored = this.values(id, field).map((x) => ({ value: x.v, score: this.score(x) }));
    const current = String(row[field] ?? "");
    const best = scored.filter((c) => c.score > 0).sort((a, b) => b.score - a.score || (a.value === current ? -1 : b.value === current ? 1 : 0))[0];
    if (!best || best.value === current) return;
    const curScore = scored.find((c) => c.value === current)?.score ?? 0;
    const margin = TEXT_FIELDS.has(field) ? TEXT_MARGIN : SETTING_MARGIN;
    // An empty field takes the first value anyone gives it; so does one no one stands by any more
    // (its only supporter corrected it).
    // (Support decays by the millisecond: a lead of exactly the margin counts.)
    if (!current || curScore <= 0 || best.score >= curScore + margin - 1e-6) await cs.set(kind, id, field, best.value);
  }

  /** The candidates of a record's field, with their support (for pages). */
  view(id: string, field: string): { value: string; score: number; supporters: number }[] {
    return this.values(id, field)
      .map((x) => ({ value: x.v, score: Math.round(this.score(x) * 100) / 100, supporters: x.by.filter((b) => !b[3]).length }))
      .sort((a, b) => b.score - a.score);
  }

  /** A lock, from now on. */
  async lock(kind: KindName, id: string, field: string, value: string, by: string, reason: string): Promise<void> {
    this.addLock(await this.cs.create("lock", { record_id: id, field, value, by, at: this.cs.at, reason }));
    await this.choose(kind, id, field);
  }
}
