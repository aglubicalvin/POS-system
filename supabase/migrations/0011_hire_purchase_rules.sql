-- 0011_hire_purchase_rules.sql
-- Hire purchase as the owner decided on 22 December 2026: interest, part
-- payments, late payment, waiving, and a record of who did what.
--
-- The rules:
--   interest = unit price x quantity x monthly rate x months, rounded once, half
--              away from zero. The rate is saved on the contract, so changing it
--              later never touches a contract that already exists;
--   tax      = on the price only, never on the interest;
--   total    = price + tax + interest, and financed = total - deposit;
--   schedule = equal monthly instalments; the last takes the leftover pesewas;
--   late     = judged by the oldest instalment that is not fully paid or waived:
--              a warning one calendar month after its due date, defaulted after
--              two. Paying enough brings the contract back to active.
--
-- The database works out every figure itself. A page sends what the admin chose
-- and the total it showed, and the contract is refused if the two differ.
--
-- Money received has one home, `payments`. hire_purchase_receipts adds who
-- recorded a payment, the day it came in and the contract it is for;
-- hire_purchase_allocations says which instalments it paid. Waived amounts are
-- kept apart, so they are never counted as received. An admin records money after
-- seeing it arrive, so that record is its confirmation, MoMo, card and bank money
-- included, as a manager's check is at the till. Those three need their transaction number.
--
-- Money that never came, or was typed in wrongly, is taken back with a reversal: a row in
-- hire_purchase_reversals next to the payment, which stays as it was written. A reversed
-- payment counts nowhere, so whatever adds up `payments` leaves out what is in there.
--
-- Contracts that already exist keep their figures, with a rate and interest of 0,
-- and what they were paid before is listed with the rest. Open payroll deductions
-- on their sales are closed, the one for the whole balance above all, each with a line
-- in the log: 0012 makes one per month. The two functions the phone app used refuse
-- from now on: they know no interest.
--
-- Apply order: after 0010. Rollback: 0011_hire_purchase_rules.rollback.sql.

-- ------------------------------------------------------------------
-- 1. Tables
-- ------------------------------------------------------------------
create table public.hp_settings (
  only_row        boolean primary key default true check (only_row),
  monthly_rate_bp integer not null check (monthly_rate_bp between 0 and 10000),
  updated_by      uuid not null references public.profiles (id),
  updated_at      timestamptz not null default now()
);

alter table public.hire_purchase_contracts
  add column request_id      uuid unique,
  add column item_name       text,
  add column brand           text,
  add column monthly_rate_bp integer not null default 0 check (monthly_rate_bp between 0 and 10000),
  add column tax_amount      bigint  not null default 0 check (tax_amount >= 0),
  add column interest_amount bigint  not null default 0 check (interest_amount >= 0),
  add column created_by      uuid references public.profiles (id);

update public.hire_purchase_contracts c
   set tax_amount = c.total_amount - c.retail_price * c.quantity,
       item_name  = p.name
  from public.products p
 where p.product_id = c.product_id;

alter table public.hire_purchase_contracts
  add constraint hire_purchase_contracts_total_check
  check (total_amount = retail_price * quantity + tax_amount + interest_amount);

-- An instalment can now be paid in parts, and what is waived is kept apart.
alter table public.hire_purchase_payments
  add column installment_no   integer,
  add column paid_amount      bigint not null default 0 check (paid_amount >= 0),
  add column waived_amount    bigint not null default 0 check (waived_amount >= 0),
  add column waived_reason    text,
  add column waived_by        uuid references public.profiles (id),
  add column waived_at        timestamptz,
  add column waive_request_id uuid unique;

update public.hire_purchase_payments i
   set installment_no = numbered.installment_no,
       paid_amount    = case when i.status = 'paid'   then i.amount else 0 end,
       waived_amount  = case when i.status = 'waived' then i.amount else 0 end,
       waived_reason  = case when i.status = 'waived' then 'Waived before migration 0011' end,
       status         = case when i.status = 'overdue' then 'pending' else i.status end
  from (
    select hp_payment_id,
           row_number() over (partition by contract_id order by due_date, created_at, hp_payment_id) as installment_no
      from public.hire_purchase_payments
  ) numbered
 where numbered.hp_payment_id = i.hp_payment_id;

alter table public.hire_purchase_payments
  alter column installment_no set not null,
  add constraint hire_purchase_payments_number_key unique (contract_id, installment_no),
  add constraint hire_purchase_payments_settled_check check (paid_amount + waived_amount <= amount),
  add constraint hire_purchase_payments_reason_check check ((waived_amount > 0) = (waived_reason is not null)),
  -- The status always says what the amounts say. "Late" is worked out from the
  -- date, so 'overdue' is no longer stored.
  add constraint hire_purchase_payments_state_check check (
    status = case when paid_amount + waived_amount < amount then 'pending'
                  when waived_amount > 0 then 'waived'
                  else 'paid' end
  );

alter table public.payments
  drop constraint payments_method_check,
  add constraint payments_method_check
  check (method in ('cash', 'mobile_money', 'card', 'credit', 'bank_transfer'));

create table public.hire_purchase_receipts (
  payment_id  text primary key references public.payments (payment_id),
  contract_id uuid not null references public.hire_purchase_contracts (contract_id),
  request_id  uuid not null unique,
  received_on date not null,
  recorded_by uuid references public.profiles (id), -- null for money from before this migration
  recorded_at timestamptz not null default clock_timestamp() -- not now(), which is before it waited for the contract
);
create index hire_purchase_receipts_contract_idx on public.hire_purchase_receipts (contract_id, received_on);

create table public.hire_purchase_allocations (
  payment_id    text not null references public.hire_purchase_receipts (payment_id),
  hp_payment_id uuid not null references public.hire_purchase_payments (hp_payment_id),
  amount        bigint not null check (amount > 0),
  primary key (payment_id, hp_payment_id)
);
create index hire_purchase_allocations_installment_idx on public.hire_purchase_allocations (hp_payment_id);

-- One row per payment at most, so nothing is reversed twice.
create table public.hire_purchase_reversals (
  payment_id  text primary key references public.hire_purchase_receipts (payment_id),
  request_id  uuid not null unique,
  amount      bigint not null check (amount > 0),
  was_deposit boolean not null,
  reason      text not null,
  reversed_by uuid not null references public.profiles (id),
  reversed_at timestamptz not null default now()
);

-- What older contracts were paid before. The old functions didn't note by whom.
insert into public.hire_purchase_receipts (payment_id, contract_id, request_id, received_on, recorded_at)
select p.payment_id, old.contract_id, gen_random_uuid(), (p.created_at at time zone 'Africa/Accra')::date, p.created_at
  from (
    select c.contract_id, 'hp-deposit:' || c.contract_id::text as key from public.hire_purchase_contracts c
    union all
    select i.contract_id, 'hp-installment:' || i.hp_payment_id::text from public.hire_purchase_payments i
  ) old
  join public.payments p on p.idempotency_key = old.key;
insert into public.hire_purchase_allocations (payment_id, hp_payment_id, amount)
select p.payment_id, i.hp_payment_id, p.amount
  from public.hire_purchase_payments i
  join public.payments p on p.idempotency_key = 'hp-installment:' || i.hp_payment_id::text;

-- Admins read them. Nobody signed in writes them: only the functions below do.
alter table public.hp_settings               enable row level security;
alter table public.hire_purchase_receipts    enable row level security;
alter table public.hire_purchase_allocations enable row level security;
alter table public.hire_purchase_reversals   enable row level security;
create policy hp_settings_admin_read on public.hp_settings
  for select to authenticated using (public.is_admin());
create policy hire_purchase_receipts_admin_read on public.hire_purchase_receipts
  for select to authenticated using (public.is_admin());
create policy hire_purchase_allocations_admin_read on public.hire_purchase_allocations
  for select to authenticated using (public.is_admin());
create policy hire_purchase_reversals_admin_read on public.hire_purchase_reversals
  for select to authenticated using (public.is_admin());
grant select on public.hp_settings, public.hire_purchase_receipts, public.hire_purchase_allocations,
  public.hire_purchase_reversals to authenticated;
grant select, insert, update, delete on public.hp_settings, public.hire_purchase_receipts,
  public.hire_purchase_allocations, public.hire_purchase_reversals to service_role;

-- ------------------------------------------------------------------
-- 2. The arithmetic, in one place
-- ------------------------------------------------------------------
-- Numeric all the way, so nothing overflows; x is a whole number of pesewas
-- times basis points, so div(x + 5000, 10000) rounds half away from zero exactly.
create function public.hp_amounts(
  p_unit_price bigint, p_quantity bigint, p_tax_rate_bp bigint, p_monthly_rate_bp integer,
  p_months integer, p_deposit bigint,
  out price bigint, out tax bigint, out interest bigint, out total bigint, out financed bigint
)
language plpgsql immutable set search_path = '' as $$
declare
  v_price    numeric;
  v_tax      numeric;
  v_interest numeric;
begin
  if p_quantity is null or p_quantity < 1 then raise exception 'the quantity must be 1 or more'; end if;
  if p_months is null or p_months not between 1 and 60 then raise exception 'choose between 1 and 60 months'; end if;
  if p_deposit is null or p_deposit < 0 then raise exception 'the deposit cannot be negative'; end if;
  v_price    := p_unit_price::numeric * p_quantity;
  v_tax      := div(v_price * p_tax_rate_bp + 5000, 10000);
  v_interest := div(v_price * p_monthly_rate_bp * p_months + 5000, 10000);
  -- The largest whole number a web page can hold exactly.
  if v_price + v_tax + v_interest > 9007199254740991 then raise exception 'the total is too large'; end if;
  price := v_price; tax := v_tax; interest := v_interest;
  total := price + tax + interest;
  if p_deposit > total then raise exception 'the deposit cannot be more than the total'; end if;
  financed := total - p_deposit;
end;
$$;

-- Due dates are counted from the start each time: 31 January, 28 February,
-- 31 March. An instalment of 0 is left out (5 pesewas over 12 months is one row).
create function public.hp_schedule(p_financed bigint, p_months integer, p_start_date date)
returns table (installment_no integer, due_date date, amount bigint)
language sql immutable set search_path = '' as $$
  select s.n, (p_start_date + make_interval(months => s.n))::date, s.amount
    from (
      select n, case when n < p_months then p_financed / p_months
                     else p_financed - (p_financed / p_months) * (p_months - 1) end as amount
        from generate_series(1, p_months) as n
    ) s
   where s.amount > 0
   order by s.n;
$$;

create function public.shop_today() returns date
language sql stable set search_path = '' as $$
  select (now() at time zone 'Africa/Accra')::date;
$$;

-- Due 15 January: a warning from 15 February, defaulted from 15 March.
-- Due 31 January: a warning from 28 February, defaulted from 31 March.
create function public.hp_late_state(p_oldest_unpaid_due date, p_today date) returns text
language sql immutable set search_path = '' as $$
  select case
    when p_today >= (p_oldest_unpaid_due + interval '2 months')::date then 'defaulted'
    when p_today >= (p_oldest_unpaid_due + interval '1 month')::date then 'warning'
    else 'ok'
  end;
$$;

create function public.ghs_text(p_pesewas bigint) returns text
language sql immutable set search_path = '' as $$
  select 'GHS ' || to_char(p_pesewas / 100.0, 'FM999,999,999,999,990.00');
$$;

-- ------------------------------------------------------------------
-- 3. Who did what
-- ------------------------------------------------------------------
-- The activity log is one hash chain per device, and the office has its own.
-- Each row's hash covers the row and the hash before it, so a changed or missing row
-- shows. The idea is the till's (src/domain/audit.ts), but the hashed text differs:
-- office rows are checked with office_audit_hash, not with the till's verifyChain.
create function public.office_audit_hash(
  p_seq bigint, p_at timestamptz, p_actor text, p_action text,
  p_entity_type text, p_entity_id text, p_details jsonb, p_prev_hash text
) returns text
language sql stable set search_path = '' as $$
  select encode(sha256(convert_to(jsonb_build_array(
    'office', p_seq, to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_actor,
    p_action, p_entity_type, p_entity_id, p_details, p_prev_hash
  )::text, 'UTF8')), 'hex');
$$;

create function public.office_audit(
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

-- Each payment used to lower the payroll deductions on a contract's sale. Nothing does
-- any more, so the open ones are closed, before someone counts them as money a second
-- time. The log says what each one was: the rollback reads it there, because no page
-- can write in it.
do $$
declare
  v record;
begin
  for v in
    select d.deduction_id, d.status from public.payroll_deductions d
     where d.status in ('pending', 'processed')
       and exists (select 1 from public.hire_purchase_contracts c where c.sale_id = d.sale_id)
     order by d.deduction_id
  loop
    update public.payroll_deductions set status = 'cancelled', updated_at = now() where deduction_id = v.deduction_id;
    perform public.office_audit('payroll.status_changed', 'payroll_deduction', v.deduction_id::text,
      jsonb_build_object('from', v.status, 'to', 'cancelled', 'reason', 'migration 0011: one per month replaces it'), null);
  end loop;
end;
$$;

-- A sale must name a person in `users`. The admin gets a row there, without a PIN
-- and switched off, so it can never log in to a till.
create function public.office_user() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_user_id text := 'office:' || auth.uid()::text;
begin
  insert into public.users (user_id, full_name, role, is_active, created_at, updated_at)
  select v_user_id, p.full_name, p.role, false, now(), now()
    from public.profiles p where p.id = auth.uid()
  on conflict (user_id) do nothing;
  return v_user_id;
end;
$$;

-- ------------------------------------------------------------------
-- 4. Shared checks
-- ------------------------------------------------------------------
-- Everything about a contract before it exists: the preview and the real thing
-- come from here, so they can't differ.
create function public.hp_quote(
  p_product_id text, p_quantity bigint, p_deposit bigint, p_months integer, p_start_date date,
  out unit_price bigint, out tax_rate_bp bigint, out monthly_rate_bp integer,
  out price bigint, out tax bigint, out interest bigint, out total bigint, out financed bigint
)
language plpgsql stable set search_path = '' as $$
begin
  select p.unit_price, p.tax_rate_bp into unit_price, tax_rate_bp
    from public.products p where p.product_id = p_product_id and p.is_active;
  if not found then raise exception 'this item is not on sale'; end if;
  select s.monthly_rate_bp into monthly_rate_bp from public.hp_settings s;
  if not found then raise exception 'set the monthly interest rate first'; end if;
  -- A wrong year would make a contract late on its first day.
  if p_start_date is null or p_start_date not between public.shop_today() - 31 and public.shop_today() + 31 then
    raise exception 'the start date must be within a month of today';
  end if;
  select a.price, a.tax, a.interest, a.total, a.financed into price, tax, interest, total, financed
    from public.hp_amounts(unit_price, p_quantity, tax_rate_bp, monthly_rate_bp, p_months, p_deposit) a;
end;
$$;

create function public.hp_is_reversed(p_payment_id text) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from public.hire_purchase_reversals x where x.payment_id = p_payment_id);
$$;

-- How money came in. Anything but cash has a transaction number, and one number
-- counts once, as at the till. The number of a reversed payment is free again.
create function public.hp_check_reference(p_method text, p_reference text) returns text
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

-- One change at a time per contract. A contract whose balance and instalments
-- disagree is left alone until someone has looked at it.
create function public.hp_lock_contract(p_contract_id uuid) returns public.hire_purchase_contracts
language plpgsql set search_path = '' as $$
declare
  v_contract public.hire_purchase_contracts%rowtype;
  v_owed     bigint;
begin
  select * into v_contract from public.hire_purchase_contracts c where c.contract_id = p_contract_id for update;
  if not found then raise exception 'contract not found'; end if;
  select coalesce(sum(i.amount - i.paid_amount - i.waived_amount), 0) into v_owed
    from public.hire_purchase_payments i where i.contract_id = p_contract_id;
  if v_owed <> v_contract.remaining_balance then
    raise exception 'the balance is % but the instalments add up to %: nothing was changed',
      public.ghs_text(v_contract.remaining_balance), public.ghs_text(v_owed);
  end if;
  return v_contract;
end;
$$;

-- Paid off, two months late, or active: it writes what the figures and the calendar
-- already say, so the log names nobody. A completed contract stays as it is, because
-- someone may have closed it by hand; only reversing a payment on it opens it again.
-- It skips a contract that someone is changing at this moment, because that change ends
-- with this too. An admin may run it; a later migration also runs it for the tills,
-- with nobody signed in.
create function public.hp_refresh_status(p_contract_id uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v record;
begin
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'only an admin may bring contracts up to date' using errcode = '42501';
  end if;
  for v in
    select c.contract_id, c.status, o.due_date, s.new_status
      from public.hire_purchase_contracts c
      cross join lateral (
        select min(i.due_date) as due_date from public.hire_purchase_payments i
         where i.contract_id = c.contract_id and i.status = 'pending'
      ) o
      cross join lateral (
        select case when c.remaining_balance = 0 then 'completed'
                    when public.hp_late_state(o.due_date, public.shop_today()) = 'defaulted' then 'defaulted'
                    else 'active' end as new_status
      ) s
     where c.status in ('active', 'defaulted')
       and c.status <> s.new_status
       and (p_contract_id is null or c.contract_id = p_contract_id)
     for update of c skip locked
  loop
    update public.hire_purchase_contracts
       set status = v.new_status, updated_at = now() where contract_id = v.contract_id;
    perform public.office_audit('hp.status_changed', 'hire_purchase_contract', v.contract_id::text,
      jsonb_build_object('from', v.status, 'to', v.new_status, 'oldest_unpaid_due', v.due_date), null);
  end loop;
end;
$$;

-- ------------------------------------------------------------------
-- 5. What an admin can do
-- ------------------------------------------------------------------
create function public.admin_set_hp_rate(p_monthly_rate_bp integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_old integer;
begin
  if not public.is_admin() then
    raise exception 'only an admin may set the hire purchase rate' using errcode = '42501';
  end if;
  if p_monthly_rate_bp is null or p_monthly_rate_bp not between 0 and 10000 then
    raise exception 'the monthly rate must be between 0%% and 100%%';
  end if;
  -- One at a time, also the first time, when there is no row to lock yet: the log says what
  -- each rate replaced.
  perform pg_advisory_xact_lock(hashtextextended('hp_rate', 0));
  select s.monthly_rate_bp into v_old from public.hp_settings s;
  if v_old = p_monthly_rate_bp then return; end if;
  insert into public.hp_settings (monthly_rate_bp, updated_by) values (p_monthly_rate_bp, auth.uid())
  on conflict (only_row) do update
    set monthly_rate_bp = excluded.monthly_rate_bp, updated_by = excluded.updated_by, updated_at = now();
  perform public.office_audit('hp.rate_set', 'hp_settings', 'monthly_rate_bp',
    jsonb_build_object('from', v_old, 'to', p_monthly_rate_bp));
end;
$$;

create function public.admin_quote_hire_purchase(
  p_product_id text, p_quantity bigint, p_deposit bigint, p_months integer, p_start_date date
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  q record;
begin
  if not public.is_admin() then
    raise exception 'only an admin may prepare a hire purchase contract' using errcode = '42501';
  end if;
  select * into q from public.hp_quote(p_product_id, p_quantity, p_deposit, p_months, p_start_date);
  return to_jsonb(q) || jsonb_build_object('deposit', p_deposit, 'schedule', (
    select coalesce(jsonb_agg(to_jsonb(s) order by s.installment_no), '[]'::jsonb)
      from public.hp_schedule(q.financed, p_months, p_start_date) s
  ));
end;
$$;

-- p_expected_total is the total the admin saw. If the price or the rate changed
-- since, nothing is made and the page shows the new figures.
create function public.admin_create_hire_purchase_contract(
  p_request_id uuid, p_customer_id uuid, p_product_id text, p_quantity bigint, p_brand text,
  p_deposit bigint, p_deposit_method text, p_deposit_reference text,
  p_months integer, p_start_date date, p_expected_total bigint
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_now         timestamptz := now();
  v_existing    public.hire_purchase_contracts%rowtype;
  v_staff_no    text;
  v_sku         text;
  v_name        text;
  q             record;
  v_reference   text;
  v_user_id     text;
  v_sale_id     text := gen_random_uuid()::text;
  v_contract_id uuid := gen_random_uuid();
  v_payment_id  text;
  v_left        bigint;
begin
  if not public.is_admin() then
    raise exception 'only an admin may make a hire purchase contract' using errcode = '42501';
  end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;

  -- Pressed twice, or sent again because the answer got lost: the second one waits
  -- here, then gets the contract the first one made.
  perform pg_advisory_xact_lock(hashtextextended('hp_contract:' || p_request_id::text, 0));
  select * into v_existing from public.hire_purchase_contracts c where c.request_id = p_request_id;
  if found then
    if (v_existing.customer_id, v_existing.product_id, v_existing.quantity, v_existing.brand, v_existing.deposit,
        v_existing.duration_months, v_existing.start_date, v_existing.total_amount)
       is distinct from
       (p_customer_id, p_product_id, p_quantity, nullif(trim(p_brand), ''), p_deposit,
        p_months, p_start_date, p_expected_total)
       or exists (
         select 1 from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
          where r.request_id = p_request_id
            and (p.method, coalesce(p.provider_ref, ''))
                is distinct from (p_deposit_method, coalesce(trim(p_deposit_reference), ''))
       ) then
      raise exception 'this request already made a different contract';
    end if;
    return v_existing.contract_id;
  end if;

  select c.staff_number into v_staff_no from public.customers c where c.customer_id = p_customer_id and c.is_active;
  if not found then raise exception 'this customer is not active'; end if;
  select * into q from public.hp_quote(p_product_id, p_quantity, p_deposit, p_months, p_start_date);
  if q.total is distinct from p_expected_total then
    raise exception 'the price or the rate has changed: check the new figures' using hint = 'quote_changed';
  end if;
  select p.sku, p.name into v_sku, v_name from public.products p where p.product_id = p_product_id;
  if p_deposit > 0 then v_reference := public.hp_check_reference(p_deposit_method, p_deposit_reference); end if;
  v_user_id := public.office_user();

  -- The sale holds the goods: price and tax. The interest is on the contract only,
  -- so the sales figures don't count it.
  insert into public.sales (
    sale_id, device_id, receipt_number, cashier_id, customer_ref, currency,
    subtotal, discount_total, tax_total, total, kind, status, sync_state, created_at,
    customer_id, payment_channel, staff_number
  ) values (
    v_sale_id, 'office',
    'HP-' || to_char(public.shop_today(), 'YYYYMMDD') || '-' || upper(substr(replace(v_sale_id, '-', ''), 1, 8)),
    v_user_id, v_staff_no, 'GHS', q.price, 0, q.tax, q.price + q.tax, 'sale', 'completed', 'synced', v_now,
    p_customer_id, 'payroll_deduction', v_staff_no
  );
  insert into public.sale_items (
    item_id, sale_id, product_id, sku, name, quantity, unit_price, discount, tax_rate_bp, tax, line_total, price_source
  ) values (
    gen_random_uuid()::text, v_sale_id, p_product_id, v_sku, v_name, p_quantity, q.unit_price, 0,
    q.tax_rate_bp, q.tax, q.price + q.tax, 'catalog'
  );

  insert into public.hire_purchase_contracts (
    contract_id, request_id, customer_id, sale_id, product_id, item_name, brand, quantity, retail_price,
    monthly_rate_bp, tax_amount, interest_amount, total_amount, deposit, duration_months,
    installment_amount, remaining_balance, status, start_date, end_date, created_by
  ) values (
    v_contract_id, p_request_id, p_customer_id, v_sale_id, p_product_id, v_name, nullif(trim(p_brand), ''), p_quantity, q.unit_price,
    q.monthly_rate_bp, q.tax, q.interest, q.total, p_deposit, p_months,
    q.financed / p_months, q.financed, case when q.financed = 0 then 'completed' else 'active' end,
    p_start_date, (p_start_date + make_interval(months => p_months))::date, auth.uid()
  );
  insert into public.hire_purchase_payments (contract_id, installment_no, due_date, amount, status)
  select v_contract_id, s.installment_no, s.due_date, s.amount, 'pending'
    from public.hp_schedule(q.financed, p_months, p_start_date) s;

  if p_deposit > 0 then
    v_payment_id := gen_random_uuid()::text;
    insert into public.payments (
      payment_id, sale_id, method, amount, status, idempotency_key, provider_ref, created_at, updated_at
    ) values (
      v_payment_id, v_sale_id, p_deposit_method, p_deposit, 'confirmed', 'hp-deposit:' || v_contract_id::text, v_reference, v_now, v_now
    );
    insert into public.hire_purchase_receipts (payment_id, contract_id, request_id, received_on, recorded_by)
    values (v_payment_id, v_contract_id, p_request_id, public.shop_today(), auth.uid());
  end if;

  -- The item leaves the shop with the customer. A delivery that the shop has not sent yet
  -- is missing from the office's figure, so going below zero is marked for a check, not
  -- refused. The till's own figure is not changed here.
  insert into public.stock_on_hand as h (product_id, quantity, updated_at)
  values (p_product_id, -p_quantity, v_now)
  on conflict (product_id) do update set quantity = h.quantity + excluded.quantity, updated_at = excluded.updated_at
  returning h.quantity into v_left;
  insert into public.stock_movements (
    movement_id, device_id, product_id, quantity_delta, reason_code, ref_type, ref_id, user_id, requires_review, occurred_at, created_at
  ) values (
    gen_random_uuid()::text, 'office', p_product_id, -p_quantity, 'sale', 'sale', v_sale_id, v_user_id, v_left < 0, v_now, v_now
  );

  perform public.office_audit('hp.contract_made', 'hire_purchase_contract', v_contract_id::text, jsonb_build_object(
    'customer_id', p_customer_id, 'product_id', p_product_id, 'quantity', p_quantity, 'unit_price', q.unit_price,
    'tax', q.tax, 'monthly_rate_bp', q.monthly_rate_bp, 'months', p_months, 'interest', q.interest,
    'total', q.total, 'deposit', p_deposit, 'financed', q.financed, 'start_date', p_start_date));
  return v_contract_id;
end;
$$;

-- Pays instalments with one payment: the oldest first, stopping part-way through one if
-- need be.
create function public.hp_allocate(p_payment_id text) returns void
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

-- Writes down money that came in and pays instalments with it. The caller has checked
-- who is asking, locked the contract, and made sure that this much is owed.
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

-- Money that came in for one contract.
create function public.admin_record_hp_payment(
  p_request_id uuid, p_contract_id uuid, p_amount bigint, p_method text, p_reference text, p_received_on date
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_contract   public.hire_purchase_contracts%rowtype;
  v_same       boolean;
  v_reference  text;
  v_payment_id text;
begin
  if not public.is_admin() then
    raise exception 'only an admin may record a hire purchase payment' using errcode = '42501';
  end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  v_contract := public.hp_lock_contract(p_contract_id);

  select r.payment_id,
         (r.contract_id, r.received_on, p.amount, p.method, coalesce(p.provider_ref, ''))
         is not distinct from
         (p_contract_id, p_received_on, p_amount, p_method, coalesce(trim(p_reference), ''))
    into v_payment_id, v_same
    from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
   where r.request_id = p_request_id;
  if found then
    if not v_same then raise exception 'this request already recorded a different payment'; end if;
    if public.hp_is_reversed(v_payment_id) then raise exception 'this payment was reversed since'; end if;
    return public.hp_payment_answer(v_payment_id);
  end if;

  if p_amount is null or p_amount < 1 then raise exception 'enter the amount that came in'; end if;
  if v_contract.status not in ('active', 'defaulted') then
    raise exception 'this contract is %, nothing is owed on it', v_contract.status;
  end if;
  if p_amount > v_contract.remaining_balance then
    raise exception 'that is more than the % still owed', public.ghs_text(v_contract.remaining_balance);
  end if;
  if p_received_on is null or p_received_on > public.shop_today()
     or p_received_on < least(v_contract.start_date, (v_contract.created_at at time zone 'Africa/Accra')::date) then
    raise exception 'the day it came in must be between the start of the contract and today';
  end if;
  v_reference := public.hp_check_reference(p_method, p_reference);
  v_payment_id := public.hp_receive(p_contract_id, p_request_id, p_amount, p_method, v_reference, p_received_on);
  return public.hp_payment_answer(v_payment_id);
end;
$$;

-- Takes back money that never came, or that was typed in wrongly. What it had paid is owed
-- again, and the payments that still count are put on the instalments anew: a hole in the
-- schedule would make a customer late who isn't. A deposit is not in the schedule, so it
-- becomes instalment 0, owed from the day the contract started. Whoever calls this has
-- checked who asks and why, holds the contract, and knows that this payment still counts.
create function public.hp_reverse_payment(p_request_id uuid, p_payment_id text, p_reason text) returns void
language plpgsql set search_path = '' as $$
declare
  v          record;
  v_contract public.hire_purchase_contracts%rowtype;
  v_matched  boolean;
  v_had_paid jsonb;
  v_other    text;
begin
  select r.contract_id, r.received_on, p.amount, p.method, p.provider_ref,
         p.idempotency_key = 'hp-deposit:' || r.contract_id::text as is_deposit
    into v
    from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
   where r.payment_id = p_payment_id;
  v_contract := public.hp_lock_contract(v.contract_id);
  if v_contract.status = 'cancelled' then raise exception 'this contract is cancelled'; end if;
  -- It can be on the provider's statement and still be on the wrong contract, so the log says
  -- so. Nobody matches it at the same moment, and afterwards nobody can.
  select p.reconciled_at is not null into v_matched from public.payments p where p.payment_id = p_payment_id for update;

  insert into public.hire_purchase_reversals (payment_id, request_id, amount, was_deposit, reason, reversed_by)
  values (p_payment_id, p_request_id, v.amount, v.is_deposit, p_reason, auth.uid());
  if v.is_deposit then
    insert into public.hire_purchase_payments (contract_id, installment_no, due_date, amount, status, created_at)
    values (v.contract_id, 0, v_contract.start_date, v.amount, 'pending', clock_timestamp());
  end if;
  update public.hire_purchase_contracts c
     set remaining_balance = c.remaining_balance + v.amount, updated_at = now()
   where c.contract_id = v.contract_id;

  select jsonb_agg(jsonb_build_object('instalment_no', i.installment_no, 'amount', a.amount) order by i.installment_no)
    into v_had_paid
    from public.hire_purchase_allocations a join public.hire_purchase_payments i on i.hp_payment_id = a.hp_payment_id
   where a.payment_id = p_payment_id;
  -- Only what its payments had paid. An older contract can have instalments that were marked
  -- as paid without one, and those stay paid.
  update public.hire_purchase_payments i
     set paid_amount = i.paid_amount - a.amount, paid_at = null, status = 'pending', updated_at = now()
    from (
      select x.hp_payment_id, sum(x.amount)::bigint as amount
        from public.hire_purchase_allocations x join public.hire_purchase_receipts r on r.payment_id = x.payment_id
       where r.contract_id = v.contract_id group by x.hp_payment_id
    ) a
   where a.hp_payment_id = i.hp_payment_id;
  delete from public.hire_purchase_allocations a
   using public.hire_purchase_receipts r
   where r.payment_id = a.payment_id and r.contract_id = v.contract_id;
  for v_other in
    select r.payment_id
      from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
     where r.contract_id = v.contract_id and p.idempotency_key <> 'hp-deposit:' || v.contract_id::text
       and not public.hp_is_reversed(r.payment_id)
     order by r.recorded_at, r.payment_id
  loop
    perform public.hp_allocate(v_other);
  end loop;
  perform public.hp_lock_contract(v.contract_id); -- refuses all of this if the books no longer agree

  perform public.office_audit('hp.payment_reversed', 'hire_purchase_contract', v.contract_id::text, jsonb_build_object(
    'payment_id', p_payment_id, 'amount', v.amount, 'method', v.method, 'reference', v.provider_ref,
    'received_on', v.received_on, 'deposit', v.is_deposit, 'matched', v_matched, 'had_paid', v_had_paid,
    'reason', p_reason, 'balance', v_contract.remaining_balance + v.amount));
  if v_contract.status = 'completed' then
    update public.hire_purchase_contracts c set status = 'active' where c.contract_id = v.contract_id;
    perform public.office_audit('hp.status_changed', 'hire_purchase_contract', v.contract_id::text,
      jsonb_build_object('from', 'completed', 'to', 'active', 'reversed_payment', p_payment_id));
  end if;
  perform public.hp_refresh_status(v.contract_id);
end;
$$;

create function public.admin_reverse_hp_payment(p_request_id uuid, p_payment_id text, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := trim(p_reason);
  v        record;
  v_old    public.hire_purchase_reversals%rowtype;
begin
  if not public.is_admin() then
    raise exception 'only an admin may reverse a hire purchase payment' using errcode = '42501';
  end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  if v_reason is null or length(v_reason) < 3 then raise exception 'say why the payment is reversed'; end if;
  select r.contract_id, p.method, p.provider into v
    from public.hire_purchase_receipts r join public.payments p on p.payment_id = r.payment_id
   where r.payment_id = p_payment_id;
  if not found then raise exception 'this is not a hire purchase payment'; end if;
  perform public.hp_lock_contract(v.contract_id);

  select * into v_old from public.hire_purchase_reversals x where x.request_id = p_request_id;
  if found then
    if (v_old.payment_id, v_old.reason) is distinct from (p_payment_id, v_reason) then
      raise exception 'this request already reversed another payment, or gave another reason';
    end if;
    return public.hp_payment_answer(p_payment_id) - 'paid';
  end if;
  if public.hp_is_reversed(p_payment_id) then raise exception 'this payment is already reversed'; end if;
  -- The phone app used to record an instalment when it had come off the salary.
  if v.method = 'payroll_deduction' or v.provider = 'payroll' then
    raise exception 'this money came off the salary, so it can''t be reversed here';
  end if;
  perform public.hp_reverse_payment(p_request_id, p_payment_id, v_reason);
  return public.hp_payment_answer(p_payment_id) - 'paid';
end;
$$;

-- Nobody matches a reversed payment with the provider's statement afterwards: the payment
-- that was entered in its place is the one to look for.
create function public.hp_refuse_reversed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if public.hp_is_reversed(new.payment_id) then raise exception 'this payment was reversed'; end if;
  return new;
end;
$$;
create trigger payments_refuse_reversed before update of reconciled_at on public.payments
  for each row execute function public.hp_refuse_reversed(); -- also when it was matched before

-- Lets the customer off what is still unpaid of one instalment. What was already
-- paid of it stays paid.
create function public.admin_waive_hp_installment(p_request_id uuid, p_installment_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_contract_id uuid;
  v_owed        bigint;
  v_no          integer;
  v_request     uuid;
  v_reason      text := trim(p_reason);
begin
  if not public.is_admin() then
    raise exception 'only an admin may waive an instalment' using errcode = '42501';
  end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  if v_reason is null or length(v_reason) < 3 then raise exception 'say why the instalment is waived'; end if;
  select i.contract_id into v_contract_id from public.hire_purchase_payments i where i.hp_payment_id = p_installment_id;
  if not found then raise exception 'instalment not found'; end if;
  perform public.hp_lock_contract(v_contract_id);
  select i.amount - i.paid_amount - i.waived_amount, i.installment_no, i.waive_request_id
    into v_owed, v_no, v_request
    from public.hire_purchase_payments i where i.hp_payment_id = p_installment_id;
  if v_request = p_request_id then return; end if;
  if v_owed = 0 then raise exception 'nothing is owed on this instalment any more'; end if;

  update public.hire_purchase_payments i
     set waived_amount = i.waived_amount + v_owed, waived_reason = v_reason, waived_by = auth.uid(),
         waived_at = now(), waive_request_id = p_request_id, status = 'waived', updated_at = now()
   where i.hp_payment_id = p_installment_id;
  update public.hire_purchase_contracts c
     set remaining_balance = c.remaining_balance - v_owed, updated_at = now()
   where c.contract_id = v_contract_id;
  perform public.office_audit('hp.instalment_waived', 'hire_purchase_contract', v_contract_id::text,
    jsonb_build_object('instalment_no', v_no, 'amount', v_owed, 'reason', v_reason));
  perform public.hp_refresh_status(v_contract_id);
end;
$$;

-- What one payment did, for the page that recorded it. The balance and the status are
-- those of this moment, also when a request comes a second time.
create function public.hp_payment_answer(p_payment_id text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'payment_id', p.payment_id, 'amount', p.amount,
    'remaining_balance', c.remaining_balance, 'status', c.status,
    'paid', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'installment_no', i.installment_no, 'amount', a.amount, 'status', i.status) order by i.installment_no), '[]'::jsonb)
        from public.hire_purchase_allocations a
        join public.hire_purchase_payments i on i.hp_payment_id = a.hp_payment_id
       where a.payment_id = p.payment_id
    ))
    from public.hire_purchase_receipts r
    join public.payments p on p.payment_id = r.payment_id
    join public.hire_purchase_contracts c on c.contract_id = r.contract_id
   where r.payment_id = p_payment_id;
$$;

-- ------------------------------------------------------------------
-- 6. The phone app's two functions refuse
-- ------------------------------------------------------------------
create or replace function public.admin_create_hire_purchase_contract(
  p_customer_id uuid, p_product_id text, p_quantity bigint, p_retail_price bigint,
  p_deposit bigint, p_duration_months integer, p_start_date date
) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'make hire purchase contracts in the office pages: this form knows no interest';
end;
$$;

create or replace function public.admin_pay_hire_purchase_installment(p_payment_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'record hire purchase payments in the office pages';
end;
$$;

-- ------------------------------------------------------------------
-- 7. The list of contracts
-- ------------------------------------------------------------------
-- New columns go at the end. display_status now follows the late rule; the
-- stored status catches up when hp_refresh_status runs. The item keeps the name it
-- was sold under.
create or replace view public.hire_purchase_overview
with (security_invoker = true) as
select
  c.contract_id,
  c.customer_id,
  u.staff_number,
  u.full_name,
  u.company,
  c.product_id,
  coalesce(c.item_name, p.name) as product_name,
  p.description,
  c.quantity,
  c.retail_price,
  c.duration_months,
  c.installment_amount,
  c.deposit,
  c.total_amount,
  c.remaining_balance,
  c.status,
  c.start_date,
  c.end_date,
  (c.end_date - public.shop_today()) as days_remaining,
  case
    when c.status not in ('active', 'defaulted') then c.status
    when late.state = 'ok' then 'active'
    else late.state
  end as display_status,
  u.phone,
  c.brand,
  c.monthly_rate_bp,
  c.tax_amount,
  c.interest_amount,
  due.due_date as next_due_date,
  due.owed as next_due_amount,
  late.state as late_state,
  -- The deposit above is what was agreed. Reversed, it is owed like an instalment.
  exists (select 1 from public.hire_purchase_payments i
           where i.contract_id = c.contract_id and i.installment_no = 0) as deposit_reversed
from public.hire_purchase_contracts c
left join public.customers u on u.customer_id = c.customer_id
left join public.products p on p.product_id = c.product_id
left join lateral (
  select i.due_date, i.amount - i.paid_amount - i.waived_amount as owed
    from public.hire_purchase_payments i
   where i.contract_id = c.contract_id and i.status = 'pending'
   order by i.due_date, i.installment_no
   limit 1
) due on true
cross join lateral (select public.hp_late_state(due.due_date, public.shop_today()) as state) late;

-- ------------------------------------------------------------------
-- 8. Who may run what
-- ------------------------------------------------------------------
-- PostgreSQL lets everyone run a new function, so take that away first.
revoke execute on function
  public.hp_amounts(bigint, bigint, bigint, integer, integer, bigint),
  public.hp_schedule(bigint, integer, date),
  public.shop_today(),
  public.hp_late_state(date, date),
  public.ghs_text(bigint),
  public.office_audit_hash(bigint, timestamptz, text, text, text, text, jsonb, text),
  public.office_audit(text, text, text, jsonb, text),
  public.office_user(),
  public.hp_quote(text, bigint, bigint, integer, date),
  public.hp_is_reversed(text),
  public.hp_check_reference(text, text),
  public.hp_lock_contract(uuid),
  public.hp_refresh_status(uuid),
  public.hp_payment_answer(text),
  public.hp_allocate(text),
  public.hp_reverse_payment(uuid, text, text),
  public.hp_receive(uuid, uuid, bigint, text, text, date),
  public.hp_refuse_reversed(),
  public.admin_set_hp_rate(integer),
  public.admin_quote_hire_purchase(text, bigint, bigint, integer, date),
  public.admin_create_hire_purchase_contract(uuid, uuid, text, bigint, text, bigint, text, text, integer, date, bigint),
  public.admin_record_hp_payment(uuid, uuid, bigint, text, text, date),
  public.admin_reverse_hp_payment(uuid, text, text),
  public.admin_waive_hp_installment(uuid, uuid, text)
from public, anon, authenticated, service_role;

grant execute on function
  public.admin_set_hp_rate(integer),
  public.admin_quote_hire_purchase(text, bigint, bigint, integer, date),
  public.admin_create_hire_purchase_contract(uuid, uuid, text, bigint, text, bigint, text, text, integer, date, bigint),
  public.admin_record_hp_payment(uuid, uuid, bigint, text, text, date),
  public.admin_reverse_hp_payment(uuid, text, text),
  public.admin_waive_hp_installment(uuid, uuid, text),
  public.hp_refresh_status(uuid)
to authenticated;

-- The list above runs with the reader's own rights, so readers need these two.
grant execute on function public.shop_today(), public.hp_late_state(date, date) to authenticated, service_role;
