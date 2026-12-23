-- 0011_hire_purchase_rules.rollback.sql
-- Reverts migration 0011_hire_purchase_rules.sql: the interest, the part payments
-- and the new tables go, and the phone app's two functions work again as in 0006.
--
-- It refuses, and changes nothing, once a contract, a payment, a reversal or a waiver
-- has been made with the new rules: the old tables have nowhere to keep them. Restore a
-- backup or fix forward then.
--
-- All of it is one statement. So whatever runs this file undoes everything or nothing, and
-- nobody can save a payment between the check at the top and the end.
--
-- The payroll deductions that 0011 closed are open again, each with the status it had
-- then. Contracts that went two months late under 0011 are active again, because the
-- old functions take no payment on a defaulted one. The activity log keeps its rows and
-- gets one for each of these. The monthly rate is lost.
--
-- It can't know what nobody logged: a deduction whose status someone changed by hand in
-- the meantime, or one that someone added by hand for the same balance. So look through
-- the open deductions afterwards. A contract that someone had called defaulted by hand
-- before 0011, and that 0011 made active, stays active.
-- Instalments someone had marked 'overdue' by hand before 0011 stay 'pending'.

do $rollback$
declare
  v record;
begin
  -- Whoever is making or paying a contract right now finishes first, so nothing is missed.
  lock table public.hire_purchase_contracts in access exclusive mode;
  if exists (select 1 from public.hire_purchase_contracts where request_id is not null)
     or exists (select 1 from public.hire_purchase_receipts where recorded_by is not null)
     or exists (select 1 from public.hire_purchase_reversals)
     or exists (select 1 from public.hire_purchase_payments where waive_request_id is not null) then
    raise exception 'hire purchase records made with the 0011 rules would be lost: nothing was undone';
  end if;

  for v in
    select c.contract_id from public.hire_purchase_contracts c
     where c.status = 'defaulted'
       and exists (select 1 from public.audit_log a
                    where a.device_id = 'office' and a.action = 'hp.status_changed' and a.entity_id = c.contract_id::text)
     order by c.contract_id
  loop
    update public.hire_purchase_contracts set status = 'active', updated_at = now() where contract_id = v.contract_id;
    perform public.office_audit('hp.status_changed', 'hire_purchase_contract', v.contract_id::text,
      jsonb_build_object('from', 'defaulted', 'to', 'active', 'reason', 'migration 0011 rolled back'), null);
  end loop;

  -- What 0011 closed: the last line in the log about it says so, and what it was.
  for v in
    select d.deduction_id, last_line.details ->> 'from' as was
      from public.payroll_deductions d
      cross join lateral (
        select a.details from public.audit_log a
         where a.device_id = 'office' and a.action = 'payroll.status_changed' and a.entity_id = d.deduction_id::text
         order by a.seq desc limit 1
      ) last_line
     where d.status = 'cancelled' and last_line.details ->> 'to' = 'cancelled'
     order by d.deduction_id
  loop
    update public.payroll_deductions set status = v.was, updated_at = now() where deduction_id = v.deduction_id;
    perform public.office_audit('payroll.status_changed', 'payroll_deduction', v.deduction_id::text,
      jsonb_build_object('from', 'cancelled', 'to', v.was, 'reason', 'migration 0011 rolled back'), null);
  end loop;

drop view public.hire_purchase_overview;

drop trigger payments_refuse_reversed on public.payments;
drop function public.hp_refuse_reversed();
drop function public.admin_reverse_hp_payment(uuid, text, text);
drop function public.hp_reverse_payment(uuid, text, text);
drop function public.admin_set_hp_rate(integer);
drop function public.admin_quote_hire_purchase(text, bigint, bigint, integer, date);
drop function public.admin_create_hire_purchase_contract(uuid, uuid, text, bigint, text, bigint, text, text, integer, date, bigint);
drop function public.admin_record_hp_payment(uuid, uuid, bigint, text, text, date);
drop function public.admin_waive_hp_installment(uuid, uuid, text);
drop function public.hp_receive(uuid, uuid, bigint, text, text, date);
drop function public.hp_allocate(text);
drop function public.hp_payment_answer(text);
drop function public.hp_refresh_status(uuid);
drop function public.hp_lock_contract(uuid);
drop function public.hp_check_reference(text, text);
drop function public.hp_is_reversed(text);
drop function public.hp_quote(text, bigint, bigint, integer, date);
drop function public.office_user();
drop function public.office_audit(text, text, text, jsonb, text);
drop function public.office_audit_hash(bigint, timestamptz, text, text, text, text, jsonb, text);
drop function public.ghs_text(bigint);
drop function public.hp_late_state(date, date);
drop function public.shop_today();
drop function public.hp_schedule(bigint, integer, date);
drop function public.hp_amounts(bigint, bigint, bigint, integer, integer, bigint);

drop table public.hire_purchase_reversals;
drop table public.hire_purchase_allocations;
drop table public.hire_purchase_receipts;
drop table public.hp_settings;

alter table public.payments
  drop constraint payments_method_check,
  add constraint payments_method_check
  check (method in ('cash', 'mobile_money', 'card', 'credit'));

-- Dropping a column takes its checks with it.
alter table public.hire_purchase_payments
  drop constraint hire_purchase_payments_state_check,
  drop column installment_no,
  drop column paid_amount,
  drop column waived_amount,
  drop column waived_reason,
  drop column waived_by,
  drop column waived_at,
  drop column waive_request_id;

alter table public.hire_purchase_contracts
  drop column request_id,
  drop column item_name,
  drop column brand,
  drop column monthly_rate_bp,
  drop column tax_amount,
  drop column interest_amount,
  drop column created_by;

-- As in 0006. Their rights stayed the same all along.
create or replace function public.admin_create_hire_purchase_contract(
  p_customer_id uuid,
  p_product_id text,
  p_quantity bigint,
  p_retail_price bigint,
  p_deposit bigint,
  p_duration_months integer,
  p_start_date date
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_contract_id uuid := gen_random_uuid();
  v_subtotal bigint;
  v_sale_tax bigint;
  v_total bigint;
  v_financed bigint;
  v_base_installment bigint;
  v_remaining bigint;
  v_item_tax bigint;
  v_device_id text;
  v_product_sku text;
  v_product_name text;
  v_due date;
  v_amount bigint;
  v_idx integer;
  v_payment_id uuid;
  v_sale_id text;
  v_cashier_id text;
  v_receipt text;
  v_created_at timestamptz := now();
begin
  if not public.is_admin() then raise exception 'only administrators may create hire-purchase contracts'; end if;
  if p_quantity is null or p_quantity <= 0 or p_retail_price is null or p_retail_price < 0
     or p_deposit is null or p_deposit < 0 or p_duration_months is null or p_duration_months <= 0
     or p_start_date is null then
    raise exception 'quantity and duration must be positive; prices, deposit and start date are required';
  end if;
  if not exists (select 1 from public.customers where customer_id = p_customer_id and is_active) then
    raise exception 'active customer not found';
  end if;
  if not exists (select 1 from public.products where product_id = p_product_id and is_active) then
    raise exception 'active product not found';
  end if;
  select device_id, tax_rate_bp, sku, name
    into v_device_id, v_item_tax, v_product_sku, v_product_name
    from public.products where product_id = p_product_id and is_active;
  v_cashier_id := coalesce((select user_id from public.users where is_active order by created_at limit 1), '');
  if v_device_id is null or v_device_id = '' or v_cashier_id = '' then
    raise exception 'POS device and active cashier are required to record the hire-purchase sale';
  end if;
  if p_retail_price > 0 and p_quantity > 9223372036854775807 / p_retail_price then
    raise exception 'contract total exceeds supported amount';
  end if;
  v_subtotal := p_retail_price * p_quantity;
  v_sale_tax := floor((v_subtotal::numeric * v_item_tax) / 10000 + 0.5)::bigint;
  if v_subtotal > 9223372036854775807 - v_sale_tax then
    raise exception 'contract total exceeds supported amount';
  end if;
  v_total := v_subtotal + v_sale_tax;
  if p_deposit > v_total then raise exception 'deposit cannot exceed the contract total'; end if;
  v_financed := v_total - p_deposit;
  v_sale_id := gen_random_uuid()::text;
  v_receipt := 'HP-' || to_char(v_created_at at time zone 'UTC', 'YYYYMMDD') || '-' || upper(substr(replace(v_sale_id, '-', ''), 1, 8));
  v_base_installment := case when p_duration_months = 0 then 0 else v_financed / p_duration_months end;
  v_remaining := v_financed;

  insert into public.sales (
    sale_id, device_id, receipt_number, cashier_id, customer_ref, currency,
    subtotal, discount_total, tax_total, total, kind, status, sync_state, created_at,
    customer_id, payment_channel, staff_number
  ) select v_sale_id, v_device_id, v_receipt, v_cashier_id, c.staff_number, 'GHS',
      v_subtotal, 0, v_sale_tax, v_total, 'sale', 'completed', 'synced', v_created_at,
      c.customer_id, 'payroll_deduction', c.staff_number
    from public.customers c where c.customer_id = p_customer_id;

  insert into public.sale_items (
    item_id, sale_id, product_id, sku, name, quantity, unit_price, discount,
    tax_rate_bp, tax, line_total, price_source
  ) values (
    gen_random_uuid()::text, v_sale_id, p_product_id, v_product_sku, v_product_name,
    p_quantity, p_retail_price, 0, v_item_tax, v_sale_tax, v_total, 'catalog'
  );

  insert into public.hire_purchase_contracts (
    contract_id, customer_id, sale_id, product_id, quantity, retail_price, deposit,
    duration_months, installment_amount, total_amount, remaining_balance,
    status, start_date, end_date
  ) values (
    v_contract_id, p_customer_id, v_sale_id, p_product_id, p_quantity, p_retail_price, p_deposit,
    p_duration_months, v_base_installment, v_total, v_financed,
    case when v_financed = 0 then 'completed' else 'active' end,
    p_start_date, (p_start_date + make_interval(months => p_duration_months))::date
  );

  if p_deposit > 0 then
    v_payment_id := gen_random_uuid();
    insert into public.payments (payment_id, sale_id, method, amount, status, idempotency_key, provider, created_at, updated_at)
    values (v_payment_id::text, v_sale_id, 'cash', p_deposit, 'confirmed', 'hp-deposit:' || v_contract_id::text, null, v_created_at, v_created_at);
  end if;
  if v_financed > 0 then
    insert into public.payroll_deductions (customer_id, sale_id, amount, deduction_month, status, notes)
    values (p_customer_id, v_sale_id, v_financed, to_char(p_start_date, 'YYYY-MM'), 'pending', 'Hire-purchase financed balance');
  end if;

  for v_idx in 1..p_duration_months loop
    v_due := (p_start_date + make_interval(months => v_idx))::date;
    v_amount := case when v_idx = p_duration_months then v_remaining else least(v_base_installment, v_remaining) end;
    if v_amount > 0 then
      insert into public.hire_purchase_payments (contract_id, amount, due_date, status)
      values (v_contract_id, v_amount, v_due, 'pending');
      v_remaining := v_remaining - v_amount;
    end if;
  end loop;
  return v_contract_id;
end;
$$;

create or replace function public.admin_pay_hire_purchase_installment(p_payment_id uuid)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_payment public.hire_purchase_payments%rowtype;
  v_contract public.hire_purchase_contracts%rowtype;
begin
  if not public.is_admin() then raise exception 'only administrators may record hire-purchase payments'; end if;
  select * into v_payment from public.hire_purchase_payments where hp_payment_id = p_payment_id for update;
  if not found then raise exception 'installment not found'; end if;
  if v_payment.status = 'paid' then return; end if;
  if v_payment.status not in ('pending', 'overdue') then raise exception 'installment is not payable'; end if;
  select * into v_contract from public.hire_purchase_contracts where contract_id = v_payment.contract_id for update;
  if v_contract.status <> 'active' then raise exception 'contract is not active'; end if;
  if v_payment.amount > v_contract.remaining_balance then raise exception 'installment exceeds remaining contract balance'; end if;
  update public.hire_purchase_payments set status = 'paid', paid_at = now(), updated_at = now() where hp_payment_id = p_payment_id;
  if v_contract.sale_id is not null then
    insert into public.payments (payment_id, sale_id, method, amount, status, idempotency_key, provider, provider_ref, created_at, updated_at)
    values (gen_random_uuid()::text, v_contract.sale_id, 'credit', v_payment.amount, 'confirmed', 'hp-installment:' || p_payment_id::text, 'payroll', p_payment_id::text, now(), now())
    on conflict (idempotency_key) do nothing;
  end if;
  update public.payroll_deductions
     set amount = greatest(0, amount - v_payment.amount),
         status = case when v_payment.amount = v_contract.remaining_balance then 'paid' else status end,
         processed_at = case when v_payment.amount = v_contract.remaining_balance then now() else processed_at end,
         updated_at = now()
   where sale_id = v_contract.sale_id and status <> 'cancelled';
  update public.hire_purchase_contracts
     set remaining_balance = remaining_balance - v_payment.amount,
         status = case when remaining_balance - v_payment.amount = 0 then 'completed' else status end,
         updated_at = now()
   where contract_id = v_contract.contract_id;
end;
$$;

-- As in 0005, with the rights it had.
create view public.hire_purchase_overview
with (security_invoker = true) as
select
  hpc.contract_id,
  hpc.customer_id,
  c.staff_number,
  c.full_name,
  c.company,
  hpc.product_id,
  p.name as product_name,
  p.description,
  hpc.quantity,
  hpc.retail_price,
  hpc.duration_months,
  hpc.installment_amount,
  hpc.deposit,
  hpc.total_amount,
  hpc.remaining_balance,
  hpc.status,
  hpc.start_date,
  hpc.end_date,
  (hpc.end_date - current_date) as days_remaining,
  case
    when hpc.end_date < current_date and hpc.status = 'active' then 'overdue'
    when hpc.status = 'completed' then 'completed'
    else 'active'
  end as display_status
from hire_purchase_contracts hpc
left join customers c on c.customer_id = hpc.customer_id
left join products p on p.product_id = hpc.product_id;

grant select on public.hire_purchase_overview to authenticated;
grant select, insert, update, delete on public.hire_purchase_overview to service_role;
end;
$rollback$;
