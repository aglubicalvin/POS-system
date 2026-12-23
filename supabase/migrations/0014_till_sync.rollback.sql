-- 0014_till_sync.rollback.sql
-- Takes away the two functions the tills use, the shops' secrets, and what 0014 changed
-- in the activity log and the dashboard. Everything the tills have sent stays.
--
-- The tills go on selling and keep what they could not send. After 0014 is applied again,
-- every shop needs a new secret, and records that were sent before are recognised.
--
-- All of it is one statement, so whatever runs this file undoes everything or nothing.

do $rollback$
begin
drop function public.till_push(text, jsonb);
drop function public.till_pull(text, timestamptz, text);
drop function public.till_apply(jsonb);
drop function public.till_customer(text, jsonb);
drop function public.till_product(text, jsonb, timestamptz);
drop function public.till_staff(jsonb);
drop function public.till_shift(text, text, jsonb);
drop function public.till_stock_change(text, jsonb);
drop function public.till_goods_received(text, jsonb);
drop function public.till_payment(jsonb);
drop function public.till_sale_undone(text, text, text, jsonb);
drop function public.till_sale(text, jsonb);
drop function public.till_receipt_number(text, text, text);
drop function public.till_stock(text, text, text, bigint, text, text, text, text, text, timestamptz);
drop function public.till_check_key(text);
drop function public.admin_shop_keys();
drop function public.admin_cancel_shop_key(uuid);
drop function public.admin_create_shop_key(uuid, text);
drop function public.shop_key_hash(text);
drop table public.shop_keys;

-- As 0011 made it.
create or replace function public.office_audit(
  p_action text, p_entity_type text, p_entity_id text, p_details jsonb, p_actor text default auth.uid()::text
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_at    timestamptz := clock_timestamp();
  v_seq   bigint;
  v_prev  text;
begin
  perform pg_advisory_xact_lock(hashtextextended('office_audit', 0));
  select a.seq, a.hash into v_seq, v_prev
    from public.audit_log a where a.device_id = 'office' order by a.seq desc limit 1;
  v_seq  := coalesce(v_seq, 0) + 1;
  v_prev := coalesce(v_prev, repeat('0', 64));
  insert into public.audit_log (
    audit_id, device_id, seq, occurred_at, actor_id, action, entity_type, entity_id, details, prev_hash, hash
  ) values (
    gen_random_uuid()::text, 'office', v_seq, v_at, p_actor, p_action, p_entity_type, p_entity_id, p_details, v_prev,
    public.office_audit_hash(v_seq, v_at, p_actor, p_action, p_entity_type, p_entity_id, p_details, v_prev)
  );
end;
$$;

-- As 0003 made it: voided sales count again, and a refund keeps its profit.
create or replace view public.dashboard_sales_daily
with (security_invoker = true) as
with sales_daily as (
  select
    (s.created_at at time zone 'UTC')::date                         as day,
    count(*) filter (where s.kind = 'sale')                         as sales_count,
    coalesce(sum(s.total)          filter (where s.kind = 'sale'), 0) as revenue,
    coalesce(sum(s.discount_total) filter (where s.kind = 'sale'), 0) as discounts,
    coalesce(sum(s.tax_total)      filter (where s.kind = 'sale'), 0) as tax,
    coalesce(sum(s.total)          filter (where s.kind = 'refund'), 0) as refunds_total
  from public.sales s
  group by 1
),
profit_daily as (
  select
    (s.created_at at time zone 'UTC')::date                         as day,
    coalesce(sum(si.line_total - si.tax - si.quantity * p.cost_price), 0) as gross_profit
  from public.sales s
  join public.sale_items si on si.sale_id = s.sale_id
  join public.products p    on p.product_id = si.product_id
  where s.kind = 'sale'
  group by 1
)
select
  d.day,
  d.sales_count,
  d.revenue,
  d.discounts,
  d.tax,
  d.refunds_total,
  coalesce(g.gross_profit, 0) as gross_profit
from sales_daily d
left join profit_daily g on g.day = d.day;
end;
$rollback$;
