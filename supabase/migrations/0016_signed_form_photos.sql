-- 0016_signed_form_photos.sql
-- A photo of the signed hire purchase form, as the owner decided on 22 December 2026. It
-- shows names, card numbers, an address and signatures, so the rules of 0013 hold for it:
--   - nobody can read or write the table directly, not even an admin;
--   - only a manager or an admin adds, opens or removes a photo, and each time goes in the
--     activity log;
--   - removing a photo, or its witness, removes it for good. No photo takes the place of
--     another by itself: somebody removes the first one.
--
-- The office page draws the photo anew before it sends it. That makes it small, and drops
-- the place and time the camera wrote into it. The database takes a JPEG of up to 500 KB.
--
-- Apply order: after 0015. Rollback: 0016_signed_form_photos.rollback.sql.

create table public.hire_purchase_form_photos (
  photo_id   uuid primary key, -- the ID of the request that added it
  witness_id uuid not null references public.hire_purchase_witnesses (witness_id),
  -- Empty once it is removed. The row stays, so that request sent again can't bring it back.
  photo      bytea check (octet_length(photo) <= 512000 and substr(photo, 1, 3) = '\xffd8ff'),
  added_by   text not null,
  added_at   timestamptz not null default now()
);
create unique index hire_purchase_form_photos_one on public.hire_purchase_form_photos (witness_id) where photo is not null;
-- A JPEG doesn't get smaller, so don't try.
alter table public.hire_purchase_form_photos alter column photo set storage external;

-- No policy and no grant: with row level security on, that closes it to everyone.
alter table public.hire_purchase_form_photos enable row level security;

-- The witness of a photo, for a manager or an admin, with the customer held.
create function public.form_photo_witness(p_witness_id uuid) returns public.hire_purchase_witnesses
language plpgsql set search_path = '' as $$
declare
  w public.hire_purchase_witnesses%rowtype;
begin
  if not public.is_manager() then
    raise exception 'only a manager or an admin may use the photo of a signed form' using errcode = '42501';
  end if;
  -- Customers before witnesses, as everything in 0013 takes them, so nobody waits in a circle.
  lock table public.customers in row share mode;
  select * into w from public.hire_purchase_witnesses x where x.witness_id = p_witness_id;
  perform 1 from public.customers c where c.customer_id = w.customer_id for no key update;
  select * into w from public.hire_purchase_witnesses x where x.witness_id = p_witness_id and x.removed_at is null;
  if not found then raise exception 'witness not found'; end if;
  return w;
end;
$$;

-- Adds the photo. The same request again changes nothing, also when the photo was removed since.
create function public.office_save_form_photo(p_request_id uuid, p_witness_id uuid, p_photo text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  w       public.hire_purchase_witnesses%rowtype := public.form_photo_witness(p_witness_id);
  v_photo bytea;
begin
  if exists (select 1 from public.hire_purchase_form_photos p where p.photo_id = p_request_id and p.witness_id = p_witness_id) then
    return;
  end if;
  if exists (select 1 from public.hire_purchase_form_photos p where p.witness_id = p_witness_id and p.photo is not null) then
    raise exception 'there is a photo already: show the private details again to see it';
  end if;
  if w.form_signed_on is null then raise exception 'save the date on the form first'; end if;
  begin
    v_photo := decode(p_photo, 'base64');
  exception when invalid_parameter_value then
    v_photo := null;
  end;
  if v_photo is null or substr(v_photo, 1, 3) <> '\xffd8ff' then raise exception 'this is not a photo'; end if;
  if octet_length(v_photo) > 512000 then raise exception 'the photo is too big'; end if;

  insert into public.hire_purchase_form_photos (photo_id, witness_id, photo, added_by)
  values (p_request_id, p_witness_id, v_photo, auth.uid()::text);
  perform public.office_audit('hp.form_photo_saved', 'hire_purchase_witness', p_witness_id::text,
    jsonb_build_object('customer_id', w.customer_id, 'contract_id', w.contract_id));
end;
$$;

create function public.office_open_form_photo(p_witness_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  w       public.hire_purchase_witnesses%rowtype := public.form_photo_witness(p_witness_id);
  v_photo bytea;
begin
  select p.photo into v_photo from public.hire_purchase_form_photos p where p.witness_id = p_witness_id and p.photo is not null;
  if not found then raise exception 'there is no photo of this form'; end if;
  perform public.office_audit('hp.form_photo_opened', 'hire_purchase_witness', p_witness_id::text,
    jsonb_build_object('customer_id', w.customer_id, 'contract_id', w.contract_id));
  return translate(encode(v_photo, 'base64'), E'\n', '');
end;
$$;

-- Removes the photo that the page showed. Another one that came since stays.
create function public.office_remove_form_photo(p_witness_id uuid, p_photo_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  w public.hire_purchase_witnesses%rowtype := public.form_photo_witness(p_witness_id);
begin
  update public.hire_purchase_form_photos p set photo = null
   where p.photo_id = p_photo_id and p.witness_id = p_witness_id and p.photo is not null;
  if not found then return; end if; -- pressed twice
  perform public.office_audit('hp.form_photo_removed', 'hire_purchase_witness', p_witness_id::text,
    jsonb_build_object('customer_id', w.customer_id, 'contract_id', w.contract_id));
end;
$$;

-- A removed witness leaves no photo behind.
create function public.witness_drop_photo() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.hire_purchase_form_photos p set photo = null where p.witness_id = new.witness_id and p.photo is not null;
  if found then
    perform public.office_audit('hp.form_photo_removed', 'hire_purchase_witness', new.witness_id::text,
      jsonb_build_object('customer_id', new.customer_id, 'contract_id', old.contract_id));
  end if;
  return null;
end;
$$;
create trigger hire_purchase_witnesses_drop_photo after update on public.hire_purchase_witnesses
  for each row when (new.removed_at is not null) execute function public.witness_drop_photo();

-- As in 0013, and says of each witness whether there is a photo.
create or replace function public.office_read_private_details(p_customer_id uuid) returns jsonb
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
                      'form_checked_at', w.form_checked_at,
                      'photo_id', p.photo_id, 'photo_added_by', public.person_name(p.added_by), 'photo_added_at', p.added_at
                    ) order by w.updated_at, w.witness_id), '[]')
               from public.hire_purchase_witnesses w
               left join public.hire_purchase_form_photos p on p.witness_id = w.witness_id and p.photo is not null
              where w.customer_id = c.customer_id and w.removed_at is null))
    into v_details
    from public.customers c left join public.customer_private_details d on d.customer_id = c.customer_id
   where c.customer_id = p_customer_id;
  if not found then raise exception 'customer not found'; end if;
  perform public.office_audit('customer.private_opened', 'customer', p_customer_id::text,
    jsonb_build_object('witnesses', jsonb_array_length(v_details->'witnesses')));
  return v_details;
end;
$$;

revoke execute on function
  public.form_photo_witness(uuid),
  public.office_save_form_photo(uuid, uuid, text),
  public.office_open_form_photo(uuid),
  public.office_remove_form_photo(uuid, uuid),
  public.witness_drop_photo()
from public, anon, authenticated, service_role;

grant execute on function
  public.office_save_form_photo(uuid, uuid, text),
  public.office_open_form_photo(uuid),
  public.office_remove_form_photo(uuid, uuid)
to authenticated;
