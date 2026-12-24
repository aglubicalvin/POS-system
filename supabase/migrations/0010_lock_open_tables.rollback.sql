-- 0010_lock_open_tables.rollback.sql
-- Reverts migration 0010_lock_open_tables.sql: the 14 tables lose their access
-- rules, and signed-in users can again write to every other table the phone app
-- uses, as on older projects. On a project made after 30 October 2026 that is more
-- than they had before 0010.
--
-- If one screen broke, add a policy or a right for that one table in a new
-- migration instead.
--
-- Three parts of 0010 stay, on purpose:
--   - signed-in users get nothing back on the 13 tables the phone app never
--     reads. `users` holds the staff PIN hashes, and without its access rules
--     everyone who can sign in could read them. The fourteenth is the stock
--     history, which stays readable;
--   - the public key (`anon`) gets nothing back. Nothing in this repo reads a
--     table with it, and giving it back would publish the PIN hashes;
--   - tables added later still start closed, as Supabase does by itself since
--     30 October 2026.
--
-- The fault trigger works as in 0009 again, with its two gaps, a changed staff number is no
-- longer logged, and an admin can change a customer's ID. The lines already in the activity log stay, and so do the payment
-- flags that 0010 put right.

drop trigger if exists customers_keep_id on public.customers;
drop function if exists public.customers_keep_id();
drop trigger if exists customers_log_change on public.customers;
drop function if exists public.customers_log_change();
drop function if exists public.office_audit(text, text, text, jsonb, text);
drop function if exists public.office_audit_hash(bigint, timestamptz, text, text, text, text, jsonb, text);

drop trigger if exists faults_payment_block_refresh on public.faults;
drop function if exists public.faults_refresh_payment_block();
create or replace function public.faults_sync_payment_block()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_should_block boolean;
begin
  v_should_block := new.status = 'posted' and new.is_defect;
  if new.status = 'denied' then
    v_should_block := false;
  end if;
  new.payment_blocked := v_should_block;

  if new.payment_id is not null and (
    tg_op = 'INSERT' or v_should_block <> old.payment_blocked or new.is_defect <> old.is_defect
  ) then
    update public.payments
       set blocked = v_should_block,
           updated_at = now()
     where payment_id = new.payment_id;
  end if;
  return new;
end;
$$;

drop policy if exists stock_movements_admin_read on public.stock_movements;

grant select, insert, update, delete on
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
  public.faults
to authenticated;

alter table public.users                disable row level security;
alter table public.devices              disable row level security;
alter table public.device_tokens        disable row level security;
alter table public.device_sync_state    disable row level security;
alter table public.shifts               disable row level security;
alter table public.stock_movements      disable row level security;
alter table public.suppliers            disable row level security;
alter table public.goods_received       disable row level security;
alter table public.goods_received_items disable row level security;
alter table public.receipt_counters     disable row level security;
alter table public.outbox               disable row level security;
alter table public.processed_events     disable row level security;
alter table public.pending_events       disable row level security;
alter table public.rejected_events      disable row level security;
