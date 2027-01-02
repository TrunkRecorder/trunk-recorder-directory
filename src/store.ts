// Writing records: every change goes through a ChangeSet, which keeps what each
// field was and became (a revision), and writes it all together at commit.
// That is what makes history, versions (a system's `rev`) and revert work the
// same for every kind of change, merges included: nothing is overwritten
// without its before.
//
// A ChangeSet reads through to the database and keeps what it changed in
// memory, so later reads in the same change set see its own writes. What it
// has read it doesn't ask for again, and it reads many at once (`load`, `by`):
// each query is a round trip to D1, so code that goes over a system's sites or
// talkgroups reads them all first, then finds each in memory. Evidence
// counters (`stats`: heard counts, first/last heard) change without revisions.

import { type Db, type Row, type Stmt, IN_LIST, insertRows, list, updateRows } from "./db.ts";
import { newId, type IdKind } from "./ids.ts";

interface Kind {
  table: string;
  key: string;
  prefix: IdKind | null;
  /** Revisioned columns. */
  fields: string[];
  /** Evidence columns: changed without revisions. */
  stats: string[];
  /** The field naming what it belongs to, whose system is its system (for versions). */
  of: string;
}

export const KINDS: Record<string, Kind> = {
  system: { table: "systems", key: "id", prefix: "sys", fields: ["type", "name", "wacn", "sys_id", "status", "merged_into", "lat", "lon", "created_at"], stats: ["updated_at"], of: "id" },
  site: { table: "sites", key: "id", prefix: "site", fields: ["system_id", "name", "rfss", "site", "nac", "modulation", "bandplan", "color_code", "lat", "lon", "loc_source", "status", "merged_into"], stats: ["first_heard", "last_heard"], of: "system_id" },
  freq: { table: "site_freqs", key: "id", prefix: "fq", fields: ["site_id", "freq_hz", "use", "channel"], stats: ["first_heard", "last_heard", "grants"], of: "site_id" },
  neighbour: { table: "site_neighbours", key: "id", prefix: "nb", fields: ["site_id", "neighbour_id"], stats: ["first_heard", "last_heard"], of: "site_id" },
  talkgroup: { table: "talkgroups", key: "id", prefix: "tg", fields: ["system_id", "number", "alpha", "description", "mode", "tag", "category", "priority", "status", "merged_into"], stats: ["first_heard", "last_heard", "grants", "encrypted"], of: "system_id" },
  license: { table: "fcc_licenses", key: "id", prefix: "lic", fields: ["system_id", "freq_hz", "call_sign", "name", "source"], stats: [], of: "system_id" },
  claim: { table: "claims", key: "id", prefix: "cl", fields: ["key", "record_kind", "record_id"], stats: ["observations", "first_seen", "last_seen"], of: "record_id" },
  redirect: { table: "redirects", key: "id", prefix: null, fields: ["new_id"], stats: [], of: "new_id" },
  names: { table: "names", key: "record_id", prefix: null, fields: ["data"], stats: ["v"], of: "record_id" },
  lock: { table: "locks", key: "id", prefix: "lock", fields: ["record_id", "field", "value", "by", "at", "reason"], stats: [], of: "record_id" },
};

export type KindName = keyof typeof KINDS;

/** Someone else changed the same names between this change set's reading them and writing: nothing was written. */
export class Raced extends Error {
  constructor() {
    super("the same names were changed at the same moment: try again");
  }
}

/** How many records are written at once, about, where it can be in parts. (In production a share of 16,000 revisions went through, and ones several times that were stopped.) */
const PART = 2_500;

/** An ID's kind, by its prefix. */
export const PREFIX_KIND: Record<string, KindName> = Object.fromEntries(
  Object.entries(KINDS).filter(([, t]) => t.prefix).map(([k, t]) => [t.prefix!, k]),
);

export interface ChangeSetInfo {
  actorKind: "recorder" | "contributor" | "steward" | "admin" | "system";
  actorId: string;
  kind: "share" | "edit" | "merge" | "split" | "revert" | "lock" | "hide" | "retire" | "unquarantine";
  observationId?: string;
  revertsId?: string;
  note?: string;
}

interface Revision {
  kind: string;
  id: string;
  field: string;
  before: unknown;
  after: unknown;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export class ChangeSet {
  id = newId("cs");
  readonly at: number;
  /** kind:id → the row now (null: removed). */
  private rows = new Map<string, Row | null>();
  /** kind:id of rows as they were in the database (to know insert vs update). */
  private stored = new Map<string, Row | null>();
  /** kind.column → what's been read by that column, and the IDs with (or once with) each value. */
  private indexes = new Map<string, { kind: KindName; column: string; read: Set<unknown>; ids: Map<unknown, Set<string>> }>();
  /** IDs made here: nothing in the database has them yet. */
  private made = new Set<unknown>();
  revisions: Revision[] = [];
  /** kind:id of records made since it was last written: their one revision has them as they end up. */
  private fresh = new Set<string>();
  /** kind:id of records made, changed or removed since it was last written. */
  private dirty = new Set<string>();
  /** The revision of each record's names since it was last written. */
  private renamed = new Map<string, Revision>();
  /** The change sets this was written as so far (`part`), and the fields they changed (kind.field). */
  private parts: string[] = [];
  private wrote = new Set<string>();
  private stats: Stmt[] = [];
  /** Systems whose version this change set makes. */
  readonly systems = new Set<string>();

  readonly db: Db;
  readonly info: ChangeSetInfo;

  constructor(db: Db, info: ChangeSetInfo, at = Date.now()) {
    this.db = db;
    this.info = info;
    this.at = at;
  }

  private k = (kind: string, id: string) => `${kind}:${id}`;

  /** `r` is record `id` now: kept, and found by its columns. */
  private put(kind: KindName, id: string, r: Row | null) {
    this.rows.set(this.k(kind, id), r);
    if (r) for (const x of this.indexes.values()) if (x.kind === kind) this.index(x, id, r);
  }

  private index(x: { column: string; ids: Map<unknown, Set<string>> }, id: string, r: Row) {
    const ids = x.ids.get(r[x.column]);
    if (ids) ids.add(id);
    else x.ids.set(r[x.column], new Set([id]));
  }

  /** A record as it is now (its own changes in), or null. */
  async get(kind: KindName, id: string): Promise<Row | null> {
    return this.rows.get(this.k(kind, id)) ?? (await this.load(kind, [id]))[0] ?? null;
  }

  /** Records by their IDs, as they are now (those there are). Read at once: getting one after is from memory. */
  async load(kind: KindName, ids: string[]): Promise<Row[]> {
    const t = KINDS[kind];
    const want = [...new Set(ids)];
    const unread = want.filter((id) => !this.rows.has(this.k(kind, id)) && !this.made.has(id));
    if (unread.length) {
      this.adopt(kind, await this.db.all(`SELECT * FROM ${t.table} WHERE ${t.key} ${IN_LIST}`, [list(unread)]));
      // (Not there: known, too.)
      for (const id of unread) {
        const key = this.k(kind, id);
        if (this.rows.has(key)) continue;
        this.stored.set(key, null);
        this.rows.set(key, null);
      }
    }
    return want.flatMap((id) => {
      const r = this.rows.get(this.k(kind, id));
      return r ? [r] : [];
    });
  }

  /**
   * Records of `kind` whose `column` is one of `values`, as they are now: the
   * database's, with this change set's changes in, and its new ones. Each
   * value is read once, all those not read yet in one query: ask for many at
   * once first, then for each.
   */
  async by(kind: KindName, column: string, values: unknown[]): Promise<Row[]> {
    const t = KINDS[kind];
    if (!t.fields.includes(column)) throw new Error(`${kind}.${column} isn't a revisioned field`);
    const name = `${kind}.${column}`;
    let x = this.indexes.get(name);
    if (!x) {
      x = { kind, column, read: new Set(), ids: new Map() };
      this.indexes.set(name, x);
      for (const [key, r] of this.rows) if (r && key.startsWith(`${kind}:`)) this.index(x, r[t.key] as string, r);
    }
    const { read, ids } = x;
    const want = [...new Set(values)];
    const unread = want.filter((v) => !read.has(v) && !this.made.has(v));
    if (unread.length) {
      this.adopt(kind, await this.db.all(`SELECT * FROM ${t.table} WHERE ${column} ${IN_LIST}`, [list(unread)]));
      for (const v of unread) read.add(v);
    }
    // (One whose column changed since is found by what it is now.)
    return want.flatMap((v) => [...(ids.get(v) ?? [])].flatMap((id) => {
      const r = this.rows.get(this.k(kind, id));
      return r && r[column] === v ? [r] : [];
    }));
  }

  /** Follow redirects (a merged record's ID) to the record now. */
  async resolve(id: string): Promise<string> {
    return (await this.resolveAll([id]))[0];
  }

  /** Each of `ids`, its redirects followed: all of them a step at a time. */
  async resolveAll(ids: string[]): Promise<string[]> {
    let now = ids;
    for (let i = 0; i < 8; i++) {
      const to = new Map((await this.load("redirect", now)).map((r) => [r.id as string, r.new_id as string]));
      if (!to.size) break;
      now = now.map((id) => to.get(id) ?? id);
    }
    return now;
  }

  /** The system a record (by its ID's kind) is of, or null. */
  async systemOf(id: string | null | undefined): Promise<string | null> {
    if (!id) return null;
    const kind = PREFIX_KIND[id.slice(0, id.indexOf("_"))];
    if (!kind) return null;
    if (kind === "system") return id;
    const r = await this.get(kind, id);
    return r ? this.systemOf(r[KINDS[kind].of] as string) : null;
  }

  /** Take rows read from the database (in bulk) as this change set's to work on. Returns them as they are now. */
  private adopt(kind: KindName, rows: Row[]): Row[] {
    const t = KINDS[kind];
    return rows.flatMap((r) => {
      const key = this.k(kind, r[t.key] as string);
      if (!this.rows.has(key)) {
        this.stored.set(key, r);
        this.put(kind, r[t.key] as string, { ...r });
      }
      const now = this.rows.get(key);
      return now ? [now] : [];
    });
  }

  private async touch(kind: KindName, r: Row) {
    const t = KINDS[kind];
    const sys = await this.systemOf(t.of === t.key ? (r[t.key] as string) : (r[t.of] as string));
    if (sys) this.systems.add(sys);
  }

  /** A new record (its ID made if it has none); every field a revision ('*'). */
  async create(kind: KindName, row: Row): Promise<Row> {
    const t = KINDS[kind];
    const id = (row[t.key] as string) ?? newId(t.prefix!);
    if (row[t.key] == null) this.made.add(id);
    const r = { ...row, [t.key]: id };
    const key = this.k(kind, id);
    if (!this.stored.has(key)) this.stored.set(key, null);
    this.put(kind, id, r);
    this.revisions.push({ kind, id, field: "*", before: null, after: r });
    this.fresh.add(key);
    this.dirty.add(key);
    await this.touch(kind, r);
    return r;
  }

  /** Change one field (a revision, if it changes). */
  async set(kind: KindName, id: string, field: string, value: unknown): Promise<void> {
    const t = KINDS[kind];
    if (!t.fields.includes(field)) throw new Error(`${kind}.${field} isn't a revisioned field`);
    const r = await this.get(kind, id);
    if (!r) throw new Error(`no ${kind} ${id}`);
    if (same(r[field], value)) return;
    // (Both systems' versions, when it moves from one to another.)
    await this.touch(kind, r);
    // (One made just now is kept as it ends up: no revision for each step.)
    if (!this.fresh.has(this.k(kind, id))) {
      // (A record's names are one value, changed a field at a time: one revision.)
      const had = kind === "names" ? this.renamed.get(id) : undefined;
      if (had) had.after = value ?? null;
      else {
        const rev = { kind, id, field, before: r[field] ?? null, after: value ?? null };
        this.revisions.push(rev);
        if (kind === "names") this.renamed.set(id, rev);
      }
    }
    this.dirty.add(this.k(kind, id));
    r[field] = value;
    this.put(kind, id, r);
    await this.touch(kind, r);
  }

  /** Remove a record (a revision '*' to null). Used by revert; everything else retires or merges. */
  async remove(kind: KindName, id: string): Promise<void> {
    const r = await this.get(kind, id);
    if (!r) return;
    await this.touch(kind, r);
    this.revisions.push({ kind, id, field: "*", before: r, after: null });
    this.fresh.delete(this.k(kind, id));
    if (kind === "names") this.renamed.delete(id);
    this.dirty.add(this.k(kind, id));
    this.rows.set(this.k(kind, id), null);
  }

  /** Put a removed record back as it was. */
  async restore(kind: KindName, row: Row): Promise<void> {
    const t = KINDS[kind];
    const id = row[t.key] as string;
    if (await this.get(kind, id)) return;
    this.put(kind, id, { ...row });
    this.revisions.push({ kind, id, field: "*", before: null, after: row });
    this.dirty.add(this.k(kind, id));
    await this.touch(kind, row);
  }

  /** Change evidence counters (no revision): `values` are set; `add` are added to. */
  async stat(kind: KindName, id: string, values: Row, add: Row = {}): Promise<void> {
    const r = await this.get(kind, id);
    if (!r) return;
    this.dirty.add(this.k(kind, id));
    for (const [f, v] of Object.entries(values)) r[f] = v;
    for (const [f, v] of Object.entries(add)) r[f] = ((r[f] as number) ?? 0) + (v as number);
  }

  /** Statements to run with the commit (evidence tables that aren't records). */
  raw(...stmts: Stmt[]): void {
    this.stats.push(...stmts);
  }

  /** Mark a system's version as made by this change set, without a revision (evidence only). */
  bump(systemId: string): void {
    this.systems.add(systemId);
  }

  /** Whether it changes any of these fields, by kind of record (`*`: one made or removed). */
  changed(fields: Record<string, string[]>): boolean {
    return this.revisions.some((r) => fields[r.kind]?.includes(r.field)) || Object.entries(fields).some(([k, fs]) => fs.some((f) => this.wrote.has(`${k}.${f}`)));
  }

  get empty(): boolean {
    return !this.revisions.length && !this.parts.length;
  }

  /** The change set it was written as: the last of them, if in parts. Null: it changed nothing. */
  get written(): string | null {
    return this.revisions.length ? this.id : (this.parts[this.parts.length - 1] ?? null);
  }

  /**
   * Between two records, in something that can be very big (a statewide system's talkgroups): write what there is so
   * far, if that's much, as a change set of its own, and go on. D1 stops a batch that runs long, undoes it, and still
   * charges for every row; and a share that stops after some parts goes on from there when it's sent again.
   */
  async part(): Promise<void> {
    if (this.dirty.size < PART) return;
    await this.write();
    for (const r of this.revisions) this.wrote.add(`${r.kind}.${r.field}`);
    if (this.revisions.length) this.parts.push(this.id);
    for (const key of this.dirty) {
      const now = this.rows.get(key);
      this.stored.set(key, now ? { ...now } : null);
    }
    this.dirty.clear();
    this.fresh.clear();
    this.renamed.clear();
    this.revisions = [];
    this.stats = [];
    this.systems.clear();
    this.id = newId("cs");
  }

  /** The revisions as they're kept: a new record's has the names it was made with (`names`), for one row and not two. */
  private kept(): unknown[][] {
    const made = new Set(this.revisions.filter((r) => r.field === "*" && r.before === null && r.kind !== "names").map((r) => r.id));
    const withIts = (r: Revision) => r.kind === "names" && r.field === "*" && r.before === null && made.has(r.id);
    const names = new Map(this.revisions.filter(withIts).map((r) => [r.id, (r.after as Row).data]));
    return this.revisions.filter((r) => !withIts(r)).map((r) => {
      const its = r.field === "*" && r.before === null && r.kind !== "names" ? names.get(r.id) : undefined;
      const after = its === undefined ? r.after : { ...(r.after as Row), names: its };
      return [this.id, r.kind, r.id, r.field, r.before === null ? null : JSON.stringify(r.before), after === null ? null : JSON.stringify(after)];
    });
  }

  /** Write it all, in one batch. The new version of each system it changed. */
  async commit(): Promise<Map<string, number>> {
    const changed = await this.write();
    const revs = new Map<string, number>();
    if (changed.length) {
      const got = await this.db.all<{ system_id: string; rev: number }>(`SELECT system_id, rev FROM system_revs WHERE changeset_id = ?`, [this.id]);
      for (const g of got) revs.set(g.system_id, g.rev);
    }
    return revs;
  }

  /** The systems it made a new version of. */
  private async write(): Promise<string[]> {
    const stmts: Stmt[] = [];
    const revisioned = this.revisions.length > 0;
    if (revisioned) {
      const i = this.info;
      stmts.push({
        sql: "INSERT INTO changesets (id, at, actor_kind, actor_id, kind, observation_id, reverts_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: [this.id, this.at, i.actorKind, i.actorId, i.kind, i.observationId ?? null, i.revertsId ?? null, i.note ?? ""],
      });
    }
    // New rows, as multi-row INSERTs by table and column set; changed ones, as multi-row UPDATEs by the columns changed.
    const updates = new Map<string, { table: string; key: string; cols: string[]; rows: unknown[][] }>();
    const inserts = new Map<string, { table: string; cols: string[]; rows: unknown[][] }>();
    const named: unknown[][] = [];
    for (const key of this.dirty) {
      const now = this.rows.get(key) ?? null;
      const [kind, ...rest] = key.split(":");
      const id = rest.join(":");
      const t = KINDS[kind];
      const was = this.stored.get(key) ?? null;
      if (kind === "names" && was) {
        named.push([id, was.v]);
        if (now) now.v = (was.v as number) + 1;
      }
      if (!now && was) stmts.push({ sql: `DELETE FROM ${t.table} WHERE ${t.key} = ?`, params: [id] });
      else if (now && !was) {
        const cols = Object.keys(now).sort();
        const g = `${t.table}(${cols.join(",")})`;
        const e = inserts.get(g) ?? { table: t.table, cols, rows: [] };
        e.rows.push(cols.map((c) => now[c] ?? null));
        inserts.set(g, e);
      } else if (now && was) {
        const cols = Object.keys(now).filter((c) => c !== t.key && !same(now[c], was[c]));
        if (!cols.length) continue;
        const g = `${t.table}(${cols.sort().join(",")})`;
        const e = updates.get(g) ?? { table: t.table, key: t.key, cols, rows: [] };
        e.rows.push([id, ...cols.map((c) => now[c] ?? null)]);
        updates.set(g, e);
      }
    }
    // Names as they were read, or none of it (json() of what isn't JSON is an error, which undoes the batch).
    for (let i = 0; i < named.length; i += 5000) {
      stmts.unshift({ sql: "SELECT CASE WHEN EXISTS (SELECT 1 FROM json_each(?) j LEFT JOIN names n ON n.record_id = j.value ->> 0 WHERE n.v IS NOT j.value ->> 1) THEN json('raced') END AS ok", params: [JSON.stringify(named.slice(i, i + 5000))] });
    }
    for (const e of updates.values()) stmts.push(...updateRows(e.table, e.key, e.cols, e.rows));
    for (const e of inserts.values()) stmts.push(...insertRows(e.table, e.cols, e.rows));
    stmts.push(
      ...insertRows(
        "revisions",
        ["changeset_id", "record_kind", "record_id", "field", "before", "after"],
        this.kept(),
      ),
    );
    stmts.push(...this.stats);
    // A new version of each system it changed (atomically, in the batch).
    const changed = revisioned ? [...this.systems] : [];
    for (const s of changed) {
      stmts.push({ sql: "INSERT INTO system_revs (system_id, rev, changeset_id) SELECT id, rev + 1, ? FROM systems WHERE id = ?", params: [this.id, s] });
      stmts.push({ sql: "UPDATE systems SET rev = rev + 1, updated_at = ? WHERE id = ?", params: [this.at, s] });
    }
    try {
      await this.db.batch(stmts);
    } catch (e) {
      throw e instanceof Error && /malformed JSON|UNIQUE constraint failed: names\./.test(e.message) ? new Raced() : e;
    }
    return changed;
  }
}
