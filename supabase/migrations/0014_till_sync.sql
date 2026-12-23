-- 0014_till_sync.sql
-- What happens on the tills reaches Supabase, and the tills get a copy of hire purchase
-- and payroll to look at.
--
-- The rules:
--   - the shop's till server uses the public key and a secret made for that shop. The
--     secret opens two functions and nothing else: till_push and till_pull. An admin can
--     cancel it at any time. No PC needs a service key;
--   - every record has an ID. One that was sent before changes nothing;
--   - every record gets its own answer, so a bad one never holds up the others:
--       applied    it is saved now
--       duplicate  it was saved before
--       waiting    something it belongs to has not arrived yet
--       refused    it can't be saved as it is, and why;
--   - stock is added to or taken from, never set, so two tills and the office can change
--     the same item at the same moment. Below zero is marked for a check;
--   - a sale is saved as it was charged. When the price list says something else it is
--     marked for a check, never changed;
--   - a payment counts once, and a transaction number can be on one payment only;
--   - more money or more goods than the sale had is saved as well, because it did come in or
--     go out, and marked for a check;
--   - the records themselves are not kept a second time, and a PIN is never saved here.
--
-- Voided sales no longer count in the dashboard, and a refund takes its profit back.
--
-- Apply order: after 0013. Rollback: 0014_till_sync.rollback.sql.

-- ------------------------------------------------------------------
-- 1. The secret a shop connects with
-- ------------------------------------------------------------------
create table public.shop_keys (
  key_id       uuid primary key, -- the ID of the request that made it
  shop_name    text not null check (length(shop_name) between 1 and 80),
  secret_hash  text not null unique, -- the secret itself is shown once and never saved
  created_by   uuid not null references public.profiles (id),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  cancelled_by uuid references public.profiles (id),
  cancelled_at timestamptz,
  check ((cancelled_by is null) = (cancelled_at is null))
);
-- No policy and no grant: with row level security on, that closes it to everyone.
alter table public.shop_keys enable row level security;

create function public.shop_key_hash(p_secret text) returns text
language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(p_secret, 'UTF8')), 'hex');
$$;

-- Nobody can look a secret up again. So when the answer got lost, the same request gives the
-- same key a new one, as long as no till has used it.
create function public.admin_create_shop_key(p_request_id uuid, p_shop_name text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_name   text := nullif(trim(p_shop_name), '');
  v_secret text := 'shop_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if not public.is_admin() then
    raise exception 'only an admin may connect a shop' using errcode = '42501';
  end if;
  if v_name is null or length(v_name) > 80 then raise exception 'enter the name of the shop, at most 80 letters'; end if;
  if p_request_id is null then raise exception 'this request has no ID'; end if;
  insert into public.shop_keys (key_id, shop_name, secret_hash, created_by)
  values (p_request_id, v_name, public.shop_key_hash(v_secret), auth.uid())
  on conflict (key_id) do nothing;
  if found then
    perform public.office_audit('shop.connected', 'shop_key', p_request_id::text, jsonb_build_object('shop', v_name));
    return v_secret;
  end if;
  update public.shop_keys k set secret_hash = public.shop_key_hash(v_secret)
   where k.key_id = p_request_id and k.shop_name = v_name and k.created_by = auth.uid()
     and k.last_used_at is null and k.cancelled_at is null;
  if not found then raise exception 'this request already made a key: begin again to make another one'; end if;
  return v_secret;
end;
$$;

create function public.admin_cancel_shop_key(p_key_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_name text;
begin
  if not public.is_admin() then
    raise exception 'only an admin may disconnect a shop' using errcode = '42501';
  end if;
  update public.shop_keys k set cancelled_by = auth.uid(), cancelled_at = now()
   where k.key_id = p_key_id and k.cancelled_at is null
  returning k.shop_name into v_name;
  if not found then
    if exists (select 1 from public.shop_keys k where k.key_id = p_key_id) then return; end if;
    raise exception 'this shop key does not exist';
  end if;
  perform public.office_audit('shop.disconnected', 'shop_key', p_key_id::text, jsonb_build_object('shop', v_name));
end;
$$;

create function public.admin_shop_keys() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then
    raise exception 'only an admin may see the connected shops' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'key_id', k.key_id, 'shop_name', k.shop_name, 'created_at', k.created_at,
             'created_by', public.person_name(k.created_by::text), 'last_used_at', k.last_used_at,
             'cancelled_at', k.cancelled_at, 'cancelled_by', public.person_name(k.cancelled_by::text)
           ) order by k.created_at desc, k.key_id), '[]')
      from public.shop_keys k);
end;
$$;

-- Two calls from the same shop wait for each other here, so its records are handled in turn.
create function public.till_check_key(p_secret text) returns void
language plpgsql set search_path = '' as $$
begin
  update public.shop_keys k set last_used_at = now()
   where k.secret_hash = public.shop_key_hash(p_secret) and k.cancelled_at is null;
  if not found then
    -- Supabase's web interface answers PT401 with 401, "not signed in".
    raise sqlstate 'PT401' using message = 'this shop is not connected: an admin can make a new key in the office pages';
  end if;
end;
$$;

-- ------------------------------------------------------------------
-- 2. Shared pieces
-- ------------------------------------------------------------------
-- The activity log also says who typed something in on a till and who approved it.
-- Nobody but the functions below can set those two.
create or replace function public.office_audit(
  p_action text, p_entity_type text, p_entity_id text, p_details jsonb, p_actor text default auth.uid()::text
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_at       timestamptz := clock_timestamp();
  v_actor    text        := coalesce(p_actor, nullif(current_setting('till.entered_by', true), ''));
  v_approver text        := nullif(current_setting('till.approved_by', true), '');
  v_details  jsonb       := case when v_approver is null then p_details
                                 else coalesce(p_details, '{}') || jsonb_build_object('approved_by', v_approver) end;
  v_seq      bigint;
  v_prev     text;
begin
  perform pg_advisory_xact_lock(hashtextextended('office_audit', 0));
  select a.seq, a.hash into v_seq, v_prev
    from public.audit_log a where a.device_id = 'office' order by a.seq desc limit 1;
  v_seq  := coalesce(v_seq, 0) + 1;
  v_prev := coalesce(v_prev, repeat('0', 64));
  insert into public.audit_log (
    audit_id, device_id, seq, occurred_at, actor_id, action, entity_type, entity_id, details, prev_hash, hash
  ) values (
    gen_random_uuid()::text, 'office', v_seq, v_at, v_actor, p_action, p_entity_type, p_entity_id, v_details, v_prev,
    public.office_audit_hash(v_seq, v_at, v_actor, p_action, p_entity_type, p_entity_id, v_details, v_prev)
  );
end;
$$;

-- Adds to the stock or takes from it, and writes down why. Answers whether taking it
-- away left less than nothing.
create function public.till_stock(
  p_device text, p_movement_id text, p_product_id text, p_delta bigint, p_reason text,
  p_ref_type text, p_ref_id text, p_user_id text, p_approval_id text, p_at timestamptz
) returns boolean
language plpgsql set search_path = '' as $$
declare
  v_left bigint;
begin
  insert into public.stock_on_hand as h (product_id, quantity, updated_at)
  values (p_product_id, p_delta, p_at)
  on conflict (product_id) do update
     set quantity = h.quantity + excluded.quantity, updated_at = greatest(h.updated_at, excluded.updated_at)
  returning h.quantity into v_left;
  insert into public.stock_movements (
    movement_id, device_id, product_id, quantity_delta, reason_code, ref_type, ref_id, user_id, approval_id,
    requires_review, occurred_at, created_at
  ) values (
    p_movement_id, p_device, p_product_id, p_delta, p_reason, p_ref_type, p_ref_id, p_user_id, p_approval_id,
    p_delta < 0 and v_left < 0, p_at, now()
  );
  return p_delta < 0 and v_left < 0;
end;
$$;

-- A till that was set back to an old copy of its data counts its receipts again from
-- there. Those sales count too: the number gets a mark that keeps the two apart.
create function public.till_receipt_number(p_device text, p_number text, p_sale_id text) returns text
language sql stable set search_path = '' as $$
  select p_number || case when exists (
           select 1 from public.sales s where s.device_id = p_device and s.receipt_number = p_number
         ) then '/' || left(p_sale_id, 8) else '' end;
$$;

-- ------------------------------------------------------------------
-- 3. One function for each kind of record. What they return goes into the answer.
-- ------------------------------------------------------------------
create function public.till_sale(p_device text, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_sale_id text        := p->>'saleId';
  v_number  text        := public.till_receipt_number(p_device, p->>'receiptNumber', p->>'saleId');
  v_at      timestamptz := (p->>'createdAt')::timestamptz;
  v_total   bigint      := (p->'clientTotals'->>'total')::bigint;
  v_lines   bigint;
  v_list    bigint;
  v_price   boolean;
  v_check   boolean;
  v_low     boolean := false;
  i         record;
begin
  if exists (select 1 from public.sales s where s.sale_id = v_sale_id) then return '{}'; end if;
  if coalesce(jsonb_array_length(p->'items'), 0) = 0 then raise exception 'this sale has no items'; end if;

  -- What the lines add up to, and what they would with the prices in the price list.
  -- A price that was approved for this sale stays as it is.
  select sum(x."lineTotal"), sum(l.net + round(l.net * l.tax_rate_bp / 10000))
    into v_lines, v_list
    from jsonb_to_recordset(p->'items') as x(
           "productId" text, quantity bigint, "unitPrice" bigint, discount bigint, "taxRateBp" bigint,
           "lineTotal" bigint, "priceSource" text)
    left join public.products pr on pr.product_id = x."productId"
   cross join lateral (
     select (case when x."priceSource" = 'override' then x."unitPrice" else pr.unit_price end * x.quantity
              - coalesce(x.discount, 0))::numeric as net,
            case when x."priceSource" = 'override' then x."taxRateBp" else pr.tax_rate_bp end as tax_rate_bp
   ) l;
  v_price := v_list is distinct from v_total;
  v_check := v_price or v_lines is distinct from v_total or v_number <> p->>'receiptNumber';

  insert into public.sales (
    sale_id, device_id, receipt_number, shift_id, cashier_id, customer_ref, currency,
    subtotal, discount_total, tax_total, total, kind, status, server_total, price_discrepancy, sync_state, created_at,
    payment_channel
  ) values (
    v_sale_id, p_device, v_number, p->>'shiftId', p->>'cashierId', p->>'customerRef', coalesce(p->>'currency', 'GHS'),
    (p->'clientTotals'->>'subtotal')::bigint, (p->'clientTotals'->>'discountTotal')::bigint,
    (p->'clientTotals'->>'taxTotal')::bigint, v_total, 'sale', 'completed', v_list, v_price,
    case when v_check then 'disputed' else 'synced' end, v_at,
    null -- filled in by its first payment
  );
  insert into public.sale_items (
    item_id, sale_id, product_id, sku, name, quantity, unit_price, discount, tax_rate_bp, tax, line_total, price_source, override_by
  )
  select coalesce(x."itemId", gen_random_uuid()::text), v_sale_id, x."productId", x.sku, x.name, x.quantity, x."unitPrice",
         coalesce(x.discount, 0), x."taxRateBp", x.tax, x."lineTotal", coalesce(x."priceSource", 'catalog'), x."overrideBy"
    from jsonb_to_recordset(p->'items') as x(
           "itemId" text, "productId" text, sku text, name text, quantity bigint, "unitPrice" bigint, discount bigint,
           "taxRateBp" bigint, tax bigint, "lineTotal" bigint, "priceSource" text, "overrideBy" text);
  for i in select s.product_id, s.quantity from public.sale_items s where s.sale_id = v_sale_id order by s.product_id, s.item_id loop
    v_low := public.till_stock(p_device, gen_random_uuid()::text, i.product_id, -i.quantity, 'sale', 'sale', v_sale_id,
                               p->>'cashierId', null, v_at) or v_low;
  end loop;

  return jsonb_strip_nulls(jsonb_build_object(
    'serverTotal', v_list, 'clientTotal', v_total, 'discrepancy', v_check, 'reviewFlagged', v_low,
    'receiptNumber', case when v_number <> p->>'receiptNumber' then v_number end));
end;
$$;

-- A void or a refund is a row of its own, and the goods go back into the stock.
create function public.till_sale_undone(p_device text, p_kind text, p_sale_id text, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  o        public.sales%rowtype;
  v_number text        := public.till_receipt_number(p_device, p->>'receiptNumber', p_sale_id);
  v_at     timestamptz := (p->>'createdAt')::timestamptz;
  v_total  bigint;
  v_check  boolean;
  i        record;
begin
  if exists (select 1 from public.sales s where s.sale_id = p_sale_id) then return '{}'; end if;
  select * into o from public.sales s where s.sale_id = p->>'originalSaleId' for update;
  if not found then raise exception 'waiting for the sale it belongs to' using errcode = '23503'; end if;
  if o.device_id = 'office' or o.kind <> 'sale' then raise exception 'only a sale from a till can be undone on a till'; end if;
  if o.status = 'voided' or (p_kind = 'void' and o.status <> 'completed') then
    raise exception 'this sale was already undone';
  end if;
  v_total := case p_kind when 'void' then o.total else (p->>'refundedTotal')::bigint end;
  v_check := v_number <> p->>'receiptNumber' or v_total + (
    select coalesce(sum(r.total), 0) from public.sales r where r.original_sale_id = o.sale_id and r.kind = 'refund') > o.total;

  insert into public.sales (
    sale_id, device_id, receipt_number, shift_id, cashier_id, currency,
    subtotal, discount_total, tax_total, total, kind, original_sale_id, status, sync_state, created_at, payment_channel
  ) values (
    p_sale_id, p_device, v_number, case when p ? 'shiftId' then p->>'shiftId' else o.shift_id end, p->>'userId', o.currency,
    o.subtotal, o.discount_total, o.tax_total, -- a refund's own are worked out from its lines below
    v_total, p_kind, o.sale_id, 'completed', case when v_check then 'disputed' else 'synced' end, v_at, null
  );
  if p_kind = 'void' then
    insert into public.sale_items (
      item_id, sale_id, product_id, sku, name, quantity, unit_price, discount, tax_rate_bp, tax, line_total, price_source
    )
    select gen_random_uuid()::text, p_sale_id, s.product_id, s.sku, s.name, s.quantity, s.unit_price, s.discount,
           s.tax_rate_bp, s.tax, s.line_total, s.price_source
      from public.sale_items s where s.sale_id = o.sale_id;
  else
    -- What a line doesn't say itself comes from the sale it belongs to.
    insert into public.sale_items (
      item_id, sale_id, product_id, sku, name, quantity, unit_price, discount, tax_rate_bp, tax, line_total, price_source
    )
    select coalesce(x."itemId", gen_random_uuid()::text), p_sale_id, x."productId", coalesce(x.sku, s.sku),
           coalesce(x.name, s.name), x.quantity, coalesce(x."unitPrice", s.unit_price), coalesce(x.discount, 0),
           coalesce(x."taxRateBp", s.tax_rate_bp),
           coalesce(x.tax, round(s.tax * x."lineTotal"::numeric / nullif(s.line_total, 0)), 0), x."lineTotal",
           coalesce(s.price_source, 'catalog')
      from jsonb_to_recordset(p->'lines') as x(
             "itemId" text, "productId" text, sku text, name text, quantity bigint, "unitPrice" bigint, discount bigint,
             "taxRateBp" bigint, tax bigint, "lineTotal" bigint)
      left join lateral (
        select y.* from public.sale_items y
         where y.sale_id = o.sale_id and y.product_id = x."productId" order by y.item_id limit 1
      ) s on true;
    if not found then raise exception 'this refund has no items'; end if;
    -- The money has left the shop and the goods are back, so all of it is saved. When it is
    -- more than the sale had, or its lines say something else, it is marked for a check.
    update public.sales r
       set subtotal = v_total - l.tax, discount_total = l.discount, tax_total = l.tax,
           sync_state = case when v_check or l.total <> v_total or exists (
             select 1 from public.sale_items y join public.sales t on t.sale_id = y.sale_id
              where t.sale_id = o.sale_id or t.original_sale_id = o.sale_id
              group by y.product_id having sum(case t.kind when 'sale' then y.quantity else -y.quantity end) < 0
           ) then 'disputed' else 'synced' end
      from (select sum(y.line_total) as total, sum(y.discount) as discount, sum(y.tax) as tax
              from public.sale_items y where y.sale_id = p_sale_id) l
     where r.sale_id = p_sale_id
    returning r.sync_state = 'disputed' into v_check;
  end if;
  for i in select s.product_id, s.quantity from public.sale_items s where s.sale_id = p_sale_id order by s.product_id, s.item_id loop
    perform public.till_stock(p_device, gen_random_uuid()::text, i.product_id, i.quantity, p_kind, 'sale', p_sale_id,
                              p->>'userId', null, v_at);
  end loop;

  update public.sales s
     set status = case p_kind when 'void' then 'voided' else 'refunded' end,
         voided_by     = case p_kind when 'void' then p->>'userId' end,
         voided_reason = case p_kind when 'void' then p->>'reason' end
   where s.sale_id = o.sale_id;
  return jsonb_strip_nulls(jsonb_build_object('discrepancy', v_check,
    'receiptNumber', case when v_number <> p->>'receiptNumber' then v_number end));
end;
$$;

-- pending becomes confirmed or failed, and never goes back.
create function public.till_payment(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id        text := p->>'paymentId';
  v_status    text := p->>'status';
  v_reference text := nullif(trim(p->>'providerRef'), '');
  v_method    text := p->>'method';
  v_provider  text := p->>'provider';
  v_old       public.payments%rowtype;
  v_device    text;
begin
  if v_status is null or v_status not in ('pending', 'confirmed', 'failed') then raise exception 'this payment has no status'; end if;
  select * into v_old from public.payments x where x.payment_id = v_id for update;
  if v_old.payment_id is not null then
    if v_old.status <> 'pending' or v_status = 'pending' then return '{}'; end if;
    v_method   := v_old.method;
    v_provider := v_old.provider;
  else
    select s.device_id into v_device from public.sales s where s.sale_id = p->>'saleId';
    if not found then raise exception 'waiting for the sale it belongs to' using errcode = '23503'; end if;
    if v_device = 'office' then raise exception 'money for a hire purchase contract is recorded in the office'; end if;
    -- Buying on credit brings no money in, so that is no payment.
    if coalesce(v_method, '') not in ('cash', 'mobile_money', 'card', 'bank_transfer') then
      raise exception 'this payment does not say how the money came in';
    end if;
  end if;

  -- The same lock and the same rule as in the office. Two networks may use the same number.
  if v_reference is not null and v_status <> 'failed' then
    perform pg_advisory_xact_lock(hashtextextended('payment_reference:' || v_method || ':' || upper(v_reference), 0));
    if exists (
      select 1 from public.payments x
       where x.method = v_method and upper(trim(x.provider_ref)) = upper(v_reference) and x.status <> 'failed'
         and x.payment_id <> v_id and coalesce(x.provider, v_provider, '') = coalesce(v_provider, x.provider, '')
         and not public.hp_is_reversed(x.payment_id)
    ) then
      raise exception 'transaction number % is already on another payment', v_reference;
    end if;
  end if;

  if v_old.payment_id is not null then
    update public.payments x
       set status = v_status, provider_ref = coalesce(v_reference, x.provider_ref),
           failure_reason = coalesce(p->>'failureReason', x.failure_reason), updated_at = now()
     where x.payment_id = v_id;
  else
    insert into public.payments (
      payment_id, sale_id, method, amount, status, idempotency_key, provider, provider_ref, failure_reason, created_at, updated_at
    ) values (
      v_id, p->>'saleId', v_method, (p->>'amount')::bigint, v_status, coalesce(p->>'idempotencyKey', v_id), v_provider,
      v_reference, p->>'failureReason', coalesce((p->>'createdAt')::timestamptz, now()), now()
    );
    update public.sales s
       set payment_channel = case v_method when 'cash' then 'cash' when 'mobile_money' then 'momo' end
     where s.sale_id = p->>'saleId' and s.payment_channel is null and v_method in ('cash', 'mobile_money');
  end if;
  if v_status = 'confirmed' then
    update public.sales s set sync_state = 'disputed'
     where s.sale_id = coalesce(v_old.sale_id, p->>'saleId')
       and s.total < (select sum(x.amount) from public.payments x where x.sale_id = s.sale_id and x.status = 'confirmed');
  end if;
  return '{}';
end;
$$;

create function public.till_goods_received(p_device text, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  i record;
begin
  for i in select x."productId" as product_id, x.quantity
             from jsonb_to_recordset(p->'lines') as x("productId" text, quantity bigint) order by x."productId" loop
    perform public.till_stock(p_device, gen_random_uuid()::text, i.product_id, i.quantity, 'goods_received', 'goods_received',
                              p->>'grnId', p->>'receivedBy', null, (p->>'receivedAt')::timestamptz);
  end loop;
  return '{}';
end;
$$;

create function public.till_stock_change(p_device text, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from public.stock_movements m where m.movement_id = p->>'movementId') then return '{}'; end if;
  return jsonb_build_object('reviewFlagged', public.till_stock(
    p_device, p->>'movementId', p->>'productId', (p->>'quantityDelta')::bigint, p->>'reasonCode', 'manual', null,
    p->>'userId', p->>'approvalId', (p->>'occurredAt')::timestamptz));
end;
$$;

create function public.till_shift(p_type text, p_device text, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
begin
  if p_type = 'shift.opened' then
    insert into public.shifts (shift_id, device_id, user_id, opened_at, opening_float, status)
    values (p->>'shiftId', p_device, p->>'userId', (p->>'openedAt')::timestamptz, (p->>'openingFloat')::bigint, 'open')
    on conflict (shift_id) do nothing;
    return '{}';
  end if;
  update public.shifts s
     set closed_at = (p->>'closedAt')::timestamptz, cash_count = (p->>'cashCount')::bigint,
         expected_cash = (p->>'expected')::bigint, variance = (p->>'variance')::bigint, status = 'closed'
   where s.shift_id = p->>'shiftId' and s.status = 'open';
  if not found and not exists (select 1 from public.shifts s where s.shift_id = p->>'shiftId') then
    raise exception 'waiting for the start of this shift' using errcode = '23503';
  end if;
  return '{}';
end;
$$;

-- Names and roles only: a PIN or password that comes along is not looked at. For staff
-- and products the later edit counts. An edit from a till whose clock runs ahead counts as
-- made now, or it would shut out every edit after it.
create function public.till_staff(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
begin
  if starts_with(p->>'user_id', 'office:') then raise exception 'office staff are changed in the office'; end if;
  insert into public.users as u (user_id, full_name, role, is_active, created_at, updated_at)
  values (p->>'user_id', p->>'full_name', p->>'role', coalesce(p->>'is_active', '1') in ('1', 'true'),
          (p->>'created_at')::timestamptz, least((p->>'updated_at')::timestamptz, now()))
  on conflict (user_id) do update
     set full_name = excluded.full_name, role = excluded.role, is_active = excluded.is_active, updated_at = excluded.updated_at
   where excluded.updated_at >= u.updated_at;
  return '{}';
end;
$$;

-- The till looks after its products. Only the price can change in the office too, and
-- there the later change counts, whatever else was edited on the till since. A till that
-- doesn't say when it set the price leaves the office's alone. The till's clock may be wrong,
-- so its times are moved by what it said the time was when it sent them (p_sent_at).
create function public.till_product(p_device text, p jsonb, p_sent_at timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id     text        := p->>'product_id';
  v_ahead  interval    := coalesce(p_sent_at, now()) - now();
  v_at     timestamptz := least((p->>'updated_at')::timestamptz - v_ahead, now());
  v_priced timestamptz := (p->>'price_set_at')::timestamptz - v_ahead;
  v_office timestamptz;
begin
  if exists (select 1 from public.products x where x.sku = trim(p->>'sku') and x.product_id <> v_id) then
    raise exception 'product code % is already on another product', trim(p->>'sku');
  end if;
  perform 1 from public.products x where x.product_id = v_id for update;
  select max(a.created_at) into v_office from public.product_price_audit a where a.product_id = v_id;
  insert into public.products as x (
    product_id, device_id, sku, name, unit_price, cost_price, tax_rate_bp, low_stock_threshold, is_active, version, created_at, updated_at
  ) values (
    v_id, p_device, trim(p->>'sku'), coalesce(nullif(trim(p->>'name'), ''), trim(p->>'sku')), (p->>'unit_price')::bigint,
    (p->>'cost_price')::bigint, (p->>'tax_rate_bp')::bigint, (p->>'low_stock_threshold')::bigint,
    coalesce(p->>'is_active', '1') in ('1', 'true'), greatest(coalesce((p->>'version')::bigint, 1), 1),
    (p->>'created_at')::timestamptz, v_at
  )
  on conflict (product_id) do update
     set sku = excluded.sku, name = excluded.name, cost_price = excluded.cost_price, tax_rate_bp = excluded.tax_rate_bp,
         low_stock_threshold = excluded.low_stock_threshold, is_active = excluded.is_active, version = excluded.version,
         updated_at = excluded.updated_at,
         unit_price = case when v_office > least(v_priced, now()) or v_office is not null and v_priced is null
                           then x.unit_price else excluded.unit_price end
   where excluded.updated_at >= x.updated_at;
  return '{}';
end;
$$;

-- Customers, private details and witnesses, typed in on a till. A manager has to have
-- approved it there, and the activity log names both people.
create function public.till_customer(p_type text, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_customer_id uuid := (p->>'customerId')::uuid;
  v_staff_no    text := nullif(trim(p->>'staffNumber'), '');
  v_by          text := p->>'enteredBy';
  v_approver    text := p->>'approvedBy';
  v_role        text;
begin
  if v_by is null or v_approver is null then raise exception 'a manager has to approve this'; end if;
  if not exists (select 1 from public.users u where u.user_id = v_by) then
    raise exception 'waiting for the member of staff' using errcode = '23503';
  end if;
  select u.role into v_role from public.users u where u.user_id = v_approver;
  if not found then raise exception 'waiting for the member of staff' using errcode = '23503'; end if;
  if v_role not in ('manager', 'admin') then raise exception 'a manager has to approve this'; end if;
  if p_type <> 'customer.added' and not exists (select 1 from public.customers c where c.customer_id = v_customer_id) then
    raise exception 'waiting for the customer' using errcode = '23503';
  end if;
  perform set_config('till.entered_by', v_by, true), set_config('till.approved_by', v_approver, true);

  if p_type = 'customer.added' then
    if not exists (select 1 from public.customers c where c.customer_id = v_customer_id) then
      if exists (select 1 from public.customers c where public.staff_key(c.staff_number) = public.staff_key(v_staff_no)) then
        raise exception 'staff number % already belongs to a customer: find that customer in the list', v_staff_no;
      end if;
      insert into public.customers (customer_id, staff_number, full_name, company, phone, email)
      values (v_customer_id, v_staff_no, nullif(trim(p->>'fullName'), ''), nullif(trim(p->>'company'), ''),
              nullif(trim(p->>'phone'), ''), nullif(trim(p->>'email'), ''));
    end if;
  elsif p_type = 'customer.private_saved' then
    perform public.private_details_save(v_by, v_customer_id, p->>'ghanaCard', p->>'districtStation');
  else
    perform public.witness_save(v_by, (p->>'witnessId')::uuid, v_customer_id, (p->>'contractId')::uuid, p->>'fullName',
      p->>'phone', p->>'ghanaCard', p->>'address', (p->>'formSignedOn')::date, v_approver);
  end if;
  perform set_config('till.entered_by', '', true), set_config('till.approved_by', '', true);
  return '{}';
end;
$$;

-- ------------------------------------------------------------------
-- 4. One record, and its answer
-- ------------------------------------------------------------------
create function public.till_apply(p_event jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id         text  := p_event->>'eventId';
  v_device     text  := p_event->>'deviceId';
  v_type       text  := p_event->>'eventType';
  p            jsonb := p_event->'payload';
  v_answer     jsonb;
  v_state      text;
  v_message    text;
  v_constraint text;
begin
  -- The ID is taken first. When the rest fails, it is given back.
  insert into public.processed_events (event_id, device_id, seq, event_type, aggregate_id, payload, applied_at, result)
  values (v_id, v_device, (p_event->>'seq')::bigint, v_type, p_event->>'aggregateId', '{}', now(), '{}')
  on conflict (event_id) do nothing;
  if not found then
    select e.result into v_answer from public.processed_events e where e.event_id = v_id;
    return v_answer || jsonb_build_object('eventId', v_id, 'status', 'duplicate');
  end if;
  if v_device = 'office' then raise exception 'this record does not come from a till'; end if;

  v_answer := case v_type
    when 'sale.created'           then public.till_sale(v_device, p)
    when 'sale.voided'            then public.till_sale_undone(v_device, 'void', p->>'voidSaleId', p)
    when 'sale.refunded'          then public.till_sale_undone(v_device, 'refund', p->>'refundSaleId', p)
    when 'payment.updated'        then public.till_payment(p)
    when 'goods_received.created' then public.till_goods_received(v_device, p)
    when 'stock.movement'         then public.till_stock_change(v_device, p)
    when 'shift.opened'           then public.till_shift(v_type, v_device, p)
    when 'shift.closed'           then public.till_shift(v_type, v_device, p)
    when 'user.upserted'          then public.till_staff(p)
    when 'product.upserted'       then public.till_product(v_device, p, (p_event->>'sentAt')::timestamptz)
    when 'customer.added'         then public.till_customer(v_type, p)
    when 'customer.private_saved' then public.till_customer(v_type, p)
    when 'hp.witness_saved'       then public.till_customer(v_type, p)
  end;
  if v_answer is null then raise exception 'this kind of record is not known here yet'; end if;
  v_answer := v_answer || jsonb_build_object('eventId', v_id, 'status', 'applied');
  update public.processed_events e set result = v_answer where e.event_id = v_id;
  return v_answer;
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_message = message_text, v_constraint = constraint_name;
  -- The database's own trouble (a clash between two calls, no memory, shutting down) says
  -- nothing about the record: the whole call fails, and the till sends it again.
  if left(v_state, 2) in ('40', '53', '55', '57', '58', 'XX') then raise; end if;
  -- The database's own messages can hold values, so only their code is passed on.
  return jsonb_build_object(
    'eventId', v_id,
    'status', case v_state when '23503' then 'waiting' else 'refused' end,
    'reason', case
      when v_state = 'P0001' or v_constraint = '' and v_state = '23503' then v_message
      when v_state = '23503' then 'waiting for the ' || case
        when v_constraint like '%product%' then 'product'
        when v_constraint like '%shift%'   then 'start of the shift'
        when v_constraint like '%cashier%' or v_constraint like '%user%' then 'member of staff'
        else 'record it belongs to' end
      else rtrim('the database refused this record (' || v_state || ' ' || v_constraint) || ')'
    end);
end;
$$;

-- ------------------------------------------------------------------
-- 5. The two functions a till server may call
-- ------------------------------------------------------------------
-- p_events: [{eventId, deviceId, seq, eventType, aggregateId, payload, sentAt}], in the order
-- things happened. sentAt is what the till's clock says when it sends them. The answer has one
-- result per record, in the same order.
create function public.till_push(p_secret text, p_events jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c_logged  constant text[] := array['customer.added', 'customer.private_saved', 'hp.witness_saved'];
  v_answers jsonb := '{}';
  v_answer  jsonb;
  v_logged  boolean;
  v_more    boolean;
  e         record;
begin
  perform public.till_check_key(p_secret);
  if (case jsonb_typeof(p_events) when 'array' then jsonb_array_length(p_events) > 200 else true end) then
    raise exception 'send a list of at most 200 records';
  end if;
  if exists (select 1 from jsonb_array_elements(p_events) x where coalesce(x->>'eventId', '') = '') then
    raise exception 'every record needs an ID';
  end if;

  -- Records that write in the activity log come last, because every office function locks
  -- that log last. Before them their customers are locked, in the order of their IDs.
  foreach v_logged in array array[false, true] loop
    if v_logged then
      perform 1 from public.customers c
       where c.customer_id::text in (
         select x->'payload'->>'customerId' from jsonb_array_elements(p_events) x where x->>'eventType' = any (c_logged))
       order by c.customer_id for no key update;
    end if;
    -- What had to wait for something later in the list gets another try.
    for v_round in 1..3 loop
      v_more := false;
      for e in
        select x.value as event from jsonb_array_elements(p_events) with ordinality x (value, place)
         where coalesce(x.value->>'eventType' = any (c_logged), false) = v_logged
           and coalesce(v_answers->(x.value->>'eventId')->>'status', 'waiting') = 'waiting'
         order by x.place
      loop
        v_answer  := public.till_apply(e.event);
        v_answers := v_answers || jsonb_build_object(e.event->>'eventId', v_answer);
        v_more    := v_more or v_answer->>'status' = 'applied';
      end loop;
      exit when not v_more;
    end loop;
  end loop;

  return jsonb_build_object('at', now(), 'results', (
    select coalesce(jsonb_agg(v_answers->(x.value->>'eventId') order by x.place), '[]')
      from jsonb_array_elements(p_events) with ordinality x (value, place)));
end;
$$;

-- stock: what the office changed since p_since, each with an ID, so the till can ask for an
-- overlap and still do each one once. Without p_since there is nothing: a till starts with its
-- own stock. copy: how things stand now, left out when it is still the one the till has
-- (p_copy_id):
--   prices     of every item whose price the office ever changed, the price that counts now,
--              whoever set it. The till takes it over;
--   contracts  the shop's paper form, telephone and district or station included: a till
--              shows it to managers and admins only, and writes down who opened it;
--   the rest   private details in it are masked.
create function public.till_pull(p_secret text, p_since timestamptz, p_copy_id text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_copy    jsonb;
  v_copy_id text;
begin
  perform public.till_check_key(p_secret);
  perform public.hp_refresh_status();
  v_copy := jsonb_build_object(
    'contracts', public.hp_list(),
    'payroll', (
      select coalesce(jsonb_agg(to_jsonb(m) order by m.deduction_month desc, m.full_name, m.deduction_id), '[]')
        from public.payroll_month_overview m
       where m.deduction_month between to_char(public.shop_today() - interval '12 months', 'YYYY-MM')
                                   and to_char(public.shop_today() + interval '1 month', 'YYYY-MM')),
    'customers', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'customer_id', c.customer_id, 'staff_number', c.staff_number, 'full_name', c.full_name, 'company', c.company,
               'phone', public.mask_private('phone', c.phone), 'is_active', c.is_active
             ) order by c.full_name, c.customer_id), '[]')
        from public.customers c),
    'private', public.private_details_masked(),
    'prices', (
      select coalesce(jsonb_agg(jsonb_build_object('productId', x.product_id, 'price', x.unit_price, 'changeId', a.audit_id)
               order by x.product_id), '[]')
        from (select distinct on (l.product_id) l.product_id, l.audit_id
                from public.product_price_audit l order by l.product_id, l.created_at desc, l.audit_id) a
        join public.products x on x.product_id = a.product_id));
  v_copy_id := md5(v_copy::text);
  return jsonb_build_object(
    'at', now(),
    'stock', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'changeId', m.movement_id, 'productId', m.product_id, 'quantityDelta', m.quantity_delta,
               'reasonCode', m.reason_code, 'refId', m.ref_id, 'at', m.created_at) order by m.created_at, m.movement_id), '[]')
        from public.stock_movements m where m.device_id = 'office' and m.created_at >= p_since),
    'copyId', v_copy_id,
    'copy', case when v_copy_id is distinct from p_copy_id then v_copy end);
end;
$$;

-- ------------------------------------------------------------------
-- 6. The dashboard: voided sales don't count, and a refund takes its profit back
-- ------------------------------------------------------------------
create or replace view public.dashboard_sales_daily
with (security_invoker = true) as
with sales_daily as (
  select
    (s.created_at at time zone 'UTC')::date                             as day,
    count(*) filter (where s.kind = 'sale')                             as sales_count,
    coalesce(sum(s.total)          filter (where s.kind = 'sale'), 0)   as revenue,
    coalesce(sum(s.discount_total) filter (where s.kind = 'sale'), 0)   as discounts,
    coalesce(sum(s.tax_total)      filter (where s.kind = 'sale'), 0)   as tax,
    coalesce(sum(s.total)          filter (where s.kind = 'refund'), 0) as refunds_total
  from public.sales s
  where s.kind in ('sale', 'refund') and s.status <> 'voided'
  group by 1
),
profit_daily as (
  select
    (s.created_at at time zone 'UTC')::date                             as day,
    coalesce(sum(case s.kind when 'refund' then -1 else 1 end
                 * (si.line_total - si.tax - si.quantity * p.cost_price)), 0) as gross_profit
  from public.sales s
  join public.sale_items si on si.sale_id = s.sale_id
  join public.products p    on p.product_id = si.product_id
  where s.kind in ('sale', 'refund') and s.status <> 'voided'
  group by 1
)
select
  d.day,
  d.sales_count,
  d.revenue,
  d.discounts,
  d.tax,
  d.refunds_total,
  coalesce(g.gross_profit, 0) as gross_profit
from sales_daily d
left join profit_daily g on g.day = d.day;

-- ------------------------------------------------------------------
-- 7. Who may run what
-- ------------------------------------------------------------------
revoke execute on function
  public.shop_key_hash(text),
  public.admin_create_shop_key(uuid, text),
  public.admin_cancel_shop_key(uuid),
  public.admin_shop_keys(),
  public.till_check_key(text),
  public.till_stock(text, text, text, bigint, text, text, text, text, text, timestamptz),
  public.till_receipt_number(text, text, text),
  public.till_sale(text, jsonb),
  public.till_sale_undone(text, text, text, jsonb),
  public.till_payment(jsonb),
  public.till_goods_received(text, jsonb),
  public.till_stock_change(text, jsonb),
  public.till_shift(text, text, jsonb),
  public.till_staff(jsonb),
  public.till_product(text, jsonb, timestamptz),
  public.till_customer(text, jsonb),
  public.till_apply(jsonb),
  public.till_push(text, jsonb),
  public.till_pull(text, timestamptz, text)
from public, anon, authenticated, service_role;

grant execute on function
  public.admin_create_shop_key(uuid, text),
  public.admin_cancel_shop_key(uuid),
  public.admin_shop_keys()
to authenticated;

-- The only two functions the public key can run. Both ask for the shop's secret first.
grant execute on function
  public.till_push(text, jsonb),
  public.till_pull(text, timestamptz, text)
to anon;
