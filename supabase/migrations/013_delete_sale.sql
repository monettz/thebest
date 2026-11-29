-- ==========================================================
-- THE BEST POS - 013: kufuta mauzo kabisa + kikomo cha punguzo 75%
--  * rpc_delete_sale: mmiliki anafuta mauzo kabisa. Stock iliyobaki kwenye mauzo inarudi Dukani
--    (na IMEI zake), kisha mauzo, bidhaa zake, malipo na marejesho yanaondolewa: hayaonekani tena
--    kwenye ripoti wala madeni. Kumbukumbu moja inabaki kwenye audit (nani, lini, risiti, jumla, sababu),
--    na harakati za stock zinabaki kuonyesha kilichotoka na kurudi.
--  * sync_deletes: kila safu inayofutwa kwenye majedwali yanayosawazishwa inaacha alama (id yake),
--    ili app (inayopakia mabadiliko tu, migration 012) iiondoe kwenye nakala ya kila kifaa.
--  * Punguzo: muuzaji anaweza kutoa hadi 75% bila PIN ya mmiliki.
-- ==========================================================

begin;

-- 1. Alama za safu zilizofutwa.
create table if not exists public.sync_deletes (
  id bigserial primary key,
  tbl text not null,
  row_id bigint not null,
  sync_ver bigint not null default nextval('public.sync_seq'),
  deleted_at timestamptz not null default now()
);
create index if not exists sync_deletes_sync_ver_idx on public.sync_deletes (sync_ver);
alter table public.sync_deletes enable row level security;
drop policy if exists "Staff read deletions" on public.sync_deletes;
create policy "Staff read deletions" on public.sync_deletes for select to authenticated using (true);
revoke all on public.sync_deletes from anon, public;
grant select on public.sync_deletes to authenticated;

create or replace function public._trg_sync_delete() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.sync_deletes (tbl, row_id) values (tg_table_name, old.id);
  return old;
end $$;
revoke execute on function public._trg_sync_delete() from public, anon;

do $$
declare
  t text;
  tables text[] := array[
    'stock_movements', 'inventory_units', 'supplier_payments', 'transfers', 'customers', 'sales',
    'sale_items', 'payments', 'sale_returns', 'expenses', 'cash_closings', 'audit_logs', 'sms_logs', 'purchases'
  ];
begin
  foreach t in array tables loop
    execute format('drop trigger if exists %I on public.%I', t || '_sync_delete', t);
    execute format('create trigger %I after delete on public.%I for each row execute function public._trg_sync_delete()', t || '_sync_delete', t);
  end loop;
end $$;

-- 2. Kufuta mauzo kabisa (mmiliki tu).
create or replace function public.rpc_delete_sale(payload jsonb) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_sale record; v_si record; v_name text; v_left int; v_reason text; v_items text := '';
begin
  perform public._require_owner();
  v_name := public._actor_name();
  v_reason := trim(coalesce(payload->>'reason', ''));
  if length(v_reason) < 3 then raise exception 'Andika sababu ya kufuta mauzo'; end if;
  select * into v_sale from public.sales where id = (payload->>'saleId')::bigint for update;
  if not found then raise exception 'Mauzo hayajapatikana'; end if;

  for v_si in select * from public.sale_items where sale_id = v_sale.id order by id loop
    v_items := v_items || case when v_items = '' then '' else ', ' end || v_si.name || ' x' || v_si.qty;
    -- A voided sale already put its stock back; otherwise return what was not returned before.
    v_left := case when v_sale.status = 'VOID' then 0 else v_si.qty - coalesce(v_si.returned_qty, 0) end;
    if v_left > 0 and v_si.product_id is not null then
      if v_si.imei is not null then
        update public.inventory_units set status = 'IN_SHOP', updated_at = now() where imei = v_si.imei;
      end if;
      insert into public.stock_movements (product_id, from_location, to_location, qty, type, ref_type, ref_id, user_name, note)
      values (v_si.product_id, null, 'SHOP', v_left, 'RETURN', 'sale', v_sale.id, v_name, 'Mauzo yamefutwa kabisa: ' || v_sale.receipt_no);
    end if;
  end loop;

  delete from public.payments where sale_id = v_sale.id;
  delete from public.sale_returns where sale_id = v_sale.id;
  delete from public.sale_items where sale_id = v_sale.id;
  delete from public.sales where id = v_sale.id;

  insert into public.audit_logs (user_name, action, subject_id, detail)
  values (v_name, 'SALE_DELETE', v_sale.id::text,
          v_sale.receipt_no || ' (TSh ' || v_sale.total || ': ' || v_items || '): ' || v_reason);
  return true;
end $$;

revoke execute on function public.rpc_delete_sale(jsonb) from public, anon;
grant execute on function public.rpc_delete_sale(jsonb) to authenticated, service_role;

-- 3. Punguzo hadi 75% bila PIN ya mmiliki.
update public.settings set max_discount_pct = 75, updated_at = now() where id = 1;

commit;
