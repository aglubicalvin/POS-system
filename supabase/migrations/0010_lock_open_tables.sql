-- 0010_lock_open_tables.sql
-- Close the 14 tables that had no access rules, take every table away from the public
-- key, and check the two writes that signed-in users can still abuse.
--
-- Why: Supabase used to give its API roles every right on every new table, so
-- only a table's row level security held them back. 14 of the 30 tables never
-- got any. On such a project anyone with the public key (it ships inside the
-- phone app) can read and change them, including the staff PIN hashes in
-- `users`.
--
-- What it does:
--   1. turns on row level security for the 14. No policy means no access;
--   2. takes every right on every table and view from `anon` (the public key)
--      and `authenticated` (anyone signed in), then gives `authenticated` back
--      only what is used: reading the app's tables, and writing four of them.
--      The policies from 0001-0009 still decide which rows. Before this, an
--      admin's session could change instalments and balances directly, around
--      the functions that check the change and keep the balances in step;
--   3. lets an admin read the stock history, the only one of the 14 the phone
--      app shows;
--   4. makes tables added later start closed. Supabase does this itself since
--      30 October 2026, so old and new projects now behave the same, and each
--      later migration must grant what its own tables need;
--   5. lets a fault block only a payment of its own sale, for as long as any fault on
--      that payment is a posted defect. Before this, a supervisor could block any
--      payment, or clear another fault's block with a second one;
--   6. writes a changed staff number in the activity log, with the old and the new
--      one, and never lets a customer's ID change. Payroll money is matched by that
--      number, and the debt belongs to that ID.
--
-- Not affected: the role that owns the tables (it runs this file, and the
-- Kotlin server connects as it) and SECURITY DEFINER functions. Policies don't
-- apply to a table's owner.
--
-- The only data it changes is `payments.blocked`, where 0009 left it wrong. Safe to run
-- again as long as it is the last one applied: later migrations change some of this.
-- Apply order: after 0009. Rollback: 0010_lock_open_tables.rollback.sql.

-- ------------------------------------------------------------------
-- 1. Access rules on
-- ------------------------------------------------------------------
alter table public.users                enable row level security;
alter table public.devices              enable row level security;
alter table public.device_tokens        enable row level security;
alter table public.device_sync_state    enable row level security;
alter table public.shifts               enable row level security;
alter table public.stock_movements      enable row level security;
alter table public.suppliers            enable row level security;
alter table public.goods_received       enable row level security;
alter table public.goods_received_items enable row level security;
alter table public.receipt_counters     enable row level security;
alter table public.outbox               enable row level security;
alter table public.processed_events     enable row level security;
alter table public.pending_events       enable row level security;
alter table public.rejected_events      enable row level security;

-- ------------------------------------------------------------------
-- 2. Rights: start from nothing, give back what is used
-- ------------------------------------------------------------------
revoke all on all tables in schema public from anon, authenticated;

-- Reading.
grant select on
  public.profiles,
  public.sales,
  public.sale_items,
  public.payments,
  public.products,
  public.stock_on_hand,
  public.approvals,
  public.audit_log,
  public.product_categories,
  public.product_price_audit,
  public.customers,
  public.payroll_deductions,
  public.hire_purchase_contracts,
  public.hire_purchase_payments,
  public.approval_queues,
  public.faults,
  public.dashboard_sales_daily,
  public.low_stock_overview,
  public.admin_product_catalog,
  public.admin_inventory_overview,
  public.customer_purchase_summary,
  public.hire_purchase_overview
to authenticated;

-- Writing: the phone app's customer and deduction forms, and a supervisor
-- handling a fault (which queues an approval). Prices, payments, contracts and
-- instalments change only through functions, and those need no right here.
-- So an admin can still add a deduction, or change any part of one, without a
-- payment behind it, as today. The payroll migration replaces that form and takes
-- the right away.
grant insert, update on public.customers, public.payroll_deductions, public.faults to authenticated;
grant insert on public.approval_queues to authenticated;

-- service_role is Supabase's server-side key. It skips the policies, is on no
-- till or phone, and scripts/e2e-supabase.ts uses it on a test project. A new
-- project gives it nothing, so say it here.
grant select, insert, update, delete on all tables in schema public to service_role;

-- ------------------------------------------------------------------
-- 3. Stock history: admins read it, nobody signed in changes it
-- ------------------------------------------------------------------
drop policy if exists stock_movements_admin_read on public.stock_movements;
create policy stock_movements_admin_read on public.stock_movements
  for select to authenticated using (public.is_admin());

grant select on public.stock_movements to authenticated;

-- ------------------------------------------------------------------
-- 4. Tables added later start closed
-- ------------------------------------------------------------------
alter default privileges in schema public
  revoke all on tables from anon, authenticated, service_role;

-- ------------------------------------------------------------------
-- 5. A fault blocks only a payment of its own sale
-- ------------------------------------------------------------------
-- Replaces 0009's function; its trigger stays, and still runs before the fault is saved.
-- It no longer touches the payment: the trigger below does, once the fault is saved.
create or replace function public.faults_sync_payment_block()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.payment_id is not null and not exists (
    select 1 from public.payments p where p.payment_id = new.payment_id and p.sale_id = new.sale_id
  ) then
    raise exception 'payment % is not a payment of sale %', new.payment_id, new.sale_id;
  end if;
  new.payment_blocked := new.status = 'posted' and new.is_defect;
  return new;
end;
$$;

-- Works out `blocked` from every fault on the payment, for the payment a fault was on and
-- the one it is on now. Nothing else changes that flag.
create or replace function public.faults_refresh_payment_block()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment_id text;
begin
  for v_payment_id in
    select distinct x.payment_id
      from unnest(array[case when tg_op <> 'INSERT' then old.payment_id end,
                        case when tg_op <> 'DELETE' then new.payment_id end]) as x (payment_id)
     where x.payment_id is not null
     order by 1 -- everyone who moves a fault locks its two payments in the same order
  loop
    -- Someone may be changing another fault on it: wait for them, then count.
    perform 1 from public.payments p where p.payment_id = v_payment_id for no key update;
    update public.payments p
       set blocked = not p.blocked, updated_at = now()
     where p.payment_id = v_payment_id
       and p.blocked is distinct from exists (
         select 1 from public.faults f
          where f.payment_id = p.payment_id and f.sale_id = p.sale_id and f.status = 'posted' and f.is_defect);
  end loop;
  return null;
end;
$$;

drop trigger if exists faults_payment_block_refresh on public.faults;
create trigger faults_payment_block_refresh
  after insert or update or delete on public.faults
  for each row execute function public.faults_refresh_payment_block();

-- Put right what 0009 left. A stored fault that names another sale's payment doesn't count.
update public.payments p
   set blocked = not p.blocked, updated_at = now()
 where p.blocked is distinct from exists (
   select 1 from public.faults f
    where f.payment_id = p.payment_id and f.sale_id = p.sale_id and f.status = 'posted' and f.is_defect);

-- ------------------------------------------------------------------
-- 6. A changed staff number goes in the activity log
-- ------------------------------------------------------------------
-- A customer keeps their ID. Otherwise a debt could move to another staff number by
-- swapping two IDs: both numbers stay on their rows, so nothing would be logged.
create or replace function public.customers_keep_id() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'the ID of a customer never changes';
end;
$$;

drop trigger if exists customers_keep_id on public.customers;
create trigger customers_keep_id
  before update on public.customers
  for each row when (old.customer_id is distinct from new.customer_id)
  execute function public.customers_keep_id();

-- The activity log is one hash chain per device, and the office has its own.
-- Each row's hash covers the row and the hash before it, so a changed or missing row
-- shows. The idea is the till's (src/domain/audit.ts), but the hashed text differs:
-- office rows are checked with office_audit_hash, not with the till's verifyChain.
create or replace function public.office_audit_hash(
  p_seq bigint, p_at timestamptz, p_actor text, p_action text,
  p_entity_type text, p_entity_id text, p_details jsonb, p_prev_hash text
) returns text
language sql stable set search_path = '' as $$
  select encode(sha256(convert_to(jsonb_build_array(
    'office', p_seq, to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_actor,
    p_action, p_entity_type, p_entity_id, p_details, p_prev_hash
  )::text, 'UTF8')), 'hex');
$$;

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

create or replace function public.customers_log_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.office_audit('customer.changed', 'customer', new.customer_id::text, jsonb_build_object(
    'fields', jsonb_build_array('staff_number'),
    'staff_number', jsonb_build_object('from', old.staff_number, 'to', new.staff_number)));
  return null;
end;
$$;

drop trigger if exists customers_log_change on public.customers;
create trigger customers_log_change
  after update on public.customers
  for each row when (old.staff_number is distinct from new.staff_number)
  execute function public.customers_log_change();

-- PostgreSQL lets everyone run a new function, so take that away. A signed-in user who
-- could run office_audit could make up a line in the log.
revoke execute on function
  public.faults_refresh_payment_block(),
  public.customers_keep_id(),
  public.office_audit_hash(bigint, timestamptz, text, text, text, text, jsonb, text),
  public.office_audit(text, text, text, jsonb, text),
  public.customers_log_change()
from public, anon, authenticated, service_role;
