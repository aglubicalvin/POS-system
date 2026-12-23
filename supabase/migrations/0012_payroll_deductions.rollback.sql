-- 0012_payroll_deductions.rollback.sql
-- Reverts migration 0012_payroll_deductions.sql: the monthly rows, the reports and the
-- managers' read access go.
--
-- It refuses, and changes nothing, once a payroll report has been imported: the old
-- tables have nowhere to keep it. Restore a backup or fix forward then.
--
-- All of it is one statement. So whatever runs this file undoes everything or nothing, and
-- nobody can import a report between the check at the top and the end.
--
-- The activity log keeps its rows. The monthly rows are not lost: they come from the
-- instalments, which stay as they are.

do $rollback$
begin
  -- An import that is going on finishes first, so nothing is missed.
  lock table public.payroll_reports in access exclusive mode;
  if exists (select 1 from public.payroll_reports) then
    raise exception 'payroll reports imported with the 0012 rules would be lost: nothing was undone';
  end if;

drop view public.payroll_month_overview;
create or replace view public.customer_purchase_summary
with (security_invoker = true) as
with sales_by_customer as (
  select customer_id,
    count(*) filter (where kind = 'sale') as total_purchases,
    coalesce(sum(total) filter (where kind = 'sale'), 0) as total_spent,
    max(created_at) as last_purchase_date
  from public.sales where customer_id is not null group by customer_id
), deductions_by_customer as (
  select customer_id,
    coalesce(sum(amount) filter (where status <> 'cancelled'), 0) as total_payroll_deductions
  from public.payroll_deductions group by customer_id
)
select c.customer_id, c.staff_number, c.full_name, c.company,
  c.payment_method_preference,
  coalesce(s.total_purchases, 0) as total_purchases,
  coalesce(s.total_spent, 0) as total_spent,
  coalesce(d.total_payroll_deductions, 0) as total_payroll_deductions,
  s.last_purchase_date
from public.customers c
left join sales_by_customer s on s.customer_id = c.customer_id
left join deductions_by_customer d on d.customer_id = c.customer_id;

drop trigger payroll_check_transfer on public.payments;
drop function public.payroll_check_transfer();
drop function public.payroll_transfer_recorded(text);
drop trigger payroll_instalments_added on public.hire_purchase_payments;
drop trigger payroll_instalments_changed on public.hire_purchase_payments;
drop function public.payroll_instalments_changed();
drop trigger payroll_schedule_instalment on public.hire_purchase_payments;
drop function public.payroll_schedule_instalment();
drop function public.admin_preview_payroll_report(text, jsonb);
drop function public.admin_import_payroll_report(uuid, text, text, jsonb);
drop function public.admin_resolve_payroll_line(uuid, boolean, text, uuid);
drop function public.admin_discard_payroll_report(uuid, text);
drop function public.admin_mark_payroll_paid(uuid, uuid[], date, text, bigint);
drop function public.admin_correct_payroll_transfer(uuid, text, bigint, bigint, text);
drop function public.office_note_payroll_line(uuid, text);
drop function public.payroll_check_lines(text, jsonb);
drop function public.payroll_refresh_deduction(uuid);
drop function public.payroll_refresh_months(uuid[]);
drop function public.payroll_lock();
drop function public.payroll_booking_id(uuid, uuid);
drop function public.staff_key(text);

-- As 0011 made them.
create or replace function public.hp_check_reference(p_method text, p_reference text) returns text
language plpgsql set search_path = '' as $$
declare
  v_reference text := nullif(trim(p_reference), '');
begin
  if p_method is null or p_method not in ('cash', 'mobile_money', 'card', 'bank_transfer') then
    raise exception 'choose how the money came in';
  end if;
  if v_reference is null then
    if p_method <> 'cash' then raise exception 'enter the transaction number'; end if;
    return null;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('payment_reference:' || p_method || ':' || upper(v_reference), 0));
  if exists (
    select 1 from public.payments p
     where p.method = p_method and upper(trim(p.provider_ref)) = upper(v_reference) and p.status <> 'failed'
       and not public.hp_is_reversed(p.payment_id)
  ) then
    raise exception 'transaction number % is already on another payment', v_reference;
  end if;
  return v_reference;
end;
$$;
create or replace function public.hp_allocate(p_payment_id text) returns void
language plpgsql set search_path = '' as $$
declare
  v_contract_id uuid;
  v_recorded_at timestamptz;
  v_left        bigint;
  v_take        bigint;
  i             record;
begin
  select r.contract_id, r.recorded_at, p.amount into v_contract_id, v_recorded_at, v_left
    from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
   where r.payment_id = p_payment_id;
  for i in
    select x.hp_payment_id, x.amount - x.paid_amount - x.waived_amount as owed, x.waived_amount > 0 as is_waived
      from public.hire_purchase_payments x
     where x.contract_id = v_contract_id and x.status = 'pending'
     -- Oldest first. A reversed deposit (number 0) is owed from the start, but only what comes
     -- in from then on pays it: what had paid the months before stays there.
     order by x.installment_no = 0 and x.created_at > v_recorded_at, x.due_date, x.installment_no
  loop
    exit when v_left = 0;
    v_take := least(v_left, i.owed);
    update public.hire_purchase_payments x
       set paid_amount = x.paid_amount + v_take,
           status      = case when v_take < i.owed then 'pending' when i.is_waived then 'waived' else 'paid' end,
           paid_at     = case when v_take = i.owed then v_recorded_at end,
           updated_at  = now()
     where x.hp_payment_id = i.hp_payment_id;
    insert into public.hire_purchase_allocations (payment_id, hp_payment_id, amount)
    values (p_payment_id, i.hp_payment_id, v_take);
    v_left := v_left - v_take;
  end loop;
  if v_left > 0 then raise exception 'that is % more than what is owed', public.ghs_text(v_left); end if;
end;
$$;
drop function public.hp_receive(uuid, uuid, bigint, text, text, date, uuid);
create function public.hp_receive(
  p_contract_id uuid, p_request_id uuid, p_amount bigint, p_method text, p_reference text, p_received_on date
) returns text
language plpgsql set search_path = '' as $$
declare
  v_payment_id text := gen_random_uuid()::text;
  v_sale_id    text;
  v_balance    bigint;
begin
  update public.hire_purchase_contracts c
     set remaining_balance = c.remaining_balance - p_amount, updated_at = now()
   where c.contract_id = p_contract_id
  returning c.sale_id, c.remaining_balance into v_sale_id, v_balance;
  if v_sale_id is null then raise exception 'this contract has lost its sale'; end if;

  insert into public.payments (
    payment_id, sale_id, method, amount, status, idempotency_key, provider_ref, created_at, updated_at
  ) values (
    v_payment_id, v_sale_id, p_method, p_amount, 'confirmed', 'hp-receipt:' || p_request_id::text, p_reference, now(), now()
  );
  insert into public.hire_purchase_receipts (payment_id, contract_id, request_id, received_on, recorded_by)
  values (v_payment_id, p_contract_id, p_request_id, p_received_on, auth.uid());
  perform public.hp_allocate(v_payment_id);

  perform public.office_audit('hp.payment_recorded', 'hire_purchase_contract', p_contract_id::text, jsonb_build_object(
    'payment_id', v_payment_id, 'amount', p_amount, 'method', p_method, 'reference', p_reference,
    'received_on', p_received_on, 'balance', v_balance));
  perform public.hp_refresh_status(p_contract_id);
  return v_payment_id;
end;
$$;
revoke execute on function public.hp_receive(uuid, uuid, bigint, text, text, date)
from public, anon, authenticated, service_role;

drop policy payroll_deductions_manager_read on public.payroll_deductions;
drop policy customers_manager_read on public.customers;
drop policy hp_contracts_manager_read on public.hire_purchase_contracts;
drop policy hp_payments_manager_read on public.hire_purchase_payments;
drop policy hp_receipts_manager_read on public.hire_purchase_receipts;
drop policy hp_allocations_manager_read on public.hire_purchase_allocations;
drop policy hp_reversals_manager_read on public.hire_purchase_reversals;
drop policy hp_settings_manager_read on public.hp_settings;

alter table public.hire_purchase_receipts drop column payroll_line_id;
alter table public.hire_purchase_payments drop column deduction_id;
drop table public.payroll_report_lines;
drop table public.payroll_transfer_corrections;
drop table public.payroll_receipts;
drop table public.payroll_reports;
drop function public.is_manager();

delete from public.payroll_deductions where from_schedule;
alter table public.payroll_deductions
  drop constraint payroll_deductions_status_check,
  add constraint payroll_deductions_status_check
    check (status in ('pending', 'processed', 'paid', 'cancelled')),
  drop column from_schedule,
  drop column received_amount;
grant insert, update on public.payroll_deductions to authenticated;

alter table public.payments
  drop constraint payments_method_check,
  add constraint payments_method_check
  check (method in ('cash', 'mobile_money', 'card', 'credit', 'bank_transfer'));
end;
$rollback$;
