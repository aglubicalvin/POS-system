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
--   - importing the same report again changes nothing. New or changed lines in a later
--     report of the same month go to the review list;
--   - money counts as received only when an admin marks matched lines as paid, with the
--     day it came in and the bank's transaction number;
--   - what came in is what is recorded. It pays that month's instalments first, then
--     older ones, then the next ones. What is missing stays on the month it was due.
--
-- Managers read all of this and can add a note to a line. Only admins import, decide
-- and mark as paid. The phone app's own payroll form is closed: it changed rows
-- directly, with nothing in the activity log.
--
-- Older contracts get monthly rows too, for what their instalments still owe: 0011
-- closed the single row they had. Rows added by hand stay as they are.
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
  add column from_schedule   boolean not null default false,
  add column received_amount bigint  not null default 0 check (received_amount >= 0);

create unique index payroll_deductions_customer_month_key
  on public.payroll_deductions (customer_id, deduction_month) where from_schedule;

alter table public.hire_purchase_payments
  add column deduction_id uuid references public.payroll_deductions (deduction_id);
create index hire_purchase_payments_deduction_idx on public.hire_purchase_payments (deduction_id);

update public.payroll_deductions set received_amount = amount where status = 'paid';

with months as (
  insert into public.payroll_deductions (customer_id, deduction_month, amount, status, from_schedule)
  select c.customer_id, to_char(i.due_date, 'YYYY-MM'), sum(i.amount), 'pending', true
    from public.hire_purchase_payments i join public.hire_purchase_contracts c using (contract_id)
   where i.status = 'pending'
   group by 1, 2
  returning deduction_id, customer_id, deduction_month
)
update public.hire_purchase_payments i
   set deduction_id = m.deduction_id
  from months m join public.hire_purchase_contracts c using (customer_id)
 where i.contract_id = c.contract_id and i.status = 'pending' and to_char(i.due_date, 'YYYY-MM') = m.deduction_month;

-- Every instalment written from now on finds its month by itself.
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
  for each row execute function public.payroll_schedule_instalment();

-- ------------------------------------------------------------------
-- 3. The employer's reports
-- ------------------------------------------------------------------
create table public.payroll_reports (
  report_id       uuid primary key default gen_random_uuid(),
  request_id      uuid not null unique,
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

-- One row each time money from the employer is marked as received.
create table public.payroll_receipts (
  request_id  uuid primary key,
  received_on date not null,
  reference   text not null,
  total       bigint not null check (total > 0),
  recorded_by uuid not null references public.profiles (id),
  recorded_at timestamptz not null default now()
);

create table public.payroll_report_lines (
  line_id      uuid primary key default gen_random_uuid(),
  report_id    uuid not null references public.payroll_reports (report_id),
  staff_number text not null,
  full_name    text,
  amount       bigint not null check (amount >= 0),
  -- 2 for the second line of the same staff number, the smallest amount first.
  occurrence   integer not null check (occurrence > 0),
  customer_id  uuid references public.customers (customer_id),
  deduction_id uuid references public.payroll_deductions (deduction_id),
  state        text not null check (state in ('review', 'matched', 'paid', 'set_aside')),
  reason       text,
  note         text,
  decided_by   uuid references public.profiles (id),
  decided_at   timestamptz,
  receipt_id   uuid references public.payroll_receipts (request_id),
  check (state in ('review', 'set_aside') or (deduction_id is not null and amount > 0)),
  check ((state = 'paid') = (receipt_id is not null))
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

-- What each line of a report is, before anything is saved. The preview and the
-- import both ask here, so they can't differ.
create function public.payroll_check_lines(p_month text, p_lines jsonb)
returns table (
  staff_number text, full_name text, amount bigint, occurrence integer, already boolean,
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
  ), numbered as (
    select g.*, (row_number() over (partition by g.key order by g.amount, g.n))::integer as occurrence,
           count(*) over (partition by g.key) as times
      from given g
  ), earlier as (
    select distinct on (public.staff_key(x.staff_number), x.occurrence)
           public.staff_key(x.staff_number) as key, x.occurrence, x.amount
      from public.payroll_report_lines x join public.payroll_reports r using (report_id)
     where r.deduction_month = p_month and r.discarded_at is null
     order by 1, 2, r.imported_at desc
  ), people as (
    select public.staff_key(c.staff_number) as key, count(*) as found, min(c.customer_id::text)::uuid as customer_id
      from public.customers c where c.staff_number is not null group by 1
  )
  select n.staff_number, n.full_name, n.amount, n.occurrence, e.amount is not distinct from n.amount,
         case when p.found = 1 then p.customer_id end, d.deduction_id, o.due,
         case when why.reason is null then 'matched' else 'review' end, why.reason
    from numbered n
    left join earlier e on e.key = n.key and e.occurrence = n.occurrence
    left join people p on p.key = n.key
    left join public.payroll_deductions d
      on p.found = 1 and d.customer_id = p.customer_id and d.deduction_month = p_month and d.from_schedule
   cross join lateral (
     select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0)::bigint as due
       from public.hire_purchase_payments i where i.deduction_id = d.deduction_id
   ) o
   cross join lateral (
     select case
       when p.found is null then 'no customer has this staff number'
       when p.found > 1 then 'more than one customer has this staff number'
       when n.times > 1 then 'this staff number is in the report ' || n.times || ' times'
       when e.amount is not null then 'an earlier report of this month said ' || public.ghs_text(e.amount)
       when exists (select 1 from earlier) then 'new in a later report of this month'
       when n.amount = 0 then 'nothing was deducted'
       when o.due = 0 then 'nothing is due from this customer this month'
       when o.due <> n.amount then public.ghs_text(o.due) || ' is due this month'
     end as reason
   ) why
   order by n.n;
end;
$$;

-- A month's status and what came in for it, from its report lines.
create function public.payroll_refresh_deduction(p_deduction_id uuid) returns void
language sql set search_path = '' as $$
  update public.payroll_deductions d
     set received_amount = x.received,
         status       = case when x.waiting then 'processed' when x.received > 0 then 'paid' else 'pending' end,
         processed_at = case when x.waiting or x.received > 0 then coalesce(d.processed_at, now()) end,
         updated_at   = now()
    from (
      select coalesce(sum(l.amount) filter (where l.state = 'paid'), 0) as received,
             coalesce(bool_or(l.state = 'matched'), false) as waiting
        from public.payroll_report_lines l where l.deduction_id = p_deduction_id
    ) x
   where d.deduction_id = p_deduction_id;
$$;

-- What 0011 made, plus the month a payroll payment is for: its instalments are paid
-- before older ones.
drop function public.hp_receive(uuid, uuid, bigint, text, text, date);
create function public.hp_receive(
  p_contract_id uuid, p_request_id uuid, p_amount bigint, p_method text, p_reference text, p_received_on date,
  p_deduction_id uuid default null
) returns text
language plpgsql set search_path = '' as $$
declare
  v_payment_id text := gen_random_uuid()::text;
  v_sale_id    text;
  v_balance    bigint;
  v_left       bigint := p_amount;
  v_take       bigint;
  i            record;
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

  for i in
    select p.hp_payment_id, p.amount - p.paid_amount - p.waived_amount as owed
      from public.hire_purchase_payments p
     where p.contract_id = p_contract_id and p.status = 'pending'
     order by coalesce(p.deduction_id = p_deduction_id, false) desc, p.due_date, p.installment_no
  loop
    exit when v_left = 0;
    v_take := least(v_left, i.owed);
    update public.hire_purchase_payments p
       set paid_amount = p.paid_amount + v_take,
           status      = case when v_take = i.owed then 'paid' else 'pending' end,
           paid_at     = case when v_take = i.owed then now() end,
           updated_at  = now()
     where p.hp_payment_id = i.hp_payment_id;
    insert into public.hire_purchase_allocations (payment_id, hp_payment_id, amount)
    values (v_payment_id, i.hp_payment_id, v_take);
    v_left := v_left - v_take;
  end loop;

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
  v_report_id uuid;
  v_answer    jsonb;
begin
  if not public.is_admin() then raise exception 'only an admin may import a payroll report' using errcode = '42501'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  perform public.payroll_lock();
  -- A request sent twice finds all its lines already there.
  if exists (select 1 from public.payroll_reports r where r.request_id = p_request_id)
     and exists (select 1 from public.payroll_check_lines(p_month, p_lines) c where not c.already) then
    raise exception 'this request already imported a different report';
  end if;

  -- One statement, so the check can't see the report it is about to save.
  with checked as materialized (
    select * from public.payroll_check_lines(p_month, p_lines)
  ), report as (
    insert into public.payroll_reports (request_id, deduction_month, file_name, imported_by)
    select p_request_id, p_month, nullif(trim(p_file_name), ''), auth.uid()
     where exists (select 1 from checked where not already)
    returning report_id
  ), saved as (
    insert into public.payroll_report_lines (
      report_id, staff_number, full_name, amount, occurrence, customer_id, deduction_id, state, reason
    )
    select r.report_id, c.staff_number, c.full_name, c.amount, c.occurrence, c.customer_id, c.deduction_id, c.state, c.reason
      from checked c cross join report r where not c.already
  )
  select (select r.report_id from report r), jsonb_build_object(
           'already',        count(*) filter (where c.already),
           'matched',        count(*) filter (where not c.already and c.state = 'matched'),
           'matched_amount', coalesce(sum(c.amount) filter (where not c.already and c.state = 'matched'), 0),
           'review',         count(*) filter (where not c.already and c.state = 'review'))
    into v_report_id, v_answer
    from checked c;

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
-- Both need a reason. Counting it moves no money either: that is the next step.
create function public.admin_resolve_payroll_line(
  p_line_id uuid, p_count_it boolean, p_note text, p_customer_id uuid default null
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_line         public.payroll_report_lines%rowtype;
  v_report       public.payroll_reports%rowtype;
  v_note         text;
  v_customer_id  uuid;
  v_deduction_id uuid;
  v_owed         bigint;
  v_earlier      record;
begin
  if not public.is_admin() then raise exception 'only an admin may decide about a payroll line' using errcode = '42501'; end if;
  perform public.payroll_lock();
  select * into v_line from public.payroll_report_lines l where l.line_id = p_line_id;
  if not found then raise exception 'line not found'; end if;
  select * into v_report from public.payroll_reports r where r.report_id = v_line.report_id;
  if v_report.discarded_at is not null then raise exception 'this report was discarded'; end if;
  if v_line.state = 'paid' then raise exception 'this line is already recorded as received'; end if;
  v_note := coalesce(nullif(trim(p_note), ''), v_line.note);
  if v_note is null or length(v_note) < 3 then raise exception 'say why'; end if;
  v_customer_id := coalesce(p_customer_id, v_line.customer_id);

  if p_count_it then
    if v_customer_id is null then raise exception 'choose the customer first'; end if;
    if not exists (select 1 from public.customers c where c.customer_id = v_customer_id) then raise exception 'customer not found'; end if;
    if v_line.amount = 0 then raise exception 'nothing was deducted: set this line aside'; end if;
    select coalesce(sum(c.remaining_balance), 0) into v_owed
      from public.hire_purchase_contracts c where c.customer_id = v_customer_id and c.status in ('active', 'defaulted');
    if v_line.amount > v_owed then
      raise exception 'this customer owes only % in all: set this line aside, and record what is owed by hand', public.ghs_text(v_owed);
    end if;
    -- The same line in another report of this month must not count as well.
    for v_earlier in
      select l.line_id, l.state, l.amount, l.deduction_id
        from public.payroll_report_lines l join public.payroll_reports r using (report_id)
       where r.deduction_month = v_report.deduction_month and r.discarded_at is null and l.report_id <> v_line.report_id
         and public.staff_key(l.staff_number) = public.staff_key(v_line.staff_number)
         and l.occurrence = v_line.occurrence and l.state in ('matched', 'paid')
    loop
      if v_earlier.state = 'paid' then
        raise exception '% was already received for this line: set it aside, and record a difference by hand', public.ghs_text(v_earlier.amount);
      end if;
      update public.payroll_report_lines l
         set state = 'set_aside', note = 'Replaced by another report of this month', decided_by = auth.uid(), decided_at = now()
       where l.line_id = v_earlier.line_id;
      perform public.payroll_refresh_deduction(v_earlier.deduction_id);
    end loop;
    insert into public.payroll_deductions as d (customer_id, deduction_month, amount, status, from_schedule)
    values (v_customer_id, v_report.deduction_month, 0, 'pending', true)
    on conflict (customer_id, deduction_month) where from_schedule do update set updated_at = now()
    returning d.deduction_id into v_deduction_id;
  end if;

  update public.payroll_report_lines l
     set state        = case when p_count_it then 'matched' else 'set_aside' end,
         customer_id  = v_customer_id,
         deduction_id = case when p_count_it then v_deduction_id else l.deduction_id end,
         note = v_note, decided_by = auth.uid(), decided_at = now()
   where l.line_id = p_line_id;
  perform public.payroll_refresh_deduction(d) from unnest(array[v_line.deduction_id, v_deduction_id]) d where d is not null;
  perform public.office_audit(case when p_count_it then 'payroll.line_counted' else 'payroll.line_set_aside' end,
    'payroll_report_line', p_line_id::text, jsonb_build_object(
      'month', v_report.deduction_month, 'staff_number', v_line.staff_number, 'amount', v_line.amount,
      'customer_id', v_customer_id, 'reason', v_line.reason, 'note', v_note));
end;
$$;

-- The wrong file, or the wrong month. Only while none of it is recorded as received.
create function public.admin_discard_payroll_report(p_report_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := trim(p_reason);
  v_month  text;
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
  update public.payroll_report_lines l set state = 'set_aside' where l.report_id = p_report_id;
  perform public.payroll_refresh_deduction(d.deduction_id)
     from (select distinct l.deduction_id from public.payroll_report_lines l
            where l.report_id = p_report_id and l.deduction_id is not null) d;
  perform public.office_audit('payroll.report_discarded', 'payroll_report', p_report_id::text,
    jsonb_build_object('month', v_month, 'reason', v_reason));
end;
$$;

-- The employer's money is in the bank. p_expected_total is the sum the admin saw.
create function public.admin_mark_payroll_paid(
  p_request_id uuid, p_line_ids uuid[], p_received_on date, p_reference text, p_expected_total bigint
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_reference  text := nullif(trim(p_reference), '');
  v_receipt    public.payroll_receipts%rowtype;
  v_lines      bigint;
  v_total      bigint;
  v_month      text;
  v_owed       bigint;
  v_payment_id text;
  l            record;
  part         record;
begin
  if not public.is_admin() then raise exception 'only an admin may record payroll money' using errcode = '42501'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  perform public.payroll_lock();

  select * into v_receipt from public.payroll_receipts r where r.request_id = p_request_id;
  if found then
    if (v_receipt.received_on, v_receipt.reference, v_receipt.total) is distinct from (p_received_on, v_reference, p_expected_total)
       or exists (select 1 from public.payroll_report_lines x
                   where (x.line_id = any (p_line_ids)) is distinct from (x.receipt_id = p_request_id)
                     and (x.line_id = any (p_line_ids) or x.receipt_id = p_request_id)) then
      raise exception 'this request already recorded other money';
    end if;
    return jsonb_build_object('lines', cardinality(p_line_ids), 'total', v_receipt.total);
  end if;

  if v_reference is null then raise exception 'enter the bank''s transaction number'; end if;
  select count(*), sum(x.amount), max(r.deduction_month) into v_lines, v_total, v_month
    from public.payroll_report_lines x join public.payroll_reports r using (report_id)
   where x.line_id = any (p_line_ids) and x.state = 'matched';
  if v_lines = 0 or v_lines <> cardinality(p_line_ids) then
    raise exception 'the list has changed: look at it again';
  end if;
  if v_total is distinct from p_expected_total then
    raise exception 'these lines add up to %, not %', public.ghs_text(v_total), public.ghs_text(p_expected_total);
  end if;
  if p_received_on is null or p_received_on not between to_date(v_month, 'YYYY-MM') and public.shop_today() then
    raise exception 'the day it came in must be between the start of that month and today';
  end if;
  insert into public.payroll_receipts (request_id, received_on, reference, total, recorded_by)
  values (p_request_id, p_received_on, v_reference, v_total, auth.uid());

  -- Contracts and months first, each in one order, so this never waits for someone who
  -- is waiting for the activity log.
  perform 1 from public.hire_purchase_contracts c
    where c.customer_id in (select d.customer_id from public.payroll_report_lines x
                              join public.payroll_deductions d using (deduction_id) where x.line_id = any (p_line_ids))
    order by c.contract_id for update;
  perform 1 from public.payroll_deductions d
    where d.deduction_id in (select x.deduction_id from public.payroll_report_lines x where x.line_id = any (p_line_ids))
    order by d.deduction_month, d.customer_id for update;

  for l in
    select x.line_id, x.amount, x.deduction_id, d.customer_id, c.full_name
      from public.payroll_report_lines x
      join public.payroll_deductions d using (deduction_id)
      join public.customers c on c.customer_id = d.customer_id
     where x.line_id = any (p_line_ids)
     order by x.staff_number, x.occurrence, x.line_id
  loop
    select coalesce(sum(c.remaining_balance), 0) into v_owed
      from public.hire_purchase_contracts c where c.customer_id = l.customer_id and c.status in ('active', 'defaulted');
    if l.amount > v_owed then
      raise exception '%: % came in but only % is still owed. Set that line aside, and record what is owed by hand',
        l.full_name, public.ghs_text(l.amount), public.ghs_text(v_owed);
    end if;
    -- That month's instalments, then older ones, then the next ones. Someone with two
    -- contracts gets one payment on each.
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
               where c.customer_id = l.customer_id and c.status in ('active', 'defaulted') and i.status = 'pending'
            ) o
        ) s
       group by s.contract_id
      having sum(least(s.owed, greatest(l.amount - s.before, 0))) > 0
       order by s.contract_id
    loop
      perform public.hp_lock_contract(part.contract_id);
      -- The ID comes from the line, so one line can never be booked twice.
      v_payment_id := public.hp_receive(part.contract_id, md5(l.line_id::text || part.contract_id::text)::uuid,
        part.amount, 'payroll_deduction', v_reference, p_received_on, l.deduction_id);
      update public.hire_purchase_receipts r set payroll_line_id = l.line_id where r.payment_id = v_payment_id;
    end loop;
    update public.payroll_report_lines x set state = 'paid', receipt_id = p_request_id where x.line_id = l.line_id;
    perform public.payroll_refresh_deduction(l.deduction_id);
  end loop;

  perform public.office_audit('payroll.money_received', 'payroll_receipt', p_request_id::text, jsonb_build_object(
    'lines', v_lines, 'total', v_total, 'received_on', p_received_on, 'reference', v_reference));
  return jsonb_build_object('lines', v_lines, 'total', v_total);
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
-- One line per customer per month. `due` is what its instalments still owe, however
-- they were paid. 'missing' means that a report came and nothing in it counts here.
create view public.payroll_month_overview
with (security_invoker = true) as
select d.deduction_id, d.deduction_month, d.customer_id, c.staff_number, c.full_name, c.company,
       d.amount, o.due, d.received_amount,
       case
         when d.status = 'processed' then 'matched'
         when exists (select 1 from public.payroll_report_lines l where l.deduction_id = d.deduction_id and l.state = 'review') then 'review'
         when d.received_amount > 0 and o.due > 0 then 'part_received'
         when d.received_amount > 0 then 'received'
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
create or replace view public.customer_purchase_summary
with (security_invoker = true) as
with sales_by_customer as (
  select customer_id,
    count(*) filter (where kind = 'sale') as total_purchases,
    coalesce(sum(total) filter (where kind = 'sale'), 0) as total_spent,
    max(created_at) as last_purchase_date
  from public.sales where customer_id is not null group by customer_id
), deductions_by_customer as (
  select customer_id, coalesce(sum(received_amount), 0) as total_payroll_deductions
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

-- ------------------------------------------------------------------
-- 8. Who may read and run what
-- ------------------------------------------------------------------
alter table public.payroll_reports      enable row level security;
alter table public.payroll_receipts     enable row level security;
alter table public.payroll_report_lines enable row level security;
create policy payroll_reports_manager_read on public.payroll_reports
  for select to authenticated using (public.is_manager());
create policy payroll_receipts_manager_read on public.payroll_receipts
  for select to authenticated using (public.is_manager());
create policy payroll_report_lines_manager_read on public.payroll_report_lines
  for select to authenticated using (public.is_manager());
grant select on public.payroll_reports, public.payroll_receipts, public.payroll_report_lines,
  public.payroll_month_overview to authenticated, service_role;
grant insert, update, delete on public.payroll_reports, public.payroll_receipts, public.payroll_report_lines to service_role;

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
create policy hp_settings_manager_read on public.hp_settings
  for select to authenticated using (public.is_manager());

-- The phone app's payroll form wrote these rows directly.
revoke insert, update on public.payroll_deductions from authenticated;

revoke execute on function
  public.is_manager(),
  public.payroll_schedule_instalment(),
  public.staff_key(text),
  public.payroll_lock(),
  public.payroll_check_lines(text, jsonb),
  public.payroll_refresh_deduction(uuid),
  public.hp_receive(uuid, uuid, bigint, text, text, date, uuid),
  public.admin_preview_payroll_report(text, jsonb),
  public.admin_import_payroll_report(uuid, text, text, jsonb),
  public.admin_resolve_payroll_line(uuid, boolean, text, uuid),
  public.admin_discard_payroll_report(uuid, text),
  public.admin_mark_payroll_paid(uuid, uuid[], date, text, bigint),
  public.office_note_payroll_line(uuid, text)
from public, anon, authenticated, service_role;

grant execute on function
  public.is_manager(),
  public.admin_preview_payroll_report(text, jsonb),
  public.admin_import_payroll_report(uuid, text, text, jsonb),
  public.admin_resolve_payroll_line(uuid, boolean, text, uuid),
  public.admin_discard_payroll_report(uuid, text),
  public.admin_mark_payroll_paid(uuid, uuid[], date, text, bigint),
  public.office_note_payroll_line(uuid, text)
to authenticated;
