-- ==========================================================
-- THE BEST POS - 014: kurekebisha idadi ya stock kutoka "Edit"
--  * rpc_adjust_stock: mmiliki anaweka idadi mpya ya bidhaa mahali pamoja (Dukani au Store).
--    Tofauti inaandikwa kama harakati ya ADJUSTMENT (kuongeza au kupunguza) yenye sababu,
--    na kumbukumbu inaingia kwenye audit. Eneo lingine haliguswi.
--  * Simu hazirekebishwi hapa: kila simu ina IMEI yake, kwa hiyo zinaongezwa kwa "Ingiza stock"
--    na kupunguzwa kwa "Kuhesabu stock", ili IMEI zibaki sahihi.
-- ==========================================================

begin;

create or replace function public.rpc_adjust_stock(payload jsonb) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_prod record; v_loc public.stock_location; v_new int; v_cur int; v_delta int; v_reason text; v_name text;
begin
  perform public._require_owner();
  v_name := public._actor_name();
  v_loc := (payload->>'location')::public.stock_location;
  v_new := (payload->>'newQty')::int;
  v_reason := trim(coalesce(payload->>'reason', ''));
  select * into v_prod from public.products where id = (payload->>'productId')::bigint for update;
  if not found then raise exception 'Bidhaa haipo'; end if;
  if v_prod.type = 'phone' then
    raise exception 'Simu zina IMEI: ongeza kwa "Ingiza stock" na punguza kwa "Kuhesabu stock"';
  end if;
  if v_new is null or v_new < 0 then raise exception 'Idadi mpya si sahihi'; end if;
  if length(v_reason) < 3 then raise exception 'Andika sababu ya kubadilisha idadi'; end if;

  v_cur := public._loc_qty(v_prod.id, v_loc);
  v_delta := v_new - v_cur;
  if v_delta = 0 then return true; end if;

  insert into public.stock_movements (product_id, from_location, to_location, qty, type, ref_type, user_name, note)
  values (v_prod.id,
          case when v_delta < 0 then v_loc end,
          case when v_delta > 0 then v_loc end,
          abs(v_delta), 'ADJUSTMENT', 'adjust', v_name, 'Marekebisho: ' || v_reason);

  insert into public.audit_logs (user_name, action, subject_id, detail)
  values (v_name, 'STOCK_ADJUST', v_prod.id::text,
          v_prod.name || ' ' || case when v_loc = 'SHOP' then 'dukani' else 'store' end || ': ' || v_cur || ' → ' || v_new || ' (' || v_reason || ')');
  return true;
end $$;

revoke execute on function public.rpc_adjust_stock(jsonb) from public, anon;
grant execute on function public.rpc_adjust_stock(jsonb) to authenticated, service_role;

commit;
