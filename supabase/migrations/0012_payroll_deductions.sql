-- 0012_payroll_deductions.sql
-- Payroll deductions as the owner decided on 22 December 2026: one row per customer
-- per month, made from the instalments due that month, and matched to the employer's
-- monthly payroll report.
--
-- The rules:
--   - an instalment belongs to the month it is due in, so a new contract adds its
--     instalments to its customer's months;
--   - importing a report moves no money. A line matches when its staff number is one
--     customer's and its amount is exactly what is still due that month. Every other
--     line goes to the review list with the reason. Nothing is adjusted by itself;
--   - importing the same report again changes nothing. What a later report of the same
--     month says differently about a person goes to the review list. Counting it replaces
--     what counted for that customer's month before, and is refused once that is paid.
--     When it stops counting, what it replaced waits for a decision again;
--   - money counts as received only when an admin marks matched lines as paid, with the
--     day it came in and the bank's transaction number;
--   - one bank transfer can be recorded in parts, from several reports and by hand (once
--     per contract), but never for more than it brought in;
--   - what came in is what is recorded. It pays that month's instalments first, then
--     older ones, then the next ones. What is missing stays on the month it was due;
--   - a month is part paid while money came in for it and something is still due, and paid
--     once nothing is due any more. Reversing a payment or making a contract can open it again;
--   - a deposit that was reversed is owed, but in no month: the employer never deducts it.
--
-- Managers read all of this and can add a note to a line. Only admins import, decide
-- and mark as paid. The phone app's own payroll form is closed: it changed rows
-- directly, with nothing in the activity log.
--
-- Older contracts get monthly rows too, unless they were cancelled: 0011 closed the single
-- row they had. Rows added by hand stay as they are.
--
-- Apply order: after 0011. Rollback: 0012_payroll_deductions.rollback.sql.

-- ------------------------------------------------------------------
-- 1. Managers
-- ------------------------------------------------------------------
create function public.is_manager() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role in ('manager', 'admin') and is_active
  );
$$;

-- ------------------------------------------------------------------
-- 2. One row per customer per month
-- ------------------------------------------------------------------
alter table public.payroll_deductions
  drop constraint payroll_deductions_status_check,
  add constraint payroll_deductions_status_check
    check (status in ('pending', 'processed', 'part_paid', 'paid', 'cancelled')),
  add column from_schedule   boolean not null default false,
  add column received_amount bigint  not null default 0 check (received_amount >= 0);
comment on column public.payroll_deductions.received_amount is
  'What came off the salary for this month. Add up this, never "amount": a paid month can have been paid partly by hand, or waived.';

create unique index payroll_deductions_customer_month_key
  on public.payroll_deductions (customer_id, deduction_month) where from_schedule;

alter table public.hire_purchase_payments
  add column deduction_id uuid references public.payroll_deductions (deduction_id);
create index hire_purchase_payments_deduction_idx on public.hire_purchase_payments (deduction_id);

-- What came in before. A row added by hand says it itself. The row of a contract doesn't:
-- the old app lowered it with every instalment it recorded, and could mark it as paid with
-- no payment at all. There the payments say it.
update public.payroll_deductions d
   set received_amount = d.amount
 where d.status = 'paid'
   and not exists (select 1 from public.hire_purchase_contracts c where c.sale_id = d.sale_id);
update public.payroll_deductions d
   set received_amount = old.amount
  from (
    select distinct on (x.sale_id) x.deduction_id, p.amount
      from public.payroll_deductions x
      join (select sale_id, sum(amount)::bigint as amount from public.payments
             where idempotency_key like 'hp-installment:%' and status = 'confirmed' group by sale_id) p using (sale_id)
     order by x.sale_id, coalesce(x.notes = 'Hire-purchase financed balance', false) desc, x.created_at, x.deduction_id
  ) old
 where d.deduction_id = old.deduction_id;

-- Settled instalments too: a payment that is reversed later opens them again.
with months as (
  insert into public.payroll_deductions (customer_id, deduction_month, amount, status, from_schedule)
  select c.customer_id, to_char(i.due_date, 'YYYY-MM'), sum(i.amount), 'pending', true
    from public.hire_purchase_payments i join public.hire_purchase_contracts c using (contract_id)
   where i.installment_no > 0 and c.status <> 'cancelled'
   group by 1, 2
  returning deduction_id, customer_id, deduction_month
)
update public.hire_purchase_payments i
   set deduction_id = m.deduction_id
  from months m join public.hire_purchase_contracts c using (customer_id)
 where i.contract_id = c.contract_id and i.installment_no > 0 and c.status <> 'cancelled'
   and to_char(i.due_date, 'YYYY-MM') = m.deduction_month;

-- Every instalment written from now on finds its month by itself. Number 0 is a reversed
-- deposit, and has none.
create function public.payroll_schedule_instalment() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into public.payroll_deductions as d (customer_id, deduction_month, amount, status, from_schedule)
  select c.customer_id, to_char(new.due_date, 'YYYY-MM'), new.amount, 'pending', true
    from public.hire_purchase_contracts c where c.contract_id = new.contract_id
  on conflict (customer_id, deduction_month) where from_schedule
    do update set amount = d.amount + excluded.amount, updated_at = now()
  returning d.deduction_id into new.deduction_id;
  return new;
end;
$$;
create trigger payroll_schedule_instalment before insert on public.hire_purchase_payments
  for each row when (new.installment_no > 0) execute function public.payroll_schedule_instalment();

-- ------------------------------------------------------------------
-- 3. The employer's reports
-- ------------------------------------------------------------------
create table public.payroll_reports (
  report_id       uuid primary key default gen_random_uuid(),
  request_id      uuid not null unique,
  -- What the request sent and what it was told, for when it is sent again.
  request_hash    text not null,
  answer          jsonb not null,
  deduction_month text not null check (deduction_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  file_name       text,
  imported_by     uuid not null references public.profiles (id),
  imported_at     timestamptz not null default clock_timestamp(),
  discard_reason  text,
  discarded_by    uuid references public.profiles (id),
  discarded_at    timestamptz,
  check ((discarded_at is null) = (discard_reason is null))
);
create index payroll_reports_month_idx on public.payroll_reports (deduction_month);

-- One row each time money from the employer is marked as received. total is what those
-- lines are, transfer_total what the whole bank transfer brought in: the same on every row
-- with its transaction number.
create table public.payroll_receipts (
  request_id     uuid primary key,
  received_on    date not null,
  reference      text not null,
  total          bigint not null check (total > 0),
  transfer_total bigint not null check (transfer_total >= total),
  recorded_by    uuid not null references public.profiles (id),
  recorded_at    timestamptz not null default clock_timestamp()
);
create index payroll_receipts_reference_idx on public.payroll_receipts (upper(reference));

-- One row each time a transfer's whole amount was put right, so a request that comes twice
-- never undoes a later correction.
create table public.payroll_transfer_corrections (
  request_id   uuid primary key,
  reference    text not null,
  from_total   bigint not null,
  to_total     bigint not null,
  reason       text not null,
  corrected_by uuid not null references public.profiles (id),
  corrected_at timestamptz not null default clock_timestamp()
);

create table public.payroll_report_lines (
  line_id      uuid primary key default gen_random_uuid(),
  report_id    uuid not null references public.payroll_reports (report_id),
  staff_number text not null,
  full_name    text,
  amount       bigint not null check (amount >= 0),
  customer_id  uuid references public.customers (customer_id),
  deduction_id uuid references public.payroll_deductions (deduction_id),
  state        text not null check (state in ('review', 'matched', 'paid', 'set_aside')),
  reason       text,
  note         text,
  decided_by   uuid references public.profiles (id),
  decided_at   timestamptz,
  receipt_id   uuid references public.payroll_receipts (request_id),
  replaced     boolean not null default false, -- set aside because another line counts instead
  check (state in ('review', 'set_aside') or (deduction_id is not null and amount > 0)),
  check ((state = 'paid') = (receipt_id is not null)),
  check (state = 'set_aside' or not replaced)
);
create index payroll_report_lines_report_idx on public.payroll_report_lines (report_id);
create index payroll_report_lines_deduction_idx on public.payroll_report_lines (deduction_id);

alter table public.hire_purchase_receipts
  add column payroll_line_id uuid references public.payroll_report_lines (line_id);

alter table public.payments
  drop constraint payments_method_check,
  add constraint payments_method_check
  check (method in ('cash', 'mobile_money', 'card', 'credit', 'bank_transfer', 'payroll_deduction'));

-- ------------------------------------------------------------------
-- 4. Shared pieces
-- ------------------------------------------------------------------
-- Spreadsheets drop leading zeros and people type spaces, so "00 123" is "123".
create function public.staff_key(p_staff_number text) returns text
language sql immutable set search_path = '' as $$
  select nullif(ltrim(upper(regexp_replace(p_staff_number, '\s', '', 'g')), '0'), '');
$$;

-- One payroll change at a time.
create function public.payroll_lock() returns void
language sql volatile set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('payroll', 0));
$$;

-- The ID of the payment that a report line makes on a contract. It comes from the two, so
-- the same line can never be booked twice on one contract.
create function public.payroll_booking_id(p_line_id uuid, p_contract_id uuid) returns uuid
language sql stable set search_path = '' as $$
  select md5(p_line_id::text || p_contract_id::text)::uuid;
$$;

-- What each line of a report is, before anything is saved. The preview and the
-- import both ask here, so they can't differ. A person's lines are compared as a whole
-- with the newest report of the month that has them.
create function public.payroll_check_lines(p_month text, p_lines jsonb)
returns table (
  staff_number text, full_name text, amount bigint, already boolean,
  customer_id uuid, deduction_id uuid, due bigint, state text, reason text
)
language plpgsql stable set search_path = '' as $$
declare
  v_bad bigint;
begin
  if p_month is null or p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then raise exception 'choose the month of the report'; end if;
  -- Every month's report looks alike, so a wrong month would match line by line.
  if p_month > to_char(public.shop_today(), 'YYYY-MM') then raise exception 'this month has not started yet'; end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not between 1 and 5000 then
    raise exception 'a report has between 1 and 5000 lines';
  end if;
  select min(l.n) into v_bad from jsonb_array_elements(p_lines) with ordinality l(v, n)
   where public.staff_key(l.v->>'staff_number') is null or coalesce(l.v->>'amount', '') !~ '^[0-9]{1,12}$';
  if v_bad is not null then raise exception 'line % needs a staff number and an amount', v_bad; end if;

  return query
  with given as (
    select l.n, public.staff_key(l.v->>'staff_number') as key, trim(l.v->>'staff_number') as staff_number,
           nullif(trim(l.v->>'full_name'), '') as full_name, (l.v->>'amount')::bigint as amount
      from jsonb_array_elements(p_lines) with ordinality l(v, n)
  ), grouped as (
    select g.*, array_agg(g.amount) over (partition by g.key order by g.amount
                  rows between unbounded preceding and unbounded following) as amounts
      from given g
  ), earlier as (
    select distinct on (e.key) e.key, e.amounts
      from (
        select public.staff_key(x.staff_number) as key, r.imported_at, array_agg(x.amount order by x.amount) as amounts
          from public.payroll_report_lines x join public.payroll_reports r using (report_id)
         where r.deduction_month = p_month and r.discarded_at is null
         group by 1, r.report_id
      ) e
     order by e.key, e.imported_at desc
  ), people as (
    select public.staff_key(c.staff_number) as key, count(*) as found, min(c.customer_id::text)::uuid as customer_id
      from public.customers c where c.staff_number is not null group by 1
  )
  select g.staff_number, g.full_name, g.amount, e.amounts is not distinct from g.amounts,
         case when p.found = 1 then p.customer_id end, d.deduction_id, o.due,
         case when why.reason is null then 'matched' else 'review' end, why.reason
    from grouped g
    left join earlier e on e.key = g.key
    left join people p on p.key = g.key
    left join public.payroll_deductions d
      on p.found = 1 and d.customer_id = p.customer_id and d.deduction_month = p_month and d.from_schedule
   cross join lateral (
     select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0)::bigint as due
       from public.hire_purchase_payments i where i.deduction_id = d.deduction_id
   ) o
   cross join lateral (
     -- What other reports brought for this customer's month, under whatever staff number.
     select sum(x.amount) as counted, sum(x.amount) filter (where x.state = 'paid') as received
       from public.payroll_report_lines x where x.deduction_id = d.deduction_id and x.state in ('matched', 'paid')
   ) c
   cross join lateral (
     select case
       when p.found is null then 'no customer has this staff number'
       when p.found > 1 then 'more than one customer has this staff number'
       when c.received is not null then public.ghs_text(c.received::bigint) || ' was already received for this customer this month'
       when e.amounts is not null then 'an earlier report of this month said '
         || (select string_agg(public.ghs_text(a), ' and ' order by a) from unnest(e.amounts) a)
       when c.counted is not null then public.ghs_text(c.counted::bigint) || ' already counts for this customer this month'
       when cardinality(g.amounts) > 1 then 'this staff number is in the report ' || cardinality(g.amounts) || ' times'
       when exists (select 1 from earlier) then 'new in a later report of this month'
       when g.amount = 0 then 'nothing was deducted'
       when o.due = 0 then 'nothing is due from this customer this month'
       when o.due <> g.amount then public.ghs_text(o.due) || ' is due this month'
     end as reason
   ) why
   order by g.n;
end;
$$;

-- What came in for these months, and how each one stands. Everybody takes months in this
-- order, so nobody waits for someone who waits for them.
create function public.payroll_refresh_months(p_deduction_ids uuid[]) returns void
language plpgsql set search_path = '' as $$
begin
  perform 1 from public.payroll_deductions d where d.deduction_id = any (p_deduction_ids)
    order by d.deduction_month, d.customer_id for update;
  update public.payroll_deductions d
     set received_amount = x.received,
         status          = x.status,
         processed_at    = case when x.status <> 'pending' then coalesce(d.processed_at, now()) end,
         updated_at      = now()
    from (
      select m.deduction_id, l.received,
             case when l.received > 0 and i.due = 0 then 'paid'
                  when l.received > 0 then 'part_paid'
                  when l.waiting then 'processed'
                  else 'pending' end as status
        from public.payroll_deductions m
       cross join lateral (
         select coalesce(sum(r.amount) filter (where r.state = 'paid'), 0)::bigint as received,
                coalesce(bool_or(r.state = 'matched'), false) as waiting
           from public.payroll_report_lines r where r.deduction_id = m.deduction_id
       ) l
       cross join lateral (
         select coalesce(sum(p.amount - p.paid_amount - p.waived_amount), 0) as due
           from public.hire_purchase_payments p where p.deduction_id = m.deduction_id
       ) i
       where m.deduction_id = any (p_deduction_ids)
    ) x
   where d.deduction_id = x.deduction_id and (d.received_amount, d.status) is distinct from (x.received, x.status);
end;
$$;

-- Payments, waivers, reversals and new contracts all change what a month still owes.
create function public.payroll_instalments_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.payroll_refresh_months(array(select distinct c.deduction_id from changed c));
  return null;
end;
$$;
create trigger payroll_instalments_added after insert on public.hire_purchase_payments
  referencing new table as changed for each statement execute function public.payroll_instalments_changed();
create trigger payroll_instalments_changed after update on public.hire_purchase_payments
  referencing new table as changed for each statement execute function public.payroll_instalments_changed();

-- A month whose report lines changed. Once nothing counts for it any more, the lines that
-- were replaced wait for a decision again. The answer is which ones, for the activity log.
create function public.payroll_refresh_deduction(p_deduction_id uuid) returns uuid[]
language plpgsql set search_path = '' as $$
declare
  v_reopened uuid[];
begin
  with reopened as (
    update public.payroll_report_lines l
       set state = 'review', reason = 'the line that replaced this one no longer counts',
           replaced = false, note = null, decided_by = null, decided_at = null
     where l.deduction_id = p_deduction_id and l.replaced
       and not exists (select 1 from public.payroll_report_lines x
                        where x.deduction_id = p_deduction_id and x.state in ('matched', 'paid'))
    returning l.line_id
  )
  select array_agg(r.line_id order by r.line_id) into v_reopened from reopened r;
  perform public.payroll_refresh_months(array[p_deduction_id]);
  return v_reopened;
end;
$$;

-- How much of a bank transfer is recorded so far, from reports and by hand.
create function public.payroll_transfer_recorded(p_reference text) returns bigint
language sql stable set search_path = '' as $$
  select coalesce(sum(p.amount), 0)::bigint from public.payments p
   where p.method in ('payroll_deduction', 'bank_transfer') and p.status <> 'failed'
     and upper(trim(p.provider_ref)) = upper(trim(p_reference)) and not public.hp_is_reversed(p.payment_id);
$$;

-- As 0011 made it, except that a transfer from the employer can be on more than one
-- payment. The trigger below watches those.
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
  ) and not (p_method = 'bank_transfer' and exists (
    select 1 from public.payroll_receipts r where upper(r.reference) = upper(v_reference)
  )) then
    raise exception 'transaction number % is already on another payment', v_reference;
  end if;
  return v_reference;
end;
$$;

-- Money recorded by hand or as a deposit, from a transfer that paid a payroll report too:
-- once per contract, because a second time it is most likely the same money, and never
-- more than the transfer brought in.
create function public.payroll_check_transfer() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_left   bigint;
  v_before bigint;
begin
  select r.transfer_total - public.payroll_transfer_recorded(r.reference) into v_left
    from public.payroll_receipts r where upper(r.reference) = upper(trim(new.provider_ref)) limit 1;
  if v_left is null then return null; end if;
  select p.amount into v_before from public.payments p
   where p.sale_id = new.sale_id and p.method = new.method and p.payment_id <> new.payment_id and p.status <> 'failed'
     and upper(trim(p.provider_ref)) = upper(trim(new.provider_ref)) and not public.hp_is_reversed(p.payment_id) limit 1;
  if v_before is not null then
    raise exception '% of this transfer is already recorded by hand on this contract', public.ghs_text(v_before);
  end if;
  if v_left < 0 then
    raise exception 'only % of this transfer is not recorded yet', public.ghs_text(v_left + new.amount);
  end if;
  return null;
end;
$$;
create trigger payroll_check_transfer after insert on public.payments
  for each row when (new.method = 'bank_transfer') execute function public.payroll_check_transfer();

-- As 0011 made it, except that money from a payroll line pays that line's month before older
-- ones, also when a reversal shares out a contract's money anew.
create or replace function public.hp_allocate(p_payment_id text) returns void
language plpgsql set search_path = '' as $$
declare
  v_contract_id  uuid;
  v_deduction_id uuid;
  v_recorded_at  timestamptz;
  v_left         bigint;
  v_take         bigint;
  i              record;
begin
  select r.contract_id, l.deduction_id, r.recorded_at, p.amount into v_contract_id, v_deduction_id, v_recorded_at, v_left
    from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
    left join public.payroll_report_lines l on l.line_id = r.payroll_line_id
   where r.payment_id = p_payment_id;
  for i in
    select x.hp_payment_id, x.amount - x.paid_amount - x.waived_amount as owed, x.waived_amount > 0 as is_waived
      from public.hire_purchase_payments x
     where x.contract_id = v_contract_id and x.status = 'pending'
     order by coalesce(x.deduction_id = v_deduction_id, false) desc,
              x.installment_no = 0 and x.created_at > v_recorded_at, x.due_date, x.installment_no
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

-- What 0011 made, plus the payroll line the money came with.
drop function public.hp_receive(uuid, uuid, bigint, text, text, date);
create function public.hp_receive(
  p_contract_id uuid, p_request_id uuid, p_amount bigint, p_method text, p_reference text, p_received_on date,
  p_payroll_line_id uuid default null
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
  insert into public.hire_purchase_receipts (payment_id, contract_id, request_id, received_on, recorded_by, payroll_line_id)
  values (v_payment_id, p_contract_id, p_request_id, p_received_on, auth.uid(), p_payroll_line_id);
  perform public.hp_allocate(v_payment_id);

  perform public.office_audit('hp.payment_recorded', 'hire_purchase_contract', p_contract_id::text, jsonb_build_object(
    'payment_id', v_payment_id, 'amount', p_amount, 'method', p_method, 'reference', p_reference,
    'received_on', p_received_on, 'balance', v_balance));
  perform public.hp_refresh_status(p_contract_id);
  return v_payment_id;
end;
$$;

-- ------------------------------------------------------------------
-- 5. What an admin can do
-- ------------------------------------------------------------------
create function public.admin_preview_payroll_report(p_month text, p_lines jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'only an admin may import a payroll report' using errcode = '42501'; end if;
  return (
    select jsonb_agg(to_jsonb(l) || jsonb_build_object('customer', c.full_name))
      from public.payroll_check_lines(p_month, p_lines) l
      left join public.customers c on c.customer_id = l.customer_id
  );
end;
$$;

create function public.admin_import_payroll_report(
  p_request_id uuid, p_month text, p_file_name text, p_lines jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_hash      text := md5(p_month || p_lines::text);
  v_first     public.payroll_reports%rowtype;
  v_report_id uuid;
  v_answer    jsonb;
begin
  if not public.is_admin() then raise exception 'only an admin may import a payroll report' using errcode = '42501'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  perform public.payroll_lock();
  -- The same request again gets its first answer, whatever was imported since. Only an
  -- import that had nothing new isn't kept, so that one is checked again.
  select * into v_first from public.payroll_reports r where r.request_id = p_request_id;
  if found then
    if v_first.request_hash is distinct from v_hash then raise exception 'this request already imported a different report'; end if;
    if v_first.discarded_at is not null then raise exception 'this report was discarded since'; end if;
    return v_first.answer || jsonb_build_object('report_id', v_first.report_id);
  end if;

  -- One statement, so the check can't see the report it is about to save.
  with checked as materialized (
    select * from public.payroll_check_lines(p_month, p_lines)
  ), counted as (
    select jsonb_build_object(
             'already',        count(*) filter (where c.already),
             'matched',        count(*) filter (where not c.already and c.state = 'matched'),
             'matched_amount', coalesce(sum(c.amount) filter (where not c.already and c.state = 'matched'), 0),
             'review',         count(*) filter (where not c.already and c.state = 'review')) as answer,
           bool_or(not c.already) as has_new
      from checked c
  ), report as (
    insert into public.payroll_reports (request_id, request_hash, answer, deduction_month, file_name, imported_by)
    select p_request_id, v_hash, n.answer, p_month, nullif(trim(p_file_name), ''), auth.uid()
      from counted n where n.has_new
    returning report_id
  ), saved as (
    insert into public.payroll_report_lines (
      report_id, staff_number, full_name, amount, customer_id, deduction_id, state, reason
    )
    select r.report_id, c.staff_number, c.full_name, c.amount, c.customer_id, c.deduction_id, c.state, c.reason
      from checked c cross join report r where not c.already
  )
  select (select r.report_id from report r), n.answer into v_report_id, v_answer from counted n;

  if v_report_id is not null then
    perform public.payroll_refresh_deduction(d.deduction_id)
       from (select distinct l.deduction_id from public.payroll_report_lines l
              where l.report_id = v_report_id and l.state = 'matched') d;
    perform public.office_audit('payroll.report_imported', 'payroll_report', v_report_id::text,
      v_answer || jsonb_build_object('month', p_month, 'file', p_file_name));
  end if;
  return v_answer || jsonb_build_object('report_id', v_report_id);
end;
$$;

-- An admin's decision on one line: count it for a customer's month, or set it aside.
-- Each needs its own reason: what a manager noted, or what was decided before, isn't one.
-- Counting it moves no money either: that is the next step.
create function public.admin_resolve_payroll_line(
  p_line_id uuid, p_count_it boolean, p_note text, p_customer_id uuid default null
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_line         public.payroll_report_lines%rowtype;
  v_report       public.payroll_reports%rowtype;
  v_note         text := trim(p_note);
  v_customer_id  uuid;
  v_name         text;
  v_deduction_id uuid;
  v_owed         bigint;
  v_received     bigint;
  v_other        text;
  v_replaced     uuid[];
  v_reopened     uuid[];
begin
  if not public.is_admin() then raise exception 'only an admin may decide about a payroll line' using errcode = '42501'; end if;
  perform public.payroll_lock();
  select * into v_line from public.payroll_report_lines l where l.line_id = p_line_id;
  if not found then raise exception 'line not found'; end if;
  select * into v_report from public.payroll_reports r where r.report_id = v_line.report_id;
  if v_report.discarded_at is not null then raise exception 'this report was discarded'; end if;
  if v_line.state = 'paid' then raise exception 'this line is already recorded as received'; end if;
  if v_note is null or length(v_note) < 3 then raise exception 'say why'; end if;
  v_customer_id := coalesce(p_customer_id, v_line.customer_id);

  if p_count_it then
    if v_customer_id is null then raise exception 'choose the customer first'; end if;
    select c.full_name into v_name from public.customers c where c.customer_id = v_customer_id;
    if not found then raise exception 'customer not found'; end if;
    if v_line.amount = 0 then raise exception 'nothing was deducted: set this line aside'; end if;
    select coalesce(sum(c.remaining_balance), 0) into v_owed
      from public.hire_purchase_contracts c where c.customer_id = v_customer_id and c.status in ('active', 'defaulted');
    if v_line.amount > v_owed then
      -- A contract 0011 leaves alone can't take a payment by hand either, so don't send the
      -- admin there. Say whose money it is and what to do until the contract is put right.
      if exists (
        select 1 from public.hire_purchase_contracts c
         where c.customer_id = v_customer_id and c.status in ('active', 'defaulted') and c.sale_id is null
      ) then
        raise exception '%: a contract has lost its sale, so this line cannot be recorded by hand either. Set it aside until the contract is corrected.', v_name;
      end if;
      if exists (
        select 1 from public.hire_purchase_contracts c
         where c.customer_id = v_customer_id and c.status in ('active', 'defaulted')
           and c.remaining_balance <> (
             select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0)
               from public.hire_purchase_payments i where i.contract_id = c.contract_id)
      ) then
        raise exception '%: a contract''s balance does not match what its instalments still owe, so this line cannot be recorded by hand either. Set it aside until the contract is corrected.', v_name;
      end if;
      raise exception '% owes only % in all: set this line aside, and record what is owed by hand', v_name, public.ghs_text(v_owed);
    end if;
    insert into public.payroll_deductions as d (customer_id, deduction_month, amount, status, from_schedule)
    values (v_customer_id, v_report.deduction_month, 0, 'pending', true)
    on conflict (customer_id, deduction_month) where from_schedule do update set updated_at = now()
    returning d.deduction_id into v_deduction_id;
    -- What another report counts for this customer's month, or under this staff number, is
    -- the same money: it must not count as well.
    select sum(l.amount) filter (where l.state = 'paid'), array_agg(l.line_id),
           min(c.full_name) filter (where l.deduction_id <> v_deduction_id)
      into v_received, v_replaced, v_other
      from public.payroll_report_lines l
      join public.payroll_reports r using (report_id)
      join public.payroll_deductions d using (deduction_id)
      join public.customers c on c.customer_id = d.customer_id
     where r.deduction_month = v_report.deduction_month and l.report_id <> v_line.report_id and l.state in ('matched', 'paid')
       and (l.deduction_id = v_deduction_id or public.staff_key(l.staff_number) = public.staff_key(v_line.staff_number));
    if v_received is not null then
      raise exception '% was already received from another report of this month: set this line aside, and record a difference by hand',
        public.ghs_text(v_received);
    end if;
    if v_other is not null then
      raise exception 'staff number % already counts for % this month: set that line aside first', v_line.staff_number, v_other;
    end if;
    update public.payroll_report_lines l
       set state = 'set_aside', replaced = true, note = 'Replaced by another report of this month',
           decided_by = auth.uid(), decided_at = now()
     where l.line_id = any (v_replaced);
  end if;

  update public.payroll_report_lines l
     set state        = case when p_count_it then 'matched' else 'set_aside' end,
         customer_id  = v_customer_id,
         deduction_id = case when p_count_it then v_deduction_id else l.deduction_id end,
         replaced = false, note = v_note, decided_by = auth.uid(), decided_at = now()
   where l.line_id = p_line_id;
  select array_agg(x.line_id) into v_reopened
    from (select distinct unnest(array[v_line.deduction_id, v_deduction_id]) as deduction_id) m
   cross join lateral unnest(public.payroll_refresh_deduction(m.deduction_id)) as x (line_id)
   where m.deduction_id is not null;
  perform public.office_audit(case when p_count_it then 'payroll.line_counted' else 'payroll.line_set_aside' end,
    'payroll_report_line', p_line_id::text, jsonb_build_object(
      'month', v_report.deduction_month, 'staff_number', v_line.staff_number, 'amount', v_line.amount,
      'customer_id', v_customer_id, 'reason', v_line.reason, 'note', v_note, 'replaces', v_replaced,
      'reopened', v_reopened));
end;
$$;

-- The wrong file, or the wrong month. Only while none of it is recorded as received.
create function public.admin_discard_payroll_report(p_report_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_reason   text := trim(p_reason);
  v_month    text;
  v_reopened uuid[];
begin
  if not public.is_admin() then raise exception 'only an admin may discard a payroll report' using errcode = '42501'; end if;
  if v_reason is null or length(v_reason) < 3 then raise exception 'say why the report is discarded'; end if;
  perform public.payroll_lock();
  if exists (select 1 from public.payroll_report_lines l where l.report_id = p_report_id and l.state = 'paid') then
    raise exception 'money from this report is already recorded as received';
  end if;
  update public.payroll_reports r
     set discard_reason = v_reason, discarded_by = auth.uid(), discarded_at = now()
   where r.report_id = p_report_id and r.discarded_at is null
  returning r.deduction_month into v_month;
  if not found then raise exception 'report not found, or already discarded'; end if;
  update public.payroll_report_lines l set state = 'set_aside', replaced = false where l.report_id = p_report_id;
  select array_agg(x.line_id) into v_reopened
    from (select distinct l.deduction_id from public.payroll_report_lines l
           where l.report_id = p_report_id and l.deduction_id is not null) d
   cross join lateral unnest(public.payroll_refresh_deduction(d.deduction_id)) as x (line_id);
  perform public.office_audit('payroll.report_discarded', 'payroll_report', p_report_id::text,
    jsonb_build_object('month', v_month, 'reason', v_reason, 'reopened', v_reopened));
end;
$$;

-- The employer's money is in the bank. p_transfer_total is the whole transfer, as the bank
-- shows it: the same for every list it pays. The next list may need what is left of it, so
-- the answer says how much that is.
create function public.admin_mark_payroll_paid(
  p_request_id uuid, p_line_ids uuid[], p_received_on date, p_reference text, p_transfer_total bigint
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_reference  text := nullif(trim(p_reference), '');
  v_receipt    public.payroll_receipts%rowtype;
  v_lines      bigint;
  v_total      bigint;
  v_recorded   bigint;
  v_before     bigint;
  v_month      text;
  v_contracts  uuid[];
  v_owed       bigint;
  v_booked     bigint;
  v_no_sale    boolean;
  v_mismatch   boolean;
  l            record;
  part         record;
begin
  if not public.is_admin() then raise exception 'only an admin may record payroll money' using errcode = '42501'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  perform public.payroll_lock();

  select * into v_receipt from public.payroll_receipts r where r.request_id = p_request_id;
  if found then
    -- The transfer's whole amount may have been corrected since, so it isn't compared.
    if (v_receipt.received_on, v_receipt.reference) is distinct from (p_received_on, v_reference)
       or exists (select 1 from public.payroll_report_lines x
                   where (x.line_id = any (p_line_ids)) is distinct from (x.receipt_id = p_request_id)
                     and (x.line_id = any (p_line_ids) or x.receipt_id = p_request_id)) then
      raise exception 'this request already recorded other money';
    end if;
    return jsonb_build_object('lines', cardinality(p_line_ids), 'total', v_receipt.total,
      'left', v_receipt.transfer_total - public.payroll_transfer_recorded(v_reference));
  end if;

  if v_reference is null then raise exception 'enter the bank''s transaction number'; end if;
  if p_transfer_total is null then raise exception 'enter the whole amount of the bank transfer'; end if;
  select count(*), sum(x.amount), max(r.deduction_month) into v_lines, v_total, v_month
    from public.payroll_report_lines x join public.payroll_reports r using (report_id)
   where x.line_id = any (p_line_ids) and x.state = 'matched';
  if v_lines = 0 or v_lines <> cardinality(p_line_ids) then
    raise exception 'the list has changed: look at it again';
  end if;
  if p_received_on is null or p_received_on not between to_date(v_month, 'YYYY-MM') and public.shop_today() then
    raise exception 'the day it came in must be between the start of that month and today';
  end if;

  -- Contracts, then the transaction number, then the months: every function takes them in
  -- this order, and the activity log last, so nobody waits for someone who waits for them.
  -- A contract that somebody makes meanwhile isn't locked, so this money can't go to it.
  select array_agg(k.contract_id) into v_contracts from (
    select c.contract_id from public.hire_purchase_contracts c
     where c.customer_id in (select d.customer_id from public.payroll_report_lines x
                               join public.payroll_deductions d using (deduction_id) where x.line_id = any (p_line_ids))
     order by c.contract_id for update
  ) k;
  perform pg_advisory_xact_lock(hashtextextended('payment_reference:bank_transfer:' || upper(v_reference), 0));
  select r.transfer_total into v_before from public.payroll_receipts r where upper(r.reference) = upper(v_reference) limit 1;
  if v_before <> p_transfer_total then
    raise exception 'this transfer was recorded with % before: look at the bank, and correct that first if it was wrong',
      public.ghs_text(v_before);
  end if;
  v_recorded := public.payroll_transfer_recorded(v_reference);
  if v_recorded + v_total > p_transfer_total then
    raise exception 'these lines add up to %, but the transfer brought in % and % of it is already recorded',
      public.ghs_text(v_total), public.ghs_text(p_transfer_total), public.ghs_text(v_recorded);
  end if;
  insert into public.payroll_receipts (request_id, received_on, reference, total, transfer_total, recorded_by)
  values (p_request_id, p_received_on, v_reference, v_total, p_transfer_total, auth.uid());
  -- All months of these customers, because money can go on to older and later ones.
  perform 1 from public.payroll_deductions d
    where d.from_schedule and d.customer_id in (
      select m.customer_id from public.payroll_report_lines x join public.payroll_deductions m using (deduction_id)
       where x.line_id = any (p_line_ids))
    order by d.deduction_month, d.customer_id for update;

  for l in
    select x.line_id, x.amount, x.deduction_id, d.customer_id, c.full_name
      from public.payroll_report_lines x
      join public.payroll_deductions d using (deduction_id)
      join public.customers c on c.customer_id = d.customer_id
     where x.line_id = any (p_line_ids)
     order by x.staff_number, x.amount, x.line_id
  loop
    select coalesce(sum(c.remaining_balance), 0) into v_owed
      from public.hire_purchase_contracts c
     where c.customer_id = l.customer_id and c.contract_id = any (v_contracts) and c.status in ('active', 'defaulted');
    if l.amount > v_owed then
      -- A contract 0011 leaves alone can't take a payment by hand either, so don't send the
      -- admin there. Say whose money it is and what to do until the contract is put right.
      if exists (
        select 1 from public.hire_purchase_contracts c
         where c.customer_id = l.customer_id and c.contract_id = any (v_contracts)
           and c.status in ('active', 'defaulted') and c.sale_id is null
      ) then
        raise exception '%: % came in, but a contract has lost its sale, so nothing was put on it. Nothing was saved. Check the customer''s contracts first; set this line aside until the contract is corrected.',
          l.full_name, public.ghs_text(l.amount);
      end if;
      if exists (
        select 1 from public.hire_purchase_contracts c
         where c.customer_id = l.customer_id and c.contract_id = any (v_contracts)
           and c.status in ('active', 'defaulted')
           and c.remaining_balance <> (
             select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0)
               from public.hire_purchase_payments i where i.contract_id = c.contract_id)
      ) then
        raise exception '%: % came in, but a contract''s balance does not match what its instalments still owe, so nothing was put on it. Nothing was saved. Check the customer''s contracts first; set this line aside until the contract is corrected.',
          l.full_name, public.ghs_text(l.amount);
      end if;
      raise exception '%: % came in but only % is still owed. Set that line aside, and record what is owed by hand',
        l.full_name, public.ghs_text(l.amount), public.ghs_text(v_owed);
    end if;
    -- That month's instalments, then older ones, then the next ones. Someone with two
    -- contracts gets one payment on each.
    v_booked := 0;
    for part in
      select s.contract_id, sum(least(s.owed, greatest(l.amount - s.before, 0)))::bigint as amount
        from (
          select o.contract_id, o.owed, coalesce(sum(o.owed) over (
                   order by o.this_month desc, o.due_date, o.contract_id, o.installment_no
                   rows between unbounded preceding and 1 preceding), 0) as before
            from (
              select i.contract_id, i.due_date, i.installment_no, i.amount - i.paid_amount - i.waived_amount as owed,
                     coalesce(i.deduction_id = l.deduction_id, false) as this_month
                from public.hire_purchase_payments i join public.hire_purchase_contracts c using (contract_id)
               where c.customer_id = l.customer_id and c.contract_id = any (v_contracts)
                 and c.status in ('active', 'defaulted') and i.status = 'pending'
            ) o
        ) s
       group by s.contract_id
      having sum(least(s.owed, greatest(l.amount - s.before, 0))) > 0
       order by s.contract_id
    loop
      -- A contract whose balance and instalments disagree, or that has lost its sale, is
      -- left alone by 0011. Say whose money it is and what to do next, instead of 0011's
      -- bare message.
      select c.sale_id is null,
             c.remaining_balance <> (
               select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0)
                 from public.hire_purchase_payments i where i.contract_id = c.contract_id)
        into v_no_sale, v_mismatch
        from public.hire_purchase_contracts c where c.contract_id = part.contract_id;
      if v_no_sale then
        raise exception '%: % came in, but a contract has lost its sale, so nothing was put on it. Nothing was saved. Check the customer''s contracts first; set this line aside until the contract is corrected.',
          l.full_name, public.ghs_text(l.amount);
      end if;
      if v_mismatch then
        raise exception '%: % came in, but a contract''s balance does not match what its instalments still owe, so nothing was put on it. Nothing was saved. Check the customer''s contracts first; set this line aside until the contract is corrected.',
          l.full_name, public.ghs_text(l.amount);
      end if;
      perform public.hp_lock_contract(part.contract_id);
      perform public.hp_receive(part.contract_id, public.payroll_booking_id(l.line_id, part.contract_id),
        part.amount, 'payroll_deduction', v_reference, p_received_on, l.line_id);
      v_booked := v_booked + part.amount;
    end loop;
    -- A contract whose balance is larger than its unpaid instalments (0011 leaves such
    -- ones alone) would let the line through with part of it booked nowhere. Refuse it all.
    if v_booked <> l.amount then
      raise exception '%: % came in, but only % can be put on the instalments: a contract''s balance does not match what its instalments still owe. Nothing was saved. Check the customer''s contracts first; set this line aside until the contract is corrected.',
        l.full_name, public.ghs_text(l.amount), public.ghs_text(v_booked);
    end if;
    update public.payroll_report_lines x set state = 'paid', receipt_id = p_request_id where x.line_id = l.line_id;
    perform public.payroll_refresh_deduction(l.deduction_id);
  end loop;

  perform public.office_audit('payroll.money_received', 'payroll_receipt', p_request_id::text, jsonb_build_object(
    'lines', v_lines, 'total', v_total, 'received_on', p_received_on, 'reference', v_reference,
    'transfer_total', p_transfer_total));
  return jsonb_build_object('lines', v_lines, 'total', v_total, 'left', p_transfer_total - v_recorded - v_total);
end;
$$;

-- The whole amount of a transfer was typed wrong. p_from is the wrong amount, as the admin
-- saw it: if somebody corrected it meanwhile, this one is refused.
create function public.admin_correct_payroll_transfer(
  p_request_id uuid, p_reference text, p_from bigint, p_transfer_total bigint, p_reason text
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_reference text := trim(p_reference);
  v_reason    text := trim(p_reason);
  v_done      public.payroll_transfer_corrections%rowtype;
  v_receipt   public.payroll_receipts%rowtype;
  v_recorded  bigint;
begin
  if not public.is_admin() then raise exception 'only an admin may correct a bank transfer' using errcode = '42501'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  if v_reason is null or length(v_reason) < 3 then raise exception 'say why'; end if;
  perform pg_advisory_xact_lock(hashtextextended('payment_reference:bank_transfer:' || upper(v_reference), 0));
  select * into v_done from public.payroll_transfer_corrections c where c.request_id = p_request_id;
  if found then
    if (upper(v_done.reference), v_done.from_total, v_done.to_total, v_done.reason)
       is distinct from (upper(v_reference), p_from, p_transfer_total, v_reason) then
      raise exception 'this request already corrected a transfer with other figures';
    end if;
    return;
  end if;
  select * into v_receipt from public.payroll_receipts r where upper(r.reference) = upper(v_reference) limit 1;
  if not found then raise exception 'no payroll money has transaction number %', v_reference; end if;
  if v_receipt.transfer_total is distinct from p_from then
    raise exception 'this transfer is recorded with % now: look at it again', public.ghs_text(v_receipt.transfer_total);
  end if;
  if p_transfer_total = p_from then
    raise exception '% is already the amount of this transfer', public.ghs_text(p_from);
  end if;
  v_recorded := public.payroll_transfer_recorded(v_reference);
  if p_transfer_total is null or p_transfer_total < v_recorded then
    raise exception '% of this transfer is already recorded: enter the whole amount that the bank shows', public.ghs_text(v_recorded);
  end if;
  update public.payroll_receipts r set transfer_total = p_transfer_total where upper(r.reference) = upper(v_reference);
  insert into public.payroll_transfer_corrections (request_id, reference, from_total, to_total, reason, corrected_by)
  values (p_request_id, v_receipt.reference, p_from, p_transfer_total, v_reason, auth.uid());
  perform public.office_audit('payroll.transfer_corrected', 'payroll_receipt', v_receipt.request_id::text, jsonb_build_object(
    'reference', v_receipt.reference, 'from', p_from, 'to', p_transfer_total, 'reason', v_reason));
end;
$$;

-- ------------------------------------------------------------------
-- 6. What a manager can do
-- ------------------------------------------------------------------
create function public.office_note_payroll_line(p_line_id uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_note  text := trim(p_note);
  v_staff text;
begin
  if not public.is_manager() then raise exception 'only a manager or an admin may add a note' using errcode = '42501'; end if;
  if v_note is null or length(v_note) < 3 then raise exception 'write the note first'; end if;
  update public.payroll_report_lines l set note = v_note where l.line_id = p_line_id and l.state = 'review'
  returning l.staff_number into v_staff;
  if not found then raise exception 'only a line that waits for a decision takes a note'; end if;
  perform public.office_audit('payroll.line_noted', 'payroll_report_line', p_line_id::text,
    jsonb_build_object('staff_number', v_staff, 'note', v_note));
end;
$$;

-- ------------------------------------------------------------------
-- 7. Lists
-- ------------------------------------------------------------------
-- One line per customer per month. `due` is what its instalments still owe, however they
-- were paid. `received_amount` is what came off the salary for this month, also when some
-- of it paid other months. 'missing' means that a report came and nothing in it counts here.
-- A line waiting for a decision shows as 'review' first, even when the month already has money.
create view public.payroll_month_overview
with (security_invoker = true) as
select d.deduction_id, d.deduction_month, d.customer_id, c.staff_number, c.full_name, c.company,
       d.amount, o.due, d.received_amount,
       case
         -- A line imported before the month had a row of its own, or before its customer was
         -- known, has no deduction_id yet; it still waits on that customer's month.
         when exists (
           select 1 from public.payroll_report_lines l
             join public.payroll_reports r using (report_id)
            where l.state = 'review'
              and (l.deduction_id = d.deduction_id
                   or (l.deduction_id is null and r.deduction_month = d.deduction_month
                       and (l.customer_id = d.customer_id
                            -- the same key as staff_key(), written out: signed-in readers can't run it
                            or (l.customer_id is null
                                and nullif(ltrim(upper(regexp_replace(l.staff_number, '\s', '', 'g')), '0'), '')
                                  = nullif(ltrim(upper(regexp_replace(c.staff_number, '\s', '', 'g')), '0'), '')))))
         ) then 'review'
         when d.status in ('part_paid', 'paid') then d.status
         when d.status = 'processed' then 'matched'
         when o.due = 0 then 'nothing_due'
         when exists (select 1 from public.payroll_reports r
                       where r.deduction_month = d.deduction_month and r.discarded_at is null) then 'missing'
         else 'expected'
       end as state
  from public.payroll_deductions d
  left join public.customers c on c.customer_id = d.customer_id
 cross join lateral (
   select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0)::bigint as due
     from public.hire_purchase_payments i where i.deduction_id = d.deduction_id
 ) o
 where d.from_schedule;

-- The customer list used to add up what was still owed. It now shows what came in.
-- A row recorded by hand before 0012 stays history once that month's monthly row has money:
-- it was the same deduction, so it is not counted a second time. A row tied to a sale is
-- different: a contract's old row is money for all its instalments, and an ordinary sale
-- is another debt, so both are always counted.
create or replace view public.customer_purchase_summary
with (security_invoker = true) as
with sales_by_customer as (
  select customer_id,
    count(*) filter (where kind = 'sale') as total_purchases,
    coalesce(sum(total) filter (where kind = 'sale'), 0) as total_spent,
    max(created_at) as last_purchase_date
  from public.sales where customer_id is not null group by customer_id
), deductions_by_customer as (
  select d.customer_id,
    coalesce(sum(case when d.from_schedule
                       or d.sale_id is not null
                       or not exists (
                          select 1 from public.payroll_deductions m
                           where m.customer_id = d.customer_id and m.deduction_month = d.deduction_month
                             and m.from_schedule and m.received_amount > 0
                        )
                      then d.received_amount else 0 end), 0) as total_payroll_deductions
  from public.payroll_deductions d group by d.customer_id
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

-- ------------------------------------------------------------------
-- 8. Who may read and run what
-- ------------------------------------------------------------------
alter table public.payroll_reports              enable row level security;
alter table public.payroll_receipts             enable row level security;
alter table public.payroll_report_lines         enable row level security;
alter table public.payroll_transfer_corrections enable row level security;
create policy payroll_reports_manager_read on public.payroll_reports
  for select to authenticated using (public.is_manager());
create policy payroll_receipts_manager_read on public.payroll_receipts
  for select to authenticated using (public.is_manager());
create policy payroll_report_lines_manager_read on public.payroll_report_lines
  for select to authenticated using (public.is_manager());
create policy payroll_transfer_corrections_manager_read on public.payroll_transfer_corrections
  for select to authenticated using (public.is_manager());
grant select on public.payroll_reports, public.payroll_receipts, public.payroll_report_lines,
  public.payroll_transfer_corrections, public.payroll_month_overview to authenticated, service_role;
grant insert, update, delete on public.payroll_reports, public.payroll_receipts, public.payroll_report_lines,
  public.payroll_transfer_corrections to service_role;

-- The owner's decision: managers see hire purchase and payroll, cashiers see none of it.
create policy payroll_deductions_manager_read on public.payroll_deductions
  for select to authenticated using (public.is_manager());
create policy customers_manager_read on public.customers
  for select to authenticated using (public.is_manager());
create policy hp_contracts_manager_read on public.hire_purchase_contracts
  for select to authenticated using (public.is_manager());
create policy hp_payments_manager_read on public.hire_purchase_payments
  for select to authenticated using (public.is_manager());
create policy hp_receipts_manager_read on public.hire_purchase_receipts
  for select to authenticated using (public.is_manager());
create policy hp_allocations_manager_read on public.hire_purchase_allocations
  for select to authenticated using (public.is_manager());
create policy hp_reversals_manager_read on public.hire_purchase_reversals
  for select to authenticated using (public.is_manager());
create policy hp_settings_manager_read on public.hp_settings
  for select to authenticated using (public.is_manager());

-- The phone app's payroll form wrote these rows directly.
revoke insert, update on public.payroll_deductions from authenticated;

revoke execute on function
  public.is_manager(),
  public.payroll_schedule_instalment(),
  public.staff_key(text),
  public.payroll_lock(),
  public.payroll_booking_id(uuid, uuid),
  public.payroll_check_lines(text, jsonb),
  public.payroll_refresh_months(uuid[]),
  public.payroll_instalments_changed(),
  public.payroll_refresh_deduction(uuid),
  public.payroll_transfer_recorded(text),
  public.payroll_check_transfer(),
  public.hp_receive(uuid, uuid, bigint, text, text, date, uuid),
  public.admin_preview_payroll_report(text, jsonb),
  public.admin_import_payroll_report(uuid, text, text, jsonb),
  public.admin_resolve_payroll_line(uuid, boolean, text, uuid),
  public.admin_discard_payroll_report(uuid, text),
  public.admin_mark_payroll_paid(uuid, uuid[], date, text, bigint),
  public.admin_correct_payroll_transfer(uuid, text, bigint, bigint, text),
  public.office_note_payroll_line(uuid, text)
from public, anon, authenticated, service_role;

grant execute on function
  public.is_manager(),
  public.admin_preview_payroll_report(text, jsonb),
  public.admin_import_payroll_report(uuid, text, text, jsonb),
  public.admin_resolve_payroll_line(uuid, boolean, text, uuid),
  public.admin_discard_payroll_report(uuid, text),
  public.admin_mark_payroll_paid(uuid, uuid[], date, text, bigint),
  public.admin_correct_payroll_transfer(uuid, text, bigint, bigint, text),
  public.office_note_payroll_line(uuid, text)
to authenticated;
