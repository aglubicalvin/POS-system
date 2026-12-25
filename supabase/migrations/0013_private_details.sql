-- 0013_private_details.sql
-- Ghana card numbers, districts or stations, and the witnesses of hire purchase
-- agreements, as the owner decided on 22 December 2026: only managers and admins see
-- them, and every view and every change goes in the activity log.
--
-- The rules:
--   - nobody can read or write the two tables directly, not even an admin. The only
--     way in is a function that checks who asks and writes a line in the log;
--   - the log says who, when and which fields. It never holds a value, and neither
--     does an error message;
--   - lists show masked values, on a till to managers too. One exception, because it is
--     a column of the paper form: the hire purchase list shows the district or station;
--   - removing a value removes it for good.
--
-- Every change to a customer goes in the log too, with the old and the new staff
-- number, because the staff number decides whose debt a payroll report pays.
--
-- The signed form stays on paper: a witness row says when it was signed and who
-- checked it.
--
-- Apply order: after 0012. Rollback: 0013_private_details.rollback.sql.

-- ------------------------------------------------------------------
-- 1. Tables that nobody opens directly
-- ------------------------------------------------------------------
create table public.customer_private_details (
  customer_id      uuid primary key references public.customers (customer_id),
  ghana_card       text check (ghana_card ~ '^[A-Z]{3}-[0-9]{9}-[0-9]$'),
  district_station text check (length(district_station) between 1 and 120),
  updated_by       text not null,
  updated_at       timestamptz not null default now()
);

create table public.hire_purchase_witnesses (
  witness_id      uuid primary key, -- made by the page, so sending twice makes one
  customer_id     uuid not null references public.customers (customer_id),
  contract_id     uuid unique references public.hire_purchase_contracts (contract_id), -- null until there is one
  full_name       text check (length(full_name) between 1 and 120),
  phone           text check (length(phone) between 1 and 40),
  ghana_card      text check (ghana_card ~ '^[A-Z]{3}-[0-9]{9}-[0-9]$'),
  address         text check (length(address) between 1 and 200),
  form_signed_on  date,
  form_checked_by text,
  form_checked_at timestamptz,
  removed_at      timestamptz, -- then only the ID is left, so the same save can't bring them back
  updated_by      text not null,
  updated_at      timestamptz not null default now(),
  check ((form_signed_on is null) = (form_checked_by is null) and (form_signed_on is null) = (form_checked_at is null)),
  check (case when removed_at is null then full_name is not null
              else num_nonnulls(contract_id, full_name, phone, ghana_card, address, form_signed_on) = 0 end)
);
create index hire_purchase_witnesses_customer_idx on public.hire_purchase_witnesses (customer_id);

-- No policy and no grant: with row level security on, that closes them to everyone.
alter table public.customer_private_details enable row level security;
alter table public.hire_purchase_witnesses  enable row level security;

-- ------------------------------------------------------------------
-- 2. Shared pieces
-- ------------------------------------------------------------------
-- 'gha 123456789 0' becomes 'GHA-123456789-0'. Cards of people from other countries
-- start with that country's three letters.
create function public.clean_ghana_card(p_card text) returns text
language plpgsql immutable set search_path = '' as $$
declare
  v_card text := upper(regexp_replace(p_card, '[\s-]', '', 'g'));
begin
  if v_card !~ '^[A-Z]{3}[0-9]{10}$' then
    raise exception 'a Ghana card number has three letters and ten digits, like GHA-123456789-0';
  end if;
  return left(v_card, 3) || '-' || substr(v_card, 4, 9) || '-' || right(v_card, 1);
end;
$$;

-- Enough to see that it was filled in and to compare it with the card on the counter.
create function public.mask_private(p_kind text, p_value text) returns text
language sql immutable set search_path = '' as $$
  select case p_kind
    when 'card'  then left(p_value, 4) || '*******' || right(p_value, 4)
    when 'phone' then '*******' || case when p_value is not null then right(p_value, case when length(p_value) > 6 then 3 else 0 end) end
    when 'name'  then regexp_replace(p_value, '(\S)\S*', '\1***', 'g')
  end;
$$;

create function public.person_name(p_actor text) returns text
language sql stable set search_path = '' as $$
  select coalesce((select p.full_name from public.profiles p where p.id::text = p_actor),
                  (select u.full_name from public.users u where u.user_id = p_actor));
$$;

-- For each field: null leaves it as it is, an empty text removes it.
create function public.private_details_save(
  p_actor text, p_customer_id uuid, p_ghana_card text, p_district_station text
) returns void
language plpgsql set search_path = '' as $$
declare
  d         public.customer_private_details%rowtype;
  v_old     public.customer_private_details%rowtype;
  v_changed text[];
begin
  -- One change to a customer's details at a time.
  perform 1 from public.customers c where c.customer_id = p_customer_id for no key update;
  if not found then raise exception 'customer not found'; end if;
  select * into v_old from public.customer_private_details x where x.customer_id = p_customer_id;
  d := v_old;
  if p_ghana_card is not null then
    d.ghana_card := case when trim(p_ghana_card) <> '' then public.clean_ghana_card(p_ghana_card) end;
  end if;
  if p_district_station is not null then
    d.district_station := nullif(trim(p_district_station), '');
    if length(d.district_station) > 120 then raise exception 'the district or station is too long'; end if;
  end if;
  v_changed := array_remove(array[
    case when d.ghana_card       is distinct from v_old.ghana_card       then 'ghana_card' end,
    case when d.district_station is distinct from v_old.district_station then 'district_station' end
  ], null);
  if v_changed = '{}' then return; end if;

  insert into public.customer_private_details as x (customer_id, ghana_card, district_station, updated_by)
  values (p_customer_id, d.ghana_card, d.district_station, p_actor)
  on conflict (customer_id) do update
     set ghana_card = excluded.ghana_card, district_station = excluded.district_station,
         updated_by = excluded.updated_by, updated_at = now();
  perform public.office_audit('customer.private_saved', 'customer', p_customer_id::text,
    jsonb_build_object('fields', v_changed), p_actor);
end;
$$;

-- The same rule for each field. The ID is made by the page or the till, so sending the
-- same witness twice changes nothing. On a till the manager who approves it checks the
-- signed form, not the cashier who types it in.
create function public.witness_save(
  p_actor text, p_witness_id uuid, p_customer_id uuid, p_contract_id uuid, p_full_name text, p_phone text,
  p_ghana_card text, p_address text, p_form_signed_on date, p_checked_by text default null
) returns void
language plpgsql set search_path = '' as $$
declare
  w         public.hire_purchase_witnesses%rowtype;
  v_old     public.hire_purchase_witnesses%rowtype;
  v_changed text[];
begin
  if p_witness_id is null then raise exception 'this witness has no ID'; end if;
  perform 1 from public.customers c where c.customer_id = p_customer_id for no key update;
  if not found then raise exception 'customer not found'; end if;
  select * into v_old from public.hire_purchase_witnesses x where x.witness_id = p_witness_id;
  if v_old.customer_id <> p_customer_id then raise exception 'this witness belongs to another customer'; end if;
  if v_old.removed_at is not null then raise exception 'this witness was removed: add a new one if they are needed after all'; end if;
  w := v_old;

  if p_contract_id is distinct from v_old.contract_id and p_contract_id is not null then
    if not exists (select 1 from public.hire_purchase_contracts c
                    where c.contract_id = p_contract_id and c.customer_id = p_customer_id) then
      raise exception 'this contract belongs to another customer';
    end if;
    if v_old.contract_id is not null then raise exception 'this witness is on another contract'; end if;
    if exists (select 1 from public.hire_purchase_witnesses x where x.contract_id = p_contract_id) then
      raise exception 'this contract already has a witness';
    end if;
    w.contract_id := p_contract_id;
  end if;
  if p_full_name is not null then w.full_name := nullif(trim(p_full_name), ''); end if;
  if w.full_name is null then raise exception 'enter the name of the witness'; end if;
  if p_phone is not null then w.phone := nullif(trim(p_phone), ''); end if;
  if p_ghana_card is not null then
    w.ghana_card := case when trim(p_ghana_card) <> '' then public.clean_ghana_card(p_ghana_card) end;
  end if;
  if p_address is not null then w.address := nullif(trim(p_address), ''); end if;
  if length(w.full_name) > 120 or length(w.phone) > 40 or length(w.address) > 200 then
    raise exception 'the name, phone number or address of the witness is too long';
  end if;
  if p_form_signed_on is distinct from v_old.form_signed_on and p_form_signed_on is not null then
    if p_form_signed_on > public.shop_today() then raise exception 'the form cannot be signed in the future'; end if;
    w.form_signed_on  := p_form_signed_on;
    w.form_checked_by := coalesce(p_checked_by, p_actor);
    w.form_checked_at := now();
  end if;
  v_changed := array_remove(array[
    case when w.contract_id    is distinct from v_old.contract_id    then 'contract' end,
    case when w.full_name      is distinct from v_old.full_name      then 'full_name' end,
    case when w.phone          is distinct from v_old.phone          then 'phone' end,
    case when w.ghana_card     is distinct from v_old.ghana_card     then 'ghana_card' end,
    case when w.address        is distinct from v_old.address        then 'address' end,
    case when w.form_signed_on is distinct from v_old.form_signed_on then 'form_signed_on' end
  ], null);
  if v_changed = '{}' then return; end if;

  insert into public.hire_purchase_witnesses as x (
    witness_id, customer_id, contract_id, full_name, phone, ghana_card, address,
    form_signed_on, form_checked_by, form_checked_at, updated_by
  ) values (
    p_witness_id, p_customer_id, w.contract_id, w.full_name, w.phone, w.ghana_card, w.address,
    w.form_signed_on, w.form_checked_by, w.form_checked_at, p_actor
  )
  on conflict (witness_id) do update
     set contract_id = excluded.contract_id, full_name = excluded.full_name, phone = excluded.phone,
         ghana_card = excluded.ghana_card, address = excluded.address, form_signed_on = excluded.form_signed_on,
         form_checked_by = excluded.form_checked_by, form_checked_at = excluded.form_checked_at,
         updated_by = excluded.updated_by, updated_at = now()
   where x.customer_id = excluded.customer_id;
  if not found then raise exception 'this witness belongs to another customer'; end if;
  perform public.office_audit('hp.witness_saved', 'hire_purchase_witness', p_witness_id::text, jsonb_build_object(
    'customer_id', p_customer_id, 'contract_id', w.contract_id, 'fields', v_changed)
    || case when 'form_signed_on' = any (v_changed) then jsonb_build_object('checked_by', w.form_checked_by) else '{}' end,
    p_actor);
end;
$$;

-- What a list may show, of one customer or of everyone.
create function public.private_details_masked(p_customer_id uuid default null) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'customer_id', c.customer_id,
           'ghana_card', public.mask_private('card', d.ghana_card),
           'has_district_station', d.district_station is not null,
           'witnesses', w.list) order by c.customer_id), '[]')
    from public.customers c
    left join public.customer_private_details d on d.customer_id = c.customer_id
   cross join lateral (
     select coalesce(jsonb_agg(jsonb_build_object(
              'witness_id', x.witness_id, 'contract_id', x.contract_id,
              'full_name', public.mask_private('name', x.full_name), 'phone', public.mask_private('phone', x.phone),
              'ghana_card', public.mask_private('card', x.ghana_card), 'has_address', x.address is not null,
              'form_signed_on', x.form_signed_on, 'form_checked_by', public.person_name(x.form_checked_by)
            ) order by x.updated_at, x.witness_id), '[]') as list
       from public.hire_purchase_witnesses x where x.customer_id = c.customer_id and x.removed_at is null
   ) w
   where (p_customer_id is null or c.customer_id = p_customer_id)
     and (d.customer_id is not null or w.list <> '[]');
$$;

-- The hire purchase list with the paper form's last column.
create function public.hp_list() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(o) || jsonb_build_object(
           'district_station', d.district_station,
           'has_witness', w.witness_id is not null,
           'form_signed_on', w.form_signed_on) order by o.start_date desc, o.contract_id), '[]')
    from public.hire_purchase_overview o
    left join public.customer_private_details d on d.customer_id = o.customer_id
    left join public.hire_purchase_witnesses w on w.contract_id = o.contract_id;
$$;

-- ------------------------------------------------------------------
-- 3. What a manager or an admin can do
-- ------------------------------------------------------------------
create function public.office_read_private_details(p_customer_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_details jsonb;
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may open private details' using errcode = '42501';
  end if;
  select jsonb_build_object(
           'customer_id', c.customer_id, 'ghana_card', d.ghana_card, 'district_station', d.district_station,
           'witnesses', (
             select coalesce(jsonb_agg(jsonb_build_object(
                      'witness_id', w.witness_id, 'contract_id', w.contract_id, 'full_name', w.full_name,
                      'phone', w.phone, 'ghana_card', w.ghana_card, 'address', w.address,
                      'form_signed_on', w.form_signed_on, 'form_checked_by', public.person_name(w.form_checked_by),
                      'form_checked_at', w.form_checked_at) order by w.updated_at, w.witness_id), '[]')
               from public.hire_purchase_witnesses w where w.customer_id = c.customer_id and w.removed_at is null))
    into v_details
    from public.customers c left join public.customer_private_details d on d.customer_id = c.customer_id
   where c.customer_id = p_customer_id;
  if not found then raise exception 'customer not found'; end if;
  perform public.office_audit('customer.private_opened', 'customer', p_customer_id::text,
    jsonb_build_object('witnesses', jsonb_array_length(v_details->'witnesses')));
  return v_details;
end;
$$;

create function public.office_save_private_details(
  p_customer_id uuid, p_ghana_card text, p_district_station text
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may change private details' using errcode = '42501';
  end if;
  perform public.private_details_save(auth.uid()::text, p_customer_id, p_ghana_card, p_district_station);
end;
$$;

create function public.office_save_witness(
  p_witness_id uuid, p_customer_id uuid, p_contract_id uuid, p_full_name text, p_phone text,
  p_ghana_card text, p_address text, p_form_signed_on date
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may change a witness' using errcode = '42501';
  end if;
  perform public.witness_save(auth.uid()::text, p_witness_id, p_customer_id, p_contract_id, p_full_name, p_phone,
    p_ghana_card, p_address, p_form_signed_on);
end;
$$;

-- For a witness who was saved on the wrong contract, or by mistake. The paper form stays.
create function public.office_remove_witness(p_witness_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_customer_id uuid;
  v_contract_id uuid;
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may remove a witness' using errcode = '42501';
  end if;
  select w.customer_id into v_customer_id from public.hire_purchase_witnesses w where w.witness_id = p_witness_id;
  if not found then raise exception 'witness not found'; end if;
  perform 1 from public.customers c where c.customer_id = v_customer_id for no key update;
  select w.contract_id into v_contract_id
    from public.hire_purchase_witnesses w where w.witness_id = p_witness_id and w.removed_at is null;
  if not found then return; end if; -- pressed twice
  update public.hire_purchase_witnesses w
     set contract_id = null, full_name = null, phone = null, ghana_card = null, address = null,
         form_signed_on = null, form_checked_by = null, form_checked_at = null,
         removed_at = now(), updated_by = auth.uid()::text, updated_at = now()
   where w.witness_id = p_witness_id;
  perform public.office_audit('hp.witness_removed', 'hire_purchase_witness', p_witness_id::text,
    jsonb_build_object('customer_id', v_customer_id, 'contract_id', v_contract_id));
end;
$$;

create function public.office_private_details_masked(p_customer_id uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_list jsonb;
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may see this list' using errcode = '42501';
  end if;
  v_list := public.private_details_masked(p_customer_id);
  perform public.office_audit('customer.private_listed', 'customer', p_customer_id::text,
    jsonb_build_object('customers', jsonb_array_length(v_list)));
  return v_list;
end;
$$;

-- It shows districts and stations, so opening it is a view that the log records.
create function public.office_hp_list() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_list jsonb;
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may see hire purchase' using errcode = '42501';
  end if;
  v_list := public.hp_list();
  perform public.office_audit('hp.list_opened', 'hire_purchase_contract', null,
    jsonb_build_object('contracts', jsonb_array_length(v_list)));
  return v_list;
end;
$$;

-- ------------------------------------------------------------------
-- 4. Every change to a customer goes in the log
-- ------------------------------------------------------------------
-- Replaces 0010's function and trigger, which logged only the staff number.
create or replace function public.customers_log_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_changed text[];
begin
  if tg_op = 'INSERT' then
    perform public.office_audit('customer.added', 'customer', new.customer_id::text,
      jsonb_build_object('staff_number', new.staff_number));
    return null;
  end if;
  v_changed := array_remove(array[
    case when new.staff_number is distinct from old.staff_number then 'staff_number' end,
    case when new.full_name    is distinct from old.full_name    then 'full_name' end,
    case when new.company      is distinct from old.company      then 'company' end,
    case when new.phone        is distinct from old.phone        then 'phone' end,
    case when new.email        is distinct from old.email        then 'email' end,
    case when new.is_active    is distinct from old.is_active    then 'is_active' end,
    case when new.payment_method_preference is distinct from old.payment_method_preference
         then 'payment_method_preference' end
  ], null);
  if v_changed <> '{}' then
    perform public.office_audit('customer.changed', 'customer', new.customer_id::text,
      jsonb_build_object('fields', v_changed) || case when 'staff_number' = any (v_changed)
        then jsonb_build_object('staff_number', jsonb_build_object('from', old.staff_number, 'to', new.staff_number))
        else '{}' end);
  end if;
  return null;
end;
$$;
drop trigger customers_log_change on public.customers;
create trigger customers_log_change after insert or update on public.customers
  for each row execute function public.customers_log_change();

-- ------------------------------------------------------------------
-- 5. Who may run what
-- ------------------------------------------------------------------
revoke execute on function
  public.clean_ghana_card(text),
  public.mask_private(text, text),
  public.person_name(text),
  public.private_details_save(text, uuid, text, text),
  public.witness_save(text, uuid, uuid, uuid, text, text, text, text, date, text),
  public.private_details_masked(uuid),
  public.hp_list(),
  public.office_read_private_details(uuid),
  public.office_save_private_details(uuid, text, text),
  public.office_save_witness(uuid, uuid, uuid, text, text, text, text, date),
  public.office_remove_witness(uuid),
  public.office_private_details_masked(uuid),
  public.office_hp_list()
from public, anon, authenticated, service_role;

grant execute on function
  public.office_read_private_details(uuid),
  public.office_save_private_details(uuid, text, text),
  public.office_save_witness(uuid, uuid, uuid, text, text, text, text, date),
  public.office_remove_witness(uuid),
  public.office_private_details_masked(uuid),
  public.office_hp_list()
to authenticated;
