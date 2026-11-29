/**
 * Local copy of the big tables, kept up to date with changes only.
 *
 * Every synced table has a `sync_ver` column (migration 012): a number from one database sequence,
 * set each time a row is inserted or updated. We remember the highest number seen per table and next
 * time ask only for rows above it, so a refresh downloads what changed instead of years of history.
 *
 * Rows from two transactions can commit out of order (a lower number can appear after a higher one was
 * read), so each request reaches back MARGIN numbers. Rows come back again harmlessly: they replace
 * themselves by id.
 */
export type Row = Record<string, any>;

export const MARGIN = 500;

export interface TableCache {
  ver: number;
  rows: Map<number, Row>;
}

export const emptyTable = (): TableCache => ({ ver: 0, rows: new Map() });

/** Where the next request starts: a little before the highest number seen. */
export const startAfter = (t: TableCache): number => Math.max(0, t.ver - MARGIN);

/** Puts fetched rows into the table copy (newer replaces older by id) and moves its high-water mark. */
export function merge(t: TableCache, rows: Row[], verOf: (r: Row) => number = (r) => Number(r.sync_ver)): void {
  for (const r of rows) {
    t.rows.set(Number(r.id), r);
    const v = verOf(r);
    if (v > t.ver) t.ver = v;
  }
}

/** The table's rows in id order (the order the rest of the engine has always received them in). */
export const sorted = (t: TableCache): Row[] => [...t.rows.values()].sort((a, b) => Number(a.id) - Number(b.id));

/** Drops rows that point at a product that no longer exists (deleting a product removes its stock history). */
export function pruneByProduct(t: TableCache, liveIds: Set<number>): void {
  for (const [id, r] of t.rows) if (r.product_id != null && !liveIds.has(Number(r.product_id))) t.rows.delete(id);
}

/* ---------- Saving between app openings ---------- */
export interface Snapshot {
  v: number;
  uid: string;
  role: string;
  fullAt: number;
  tables: Record<string, { ver: number; rows: Row[] }>;
}

export function toSnapshot(meta: { v: number; uid: string; role: string; fullAt: number }, tables: Record<string, TableCache>): Snapshot {
  const out: Snapshot = { ...meta, tables: {} };
  for (const [name, t] of Object.entries(tables)) out.tables[name] = { ver: t.ver, rows: [...t.rows.values()] };
  return out;
}

export function fromSnapshot(s: Snapshot): Record<string, TableCache> {
  const out: Record<string, TableCache> = {};
  for (const [name, t] of Object.entries(s.tables)) out[name] = { ver: t.ver, rows: new Map(t.rows.map((r) => [Number(r.id), r])) };
  return out;
}
