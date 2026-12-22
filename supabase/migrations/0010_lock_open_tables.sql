-- 0010_lock_open_tables.sql
-- Close the 14 tables that had no access rules, and take every table away from
-- the public key.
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
--      later migration must grant what its own tables need.
--
-- Not affected: the role that owns the tables (it runs this file, and the
-- Kotlin server connects as it) and SECURITY DEFINER functions. Policies don't
-- apply to a table's owner.
--
-- No data is read or changed. Safe to run twice.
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
-- So an admin can still add a deduction, or change its status, without a payment
-- behind it, as today. The payroll migration replaces that form and takes the
-- right away.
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
