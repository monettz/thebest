import { describe, expect, it } from 'vitest';
import { MARGIN, emptyTable, fromSnapshot, merge, pruneByProduct, sorted, startAfter, toSnapshot } from './rowCache';

describe('changes-only loading', () => {
  it('asks for everything the first time, then only for what is newer (with a safety margin)', () => {
    const t = emptyTable();
    expect(startAfter(t)).toBe(0);
    merge(t, [{ id: 1, sync_ver: 10 }, { id: 2, sync_ver: 2000 }]);
    expect(t.ver).toBe(2000);
    expect(startAfter(t)).toBe(2000 - MARGIN);
  });

  it('a changed row replaces the old copy by id instead of being added twice', () => {
    const t = emptyTable();
    merge(t, [{ id: 7, status: 'PAID', sync_ver: 5 }]);
    merge(t, [{ id: 7, status: 'VOID', sync_ver: 9 }, { id: 8, status: 'PAID', sync_ver: 6 }]);
    expect(sorted(t)).toEqual([
      { id: 7, status: 'VOID', sync_ver: 9 },
      { id: 8, status: 'PAID', sync_ver: 6 },
    ]);
  });

  it('rows fetched again inside the margin change nothing', () => {
    const t = emptyTable();
    merge(t, [{ id: 1, sync_ver: 100 }]);
    merge(t, [{ id: 1, sync_ver: 100 }]);
    expect(t.rows.size).toBe(1);
    expect(t.ver).toBe(100);
  });

  it('keeps id order for the rest of the engine, whatever order rows arrive in', () => {
    const t = emptyTable();
    merge(t, [{ id: 3, sync_ver: 1 }, { id: 1, sync_ver: 3 }, { id: 2, sync_ver: 2 }]);
    expect(sorted(t).map((r) => r.id)).toEqual([1, 2, 3]);
  });

  it('drops stock history and IMEIs of a deleted product', () => {
    const t = emptyTable();
    merge(t, [{ id: 1, product_id: 5, sync_ver: 1 }, { id: 2, product_id: 6, sync_ver: 2 }, { id: 3, product_id: null, sync_ver: 3 }]);
    pruneByProduct(t, new Set([6]));
    expect(sorted(t).map((r) => r.id)).toEqual([2, 3]);
  });

  it('survives being saved on the device and read back', () => {
    const t = emptyTable();
    merge(t, [{ id: 4, name: 'Samsung cover A15', sync_ver: 42 }]);
    const back = fromSnapshot(toSnapshot({ v: 1, uid: 'u', role: 'owner', fullAt: 0 }, { sales: t }));
    expect(back.sales.ver).toBe(42);
    expect(back.sales.rows.get(4)).toEqual({ id: 4, name: 'Samsung cover A15', sync_ver: 42 });
  });
});
