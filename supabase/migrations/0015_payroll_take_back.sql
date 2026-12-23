-- Migration 0015: taking back payroll money that was recorded by mistake
--
-- The owner's decision (23 December 2026): an admin can take back a line of the employer's
-- report that was marked as received.
--
--   - One line can have paid several contracts, so all its payments are reversed together.
--     The payments themselves stay as they were (0011): only their reversals are added, and
--     what they had paid is owed again.
--   - The line waits for a decision again. It can then count for the right customer, or be
--     set aside, and its money can be recorded once more.
--   - That part of the bank transfer is free again.
--   - It needs a reason and a request ID, so a request sent twice does nothing more. The
--     activity log names the line, and each payment.
--
-- A single payroll payment still can't be reversed on its own: the line would then say that
-- it was received while only part of it counts.
--
-- Apply order: after 0014. Rollback: 0015_payroll_take_back.rollback.sql.

-- One row each time the money of a line was taken back, with the receipt it had been on.
create table public.payroll_take_backs (
  request_id    uuid primary key,
  line_id       uuid not null references public.payroll_report_lines (line_id),
  receipt_id    uuid not null references public.payroll_receipts (request_id),
  amount        bigint not null check (amount > 0),
  reason        text not null,
  taken_back_by uuid not null references public.profiles (id),
  taken_back_at timestamptz not null default clock_timestamp()
);
create index payroll_take_backs_line_idx on public.payroll_take_backs (line_id);

alter table public.payroll_take_backs enable row level security;
create policy payroll_take_backs_manager_read on public.payroll_take_backs
  for select to authenticated using (public.is_manager());
grant select on public.payroll_take_backs to authenticated, service_role;
grant insert, update, delete on public.payroll_take_backs to service_role;

-- As 0012 made it, except that a line whose money was taken back can be booked once more:
-- the ID then also says how often that happened.
create or replace function public.payroll_booking_id(p_line_id uuid, p_contract_id uuid) returns uuid
language sql stable set search_path = '' as $$
  select md5(p_line_id::text || p_contract_id::text || coalesce(nullif(count(*), 0)::text, ''))::uuid
    from public.payroll_take_backs t where t.line_id = p_line_id;
$$;

create function public.admin_take_back_payroll_line(p_request_id uuid, p_line_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_reason   text := trim(p_reason);
  v_done     public.payroll_take_backs%rowtype;
  v_line     public.payroll_report_lines%rowtype;
  v_receipt  public.payroll_receipts%rowtype;
  v_payments text[];
  v_payment  text;
  v_reopened uuid[];
begin
  if not public.is_admin() then raise exception 'only an admin may take back payroll money' using errcode = '42501'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  if v_reason is null or length(v_reason) < 3 then raise exception 'say why the money is taken back'; end if;
  perform public.payroll_lock();
  select * into v_done from public.payroll_take_backs t where t.request_id = p_request_id;
  if found then
    if (v_done.line_id, v_done.reason) is distinct from (p_line_id, v_reason) then
      raise exception 'this request already took back another line, or gave another reason';
    end if;
    return;
  end if;
  select * into v_line from public.payroll_report_lines l where l.line_id = p_line_id;
  if not found then raise exception 'line not found'; end if;
  if v_line.state <> 'paid' then raise exception 'this line is not recorded as received'; end if;
  select * into v_receipt from public.payroll_receipts r where r.request_id = v_line.receipt_id;

  -- Contracts, then payments, then the months, each in order, as every other function takes
  -- them. All months of this customer, because the money can have paid older and later ones.
  perform 1 from public.hire_purchase_contracts c
    where c.contract_id in (select r.contract_id from public.hire_purchase_receipts r where r.payroll_line_id = p_line_id)
    order by c.contract_id for update;
  select array_agg(k.payment_id) into v_payments from (
    select p.payment_id from public.payments p join public.hire_purchase_receipts r on r.payment_id = p.payment_id
     where r.payroll_line_id = p_line_id and not public.hp_is_reversed(p.payment_id)
     order by p.payment_id for update of p
  ) k;
  perform 1 from public.payroll_deductions d
    where d.from_schedule and d.customer_id = (
      select m.customer_id from public.payroll_deductions m where m.deduction_id = v_line.deduction_id)
    order by d.deduction_month, d.customer_id for update;

  foreach v_payment in array v_payments loop
    perform public.hp_reverse_payment(md5(p_request_id::text || v_payment)::uuid, v_payment, v_reason);
  end loop;
  update public.payroll_report_lines l
     set state = 'review', receipt_id = null, reason = 'its money was taken back: ' || v_reason,
         note = null, decided_by = null, decided_at = null
   where l.line_id = p_line_id;
  insert into public.payroll_take_backs (request_id, line_id, receipt_id, amount, reason, taken_back_by)
  values (p_request_id, p_line_id, v_line.receipt_id, v_line.amount, v_reason, auth.uid());
  v_reopened := public.payroll_refresh_deduction(v_line.deduction_id);

  perform public.office_audit('payroll.line_taken_back', 'payroll_report_line', p_line_id::text, jsonb_build_object(
    'staff_number', v_line.staff_number, 'amount', v_line.amount, 'received_on', v_receipt.received_on,
    'reference', v_receipt.reference, 'payments', v_payments, 'reason', v_reason, 'reopened', v_reopened));
end;
$$;

revoke execute on function
  public.payroll_booking_id(uuid, uuid),
  public.admin_take_back_payroll_line(uuid, uuid, text)
from public, anon, authenticated, service_role;
grant execute on function public.admin_take_back_payroll_line(uuid, uuid, text) to authenticated;
