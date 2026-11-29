/**
 * Loads the tables from Supabase into the in-memory engine (the cache the business rules run on).
 * Small tables are read whole; big ones only for rows changed since the last load (./rowCache).
 * Called through ./sync (`ensureFresh` before reads, `commit` after writes). Rows keep the database ids,
 * so ids on screen always match what the server holds.
 */
import type { PaymentMethod, ProductType } from '@shared/constants';
import { todayDar } from '@/lib/dar';
import { supabase } from '@/lib/supabase';
import { userNumId } from '@/lib/ids';
import { DEFAULT_SETTINGS, type Settings } from './seed';
import { hydrateCatalog, type Movement } from './api';
import { hydrateInventory } from './inventory';
import { hydrateSales, type SaleRecord, type Customer } from './sales';
import { hydrateLedger } from './ledger';
import { hydrateStockTakes } from './stocktake';
import { hydrateUsers } from './users';
import { hydrateAudit, type AuditAction } from './audit';
import { hydrateSms } from './sms';
import { setLoader } from './sync';
import { emptyTable, fromSnapshot, merge, pruneByProduct, sorted, startAfter, toSnapshot, type Row, type Snapshot, type TableCache } from './rowCache';
import { idbClear, idbDel, idbGet, idbSet } from '@/lib/idbCache';

const PAGE = 1000;

/** PostgREST returns at most 1000 rows per request, so read pages until one comes back short. */
async function all(table: string, columns: string, order = 'id'): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from(table).select(columns).order(order, { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    const rows = (data ?? []) as unknown as Row[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

function emptyAll(): void {
  hydrateCatalog([], [], DEFAULT_SETTINGS);
  hydrateInventory({ units: [], suppliers: [], purchases: [], payments: [], transfers: [] });
  hydrateSales([], []);
  hydrateLedger([], []);
  hydrateStockTakes([]);
  hydrateUsers([]);
  hydrateAudit([]);
  hydrateSms([]);
}

/** Wipes the in-memory copy and the one saved on this device (on sign-out, so the next user never sees the previous user's data). */
export function clearAll(): void {
  cache = null;
  restoredFor = null;
  emptyAll();
  void idbClear();
}

const toSettings = (r: Row | undefined): Settings =>
  r
    ? {
        shopName: r.shop_name,
        shopPhone: r.shop_phone ?? '',
        shopAddress: r.shop_address ?? '',
        receiptFooter: r.receipt_footer ?? '',
        smsDaily: r.sms_daily,
        smsPurchase: r.sms_purchase,
        smsDebtPayment: r.sms_debt_payment,
        smsReminders: r.sms_reminders,
        dailyTime: r.daily_time,
        ownerPhone: r.owner_phone ?? '',
        defaultMinStock: r.default_min_stock,
        printerWidth: r.printer_width === '58' ? '58' : '80',
        maxDiscountPct: r.max_discount_pct,
      }
    : DEFAULT_SETTINGS;

/* ---------- Changes-only loading (see ./rowCache and migration 012) ---------- */
const CACHE_V = 1;
/** Start again from scratch once a week, so anything the change tracking could miss is corrected. */
const FULL_EVERY_MS = 7 * 86_400_000;
const cacheKey = (uid: string) => `rows:${uid}`;

/** Big tables: only rows changed since the last load are downloaded. */
const DELTA: Record<string, string> = {
  stock_movements: 'id,product_id,from_location,to_location,qty,type,ref_type,ref_id,user_name,note,created_at',
  inventory_units: 'id,imei,product_id,status',
  supplier_payments: 'id,supplier_id,purchase_id,amount,method,user_name,paid_at',
  transfers: 'id,user_name,note,items,created_at',
  customers: 'id,name,phone,area,id_number,notes,created_at',
  sales: 'id,receipt_no,user_name,customer_id,subtotal,discount,total,due_date,status,voided_by,void_reason,voided_at,created_at',
  sale_items: 'id,sale_id,product_id,name,qty,unit_price,imei,returned_qty',
  payments: 'id,sale_id,method,amount,kind,user_name,reference,idempotency_key,paid_at',
  sale_returns: 'id,sale_id,by_user,reason,condition,value,refund_amount,items,created_at',
  expenses: 'id,category,amount,description,method,spent_on,user_name,idempotency_key',
  cash_closings: 'id,closing_date,user_name,expected_cash,counted_cash,difference,note',
  audit_logs: 'id,user_name,action,subject_id,detail,created_at',
  sms_logs: 'id,to_phone,body,type,status,dedupe_key,created_at',
};
/** Tables a seller may not read: an error there means "nothing for you", not a failed load. */
const OPTIONAL = new Set(['supplier_payments', 'audit_logs', 'sms_logs']);

interface Cache {
  uid: string;
  role: string;
  fullAt: number;
  tables: Record<string, TableCache>;
}
let cache: Cache | null = null;
let restoredFor: string | null = null;

const freshCache = (uid: string): Cache => ({ uid, role: '', fullAt: Date.now(), tables: {} });
const missingSyncColumn = (msg: string) => /sync_ver|rpc_(owner_costs|purchases)_since|PGRST202|42703|42883/.test(msg);

/** Rows with sync_ver above `after`, page by page. */
async function since(table: string, columns: string, after: number): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from(table).select(`${columns},sync_ver`).gt('sync_ver', after).order('sync_ver', { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message} ${error.code ?? ''}`);
    const rows = (data ?? []) as unknown as Row[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/** Brings one big table up to date. Returns true when something new arrived. */
async function syncTable(c: Cache, table: string): Promise<boolean> {
  const t = (c.tables[table] ??= emptyTable());
  const before = t.ver;
  try {
    merge(t, await since(table, DELTA[table], startAfter(t)));
    return t.ver > before;
  } catch (e) {
    const msg = (e as Error).message;
    if (missingSyncColumn(msg)) {
      // Database without migration 012 yet: load the whole table, as before.
      const fresh = emptyTable();
      merge(fresh, await all(table, DELTA[table]), () => 0);
      c.tables[table] = fresh;
      return true;
    }
    if (OPTIONAL.has(table)) {
      c.tables[table] = emptyTable();
      return false;
    }
    throw e;
  }
}

/** Owner's costs: products in full (small), sale lines changed only. A seller gets an error and no costs. */
async function syncCosts(c: Cache): Promise<{ productCost: Map<number, number>; changed: boolean }> {
  const productCost = new Map<number, number>();
  const t = (c.tables._costs ??= emptyTable());
  const before = t.ver;
  let res = await supabase.rpc('rpc_owner_costs_since', { p_after: startAfter(t) });
  let legacy = false;
  if (res.error && missingSyncColumn(`${res.error.message} ${res.error.code}`)) {
    res = await supabase.rpc('rpc_owner_costs');
    legacy = true;
  }
  if (res.error || !res.data) {
    c.tables._costs = emptyTable();
    return { productCost, changed: before > 0 };
  }
  const data = res.data as { products: [number, number][]; saleItems: [number, number, number?][] };
  for (const [id, cost] of data.products) productCost.set(Number(id), Number(cost));
  const target = legacy ? (c.tables._costs = emptyTable()) : t;
  merge(target, data.saleItems.map(([id, cost, ver]) => ({ id, cost, sync_ver: ver ?? 0 })));
  return { productCost, changed: legacy || target.ver > before };
}

/** Purchases come through a function (it strips costs for a seller). */
async function syncPurchases(c: Cache): Promise<boolean> {
  const t = (c.tables._purchases ??= emptyTable());
  const before = t.ver;
  const res = await supabase.rpc('rpc_purchases_since', { p_after: startAfter(t) });
  if (res.error && missingSyncColumn(`${res.error.message} ${res.error.code}`)) {
    const old = await supabase.rpc('rpc_purchases');
    if (old.error) throw new Error(`purchases: ${old.error.message}`);
    const fresh = emptyTable();
    merge(fresh, (old.data ?? []) as Row[], () => 0);
    c.tables._purchases = fresh;
    return true;
  }
  if (res.error) throw new Error(`purchases: ${res.error.message}`);
  merge(t, (res.data ?? []) as Row[], (r) => Number(r.ver ?? 0));
  return t.ver > before;
}

/**
 * Rows deleted on the server (a deleted sale, a deleted product's history) leave a mark in sync_deletes
 * (migration 013). Returns the marks since the last load; the caller removes those rows from the copy.
 */
async function syncDeletes(c: Cache): Promise<{ tbl: string; id: number }[]> {
  const t = (c.tables._deletes ??= emptyTable());
  try {
    const rows = await since('sync_deletes', 'id,tbl,row_id', startAfter(t));
    for (const r of rows) if (Number(r.sync_ver) > t.ver) t.ver = Number(r.sync_ver);
    return rows.map((r) => ({ tbl: String(r.tbl), id: Number(r.row_id) }));
  } catch {
    return []; // database without migration 013: nothing is ever deleted that way
  }
}

async function loadAll(): Promise<void> {
  const { data: sess } = await supabase.auth.getSession();
  if (!sess.session) {
    emptyAll();
    return;
  }
  const uid = sess.session.user.id;

  // First load after opening the app: start from the copy saved on this device, if it is recent.
  if (restoredFor !== uid) {
    restoredFor = uid;
    const snap = await idbGet<Snapshot>(cacheKey(uid));
    if (snap && snap.v === CACHE_V && snap.uid === uid && Date.now() - snap.fullAt < FULL_EVERY_MS) {
      cache = { uid, role: snap.role, fullAt: snap.fullAt, tables: fromSnapshot(snap) };
    }
  }
  if (!cache || cache.uid !== uid || Date.now() - cache.fullAt > FULL_EVERY_MS) cache = freshCache(uid);
  const c = cache;

  const [deleted, productRows, settingsRows, supplierRows, takeRows, profileRows, costs, changedPurchases, ...changedTables] = await Promise.all([
    syncDeletes(c),
    all('products_view', 'id,name,detail,type,code,barcode,sell_price,min_stock,image_url,store_qty,shop_qty,archived'),
    all('settings', '*'),
    all('suppliers', 'id,name,phone,notes'),
    all('stock_takes', 'id,location,status,created_by,approved_by,approved_at,lines,created_at'),
    all('profiles', 'id,phone,full_name,role,is_active,created_at', 'created_at'),
    syncCosts(c),
    syncPurchases(c),
    ...Object.keys(DELTA).map((t) => syncTable(c, t)),
  ]);

  // A different role (an owner made a seller, or the reverse) must not keep what the old role could see.
  const role = String(profileRows.find((p) => p.id === uid)?.role ?? '');
  if (c.role && c.role !== role) {
    cache = freshCache(uid);
    await idbDel(cacheKey(uid));
    return loadAll();
  }
  c.role = role;

  // Rows deleted on the server leave the copy too.
  for (const d of deleted) {
    const key = d.tbl === 'purchases' ? '_purchases' : d.tbl;
    c.tables[key]?.rows.delete(d.id);
    if (d.tbl === 'sale_items') c.tables._costs?.rows.delete(d.id);
  }
  // Deleting a product removes its stock history and IMEIs: drop them from the copy too.
  const liveIds = new Set(productRows.map((p) => Number(p.id)));
  pruneByProduct(c.tables.stock_movements, liveIds);
  pruneByProduct(c.tables.inventory_units, liveIds);
  // A seller only sees expenses from yesterday onwards (database rule); older ones leave the copy.
  if (role !== 'owner') {
    const yesterday = todayDar(new Date(Date.now() - 86_400_000));
    for (const [id, e] of c.tables.expenses.rows) if (String(e.spent_on) < yesterday) c.tables.expenses.rows.delete(id);
  }

  if (deleted.length || costs.changed || changedPurchases || changedTables.some(Boolean)) {
    void idbSet(cacheKey(uid), toSnapshot({ v: CACHE_V, uid, role, fullAt: c.fullAt }, c.tables));
  }

  const rows = (t: string) => sorted(c.tables[t]);
  const movementRows = rows('stock_movements');
  const unitRows = rows('inventory_units');
  const paymentRows = rows('supplier_payments');
  const transferRows = rows('transfers');
  const customerRows = rows('customers');
  const saleRows = rows('sales');
  const itemRows = rows('sale_items');
  const payRows = rows('payments');
  const returnRows = rows('sale_returns');
  const expenseRows = rows('expenses');
  const closingRows = rows('cash_closings');
  const auditRows = rows('audit_logs');
  const smsRows = rows('sms_logs');
  const purchaseRows = rows('_purchases');
  const productCost = costs.productCost;
  const itemCost = new Map<number, number>([...c.tables._costs.rows.values()].map((r) => [Number(r.id), Number(r.cost)]));

  /* ---- customers ---- */
  const customers: Customer[] = customerRows.map((c) => ({
    id: Number(c.id),
    name: c.name,
    phone: c.phone ?? '',
    area: c.area ?? undefined,
    notes: c.notes ?? undefined,
    idNumber: c.id_number ?? undefined,
    createdAt: c.created_at,
  }));

  /* ---- sales (lines, payments, returns) ---- */
  const itemsBySale = new Map<number, Row[]>();
  for (const it of itemRows) (itemsBySale.get(Number(it.sale_id)) ?? itemsBySale.set(Number(it.sale_id), []).get(Number(it.sale_id))!).push(it);
  const paysBySale = new Map<number, Row[]>();
  for (const p of payRows) {
    if (p.sale_id == null) continue;
    (paysBySale.get(Number(p.sale_id)) ?? paysBySale.set(Number(p.sale_id), []).get(Number(p.sale_id))!).push(p);
  }
  const returnsBySale = new Map<number, Row[]>();
  for (const r of returnRows) (returnsBySale.get(Number(r.sale_id)) ?? returnsBySale.set(Number(r.sale_id), []).get(Number(r.sale_id))!).push(r);

  // A sale line whose product was deleted keeps its name, price and cost but has no product (null).
  // Each such name gets its own stable negative id, so reports keep different deleted products apart
  // and nothing mistakes it for a live product.
  const deletedIds = new Map<string, number>();
  const productIdOf = (l: Row): number => {
    if (l.product_id != null) return Number(l.product_id);
    const key = String(l.name);
    if (!deletedIds.has(key)) deletedIds.set(key, -(deletedIds.size + 1));
    return deletedIds.get(key)!;
  };

  const sales: SaleRecord[] = saleRows.map((s) => {
    const id = Number(s.id);
    const record: SaleRecord = {
      id,
      receiptNo: s.receipt_no,
      createdAt: s.created_at,
      userName: s.user_name,
      customerId: s.customer_id == null ? null : Number(s.customer_id),
      lines: (itemsBySale.get(id) ?? []).map((l) => ({
        productId: productIdOf(l),
        name: l.name,
        qty: Number(l.qty),
        unitPrice: Number(l.unit_price),
        unitCost: itemCost.get(Number(l.id)) ?? 0,
        imei: l.imei ?? undefined,
      })),
      subtotal: Number(s.subtotal),
      discount: Number(s.discount),
      total: Number(s.total),
      payments: (paysBySale.get(id) ?? []).map((p) => ({
        id: Number(p.id),
        method: p.method as PaymentMethod,
        amount: Number(p.amount),
        paidAt: p.paid_at,
        kind: p.kind,
        userName: p.user_name ?? undefined,
        reference: p.reference ?? undefined,
        key: p.idempotency_key ?? undefined,
      })),
      dueDate: s.due_date ?? null,
      status: s.status,
    };
    const rets = returnsBySale.get(id);
    if (rets?.length) {
      record.returns = rets.map((r) => ({
        id: Number(r.id),
        at: r.created_at,
        by: r.by_user,
        reason: r.reason,
        condition: r.condition,
        items: (r.items ?? []) as { lineIndex: number; qty: number }[],
        value: Number(r.value),
        refund: Number(r.refund_amount),
      }));
    }
    if (s.status === 'VOID') record.voided = { by: s.voided_by ?? '', reason: s.void_reason ?? '', at: s.voided_at ?? s.created_at };
    return record;
  });

  /* ---- products (sold-this-week comes from the sales just built) ---- */
  const weekAgo = todayDar(new Date(Date.now() - 6 * 86_400_000));
  const soldWeek = new Map<number, number>();
  for (const s of sales) {
    if (s.status === 'VOID' || todayDar(new Date(s.createdAt)) < weekAgo) continue;
    for (const l of s.lines) soldWeek.set(l.productId, (soldWeek.get(l.productId) ?? 0) + l.qty);
  }
  const products = productRows.map((p) => ({
    id: Number(p.id),
    name: p.name,
    detail: p.detail ?? '',
    type: p.type as ProductType,
    code: p.code,
    barcode: p.barcode ?? undefined,
    costPrice: productCost.get(Number(p.id)) ?? 0,
    sellPrice: Number(p.sell_price),
    minStock: Number(p.min_stock),
    storeQty: Number(p.store_qty),
    shopQty: Number(p.shop_qty),
    soldThisWeek: soldWeek.get(Number(p.id)) ?? 0,
    imageUrl: p.image_url ?? undefined,
    archived: !!p.archived,
  }));

  const movements: Movement[] = movementRows.map((m) => ({
    id: Number(m.id),
    at: m.created_at,
    productId: Number(m.product_id),
    from: m.from_location,
    to: m.to_location,
    qty: Number(m.qty),
    type: m.type,
    refType: m.ref_type ?? undefined,
    refId: m.ref_id == null ? undefined : Number(m.ref_id),
    userName: m.user_name ?? undefined,
    note: m.note ?? undefined,
  }));

  hydrateCatalog(products, movements, toSettings(settingsRows[0]));

  hydrateInventory({
    units: unitRows.map((u) => ({ imei: u.imei, productId: Number(u.product_id), status: u.status })),
    suppliers: supplierRows.map((s) => ({ id: Number(s.id), name: s.name, phone: s.phone ?? '', notes: s.notes ?? undefined })),
    purchases: purchaseRows.map((p) => ({
      id: Number(p.id),
      supplierId: p.supplierId == null ? null : Number(p.supplierId),
      location: p.location,
      invoiceNo: p.invoiceNo,
      date: p.date,
      total: Number(p.total),
      userName: p.userName,
      lines: ((p.lines ?? []) as Row[]).map((l) => ({ productId: Number(l.productId), name: l.name, qty: Number(l.qty), unitCost: Number(l.unitCost ?? 0) })),
    })),
    payments: paymentRows.map((p) => ({
      id: Number(p.id),
      supplierId: Number(p.supplier_id),
      purchaseId: p.purchase_id == null ? null : Number(p.purchase_id),
      amount: Number(p.amount),
      method: p.method as PaymentMethod,
      paidAt: p.paid_at,
      userName: p.user_name,
    })),
    transfers: transferRows.map((t) => ({
      id: Number(t.id),
      at: t.created_at,
      userName: t.user_name,
      note: t.note ?? '',
      items: ((t.items ?? []) as Row[]).map((i) => ({ productId: Number(i.productId), name: i.name, qty: Number(i.qty), imeis: (i.imeis ?? []) as string[] })),
    })),
  });

  hydrateSales(customers, sales);

  hydrateLedger(
    expenseRows.map((e) => ({
      id: Number(e.id),
      category: e.category,
      amount: Number(e.amount),
      description: e.description ?? '',
      method: e.method as PaymentMethod,
      spentOn: e.spent_on,
      userName: e.user_name,
      key: e.idempotency_key ?? undefined,
    })),
    closingRows.map((c) => ({
      id: Number(c.id),
      userName: c.user_name,
      date: c.closing_date,
      expected: Number(c.expected_cash),
      counted: Number(c.counted_cash),
      difference: Number(c.difference),
      note: c.note ?? '',
    })),
  );

  hydrateStockTakes(
    takeRows.map((t) => ({
      id: Number(t.id),
      location: t.location,
      status: t.status,
      createdBy: t.created_by,
      createdAt: t.created_at,
      approvedBy: t.approved_by ?? undefined,
      approvedAt: t.approved_at ?? undefined,
      lines: (t.lines ?? []) as any[],
    })),
  );

  hydrateUsers(
    profileRows.map((u) => ({
      uuid: u.id as string,
      id: userNumId(u.id),
      name: u.full_name,
      phone: u.phone,
      role: u.role,
      isActive: u.is_active,
      createdAt: u.created_at,
    })),
  );

  hydrateAudit(
    auditRows.map((a) => ({
      id: Number(a.id),
      at: a.created_at,
      userName: a.user_name,
      action: a.action as AuditAction,
      subjectId: a.subject_id != null && /^\d+$/.test(a.subject_id) ? Number(a.subject_id) : null,
      detail: a.detail,
    })),
  );

  hydrateSms(
    smsRows.map((l) => ({
      id: Number(l.id),
      to: l.to_phone,
      body: l.body,
      type: l.type,
      status: l.status,
      dedupeKey: l.dedupe_key ?? undefined,
      sentAt: l.created_at,
    })),
  );
}

setLoader(loadAll);
