-- ==========================================================
-- THE BEST POS - 012: upakiaji wa mabadiliko tu (incremental sync)
--  * Kila jedwali kubwa linapata `sync_ver`: namba kutoka sequence moja inayowekwa kila safu
--    inapoingizwa au kubadilishwa. App inahifadhi namba kubwa iliyoiona, na inauliza tu safu
--    zenye namba kubwa kuliko hiyo, badala ya kuvuta jedwali zima kila mara.
--  * rpc_owner_costs_since / rpc_purchases_since: kama rpc_owner_costs / rpc_purchases lakini
--    zinarudisha mabadiliko tu. Za zamani zinabaki kwa ajili ya app ambazo bado hazijasasishwa.
-- Haibadilishi data yoyote iliyopo; inaongeza safu moja tu kwenye kila jedwali.
-- ==========================================================

begin;

create sequence if not exists public.sync_seq;
grant usage, select on sequence public.sync_seq to authenticated, service_role;

create or replace function public._trg_sync_ver() returns trigger
language plpgsql set search_path = public as $$
begin
  new.sync_ver := nextval('public.sync_seq');
  return new;
end $$;

do $$
declare
  t text;
  tables text[] := array[
    'stock_movements', 'inventory_units', 'supplier_payments', 'transfers', 'customers', 'sales',
    'sale_items', 'payments', 'sale_returns', 'expenses', 'cash_closings', 'audit_logs', 'sms_logs', 'purchases'
  ];
begin
  foreach t in array tables loop
    execute format('alter table public.%I add column if not exists sync_ver bigint', t);
    -- Existing rows get numbers in id order, before the trigger exists (so nothing else fires twice).
    execute format(
      'update public.%I x set sync_ver = v.n from (select id, nextval(''public.sync_seq'') n from public.%I where sync_ver is null order by id) v where x.id = v.id',
      t, t);
    execute format('alter table public.%I alter column sync_ver set not null', t);
    execute format('create index if not exists %I on public.%I (sync_ver)', t || '_sync_ver_idx', t);
    execute format('drop trigger if exists %I on public.%I', t || '_sync_ver', t);
    execute format('create trigger %I before insert or update on public.%I for each row execute function public._trg_sync_ver()', t || '_sync_ver', t);
    -- Tables read through column grants (sale_items, stock_movements) need the new column granted too.
    if not has_table_privilege('authenticated', format('public.%I', t), 'select') then
      execute format('grant select (sync_ver) on public.%I to authenticated', t);
    end if;
  end loop;
end $$;

-- Owner's costs: every product's buying price (a small table), and only the sale lines changed since p_after.
create or replace function public.rpc_owner_costs_since(p_after bigint default 0) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._require_owner();
  return jsonb_build_object(
    'products',  (select coalesce(jsonb_agg(jsonb_build_array(id, cost_price)), '[]'::jsonb) from public.products),
    'saleItems', (select coalesce(jsonb_agg(jsonb_build_array(id, unit_cost, sync_ver)), '[]'::jsonb)
                    from public.sale_items where sync_ver > coalesce(p_after, 0)));
end $$;

-- Purchases changed since p_after. A seller gets them without any cost, exactly as rpc_purchases does.
create or replace function public.rpc_purchases_since(p_after bigint default 0) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_owner boolean;
begin
  perform public._require_staff();
  v_owner := public.is_owner();
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', p.id, 'supplierId', p.supplier_id, 'location', p.location, 'invoiceNo', p.invoice_no,
      'date', p.purchase_date, 'total', case when v_owner then p.total else 0 end, 'userName', p.user_name,
      'ver', p.sync_ver,
      'lines', case when v_owner then p.lines
                    else (select coalesce(jsonb_agg(l - 'unitCost'), '[]'::jsonb) from jsonb_array_elements(p.lines) l) end
    ) order by p.sync_ver), '[]'::jsonb) from public.purchases p where p.sync_ver > coalesce(p_after, 0));
end $$;

revoke execute on function public.rpc_owner_costs_since(bigint) from public, anon;
revoke execute on function public.rpc_purchases_since(bigint) from public, anon;
grant execute on function public.rpc_owner_costs_since(bigint) to authenticated, service_role;
grant execute on function public.rpc_purchases_since(bigint) to authenticated, service_role;
revoke execute on function public._trg_sync_ver() from public, anon;

commit;
