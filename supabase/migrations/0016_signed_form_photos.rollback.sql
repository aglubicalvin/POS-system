-- 0016_signed_form_photos.rollback.sql
-- Reverts migration 0016_signed_form_photos.sql: the photos and their functions go.
--
-- It refuses, and changes nothing, while there is a photo: there is nowhere else to keep
-- it. Remove the photos in the office pages first. The activity log keeps its rows.
--
-- All of it is one statement. So whatever runs this file undoes everything or nothing, and
-- nobody can add a photo between the check at the top and the end. If it stops with
-- "could not obtain lock", somebody was using a witness just then: run it again.

do $rollback$
begin
  -- Whoever is adding one right now finishes first, so nothing is missed. That starts with
  -- a lock on the customer.
  lock table public.customers in access exclusive mode;
  if exists (select 1 from public.hire_purchase_form_photos where photo is not null) then
    raise exception 'photos of signed forms would be lost: nothing was undone';
  end if;
  -- Removing a witness reads the witness and then waits for the customer. Waiting for that
  -- here would be a deadlock.
  lock table public.hire_purchase_witnesses, public.hire_purchase_form_photos in access exclusive mode nowait;

drop trigger hire_purchase_witnesses_drop_photo on public.hire_purchase_witnesses;
drop function public.witness_drop_photo();
drop function public.office_remove_form_photo(uuid, uuid);
drop function public.office_open_form_photo(uuid);
drop function public.office_save_form_photo(uuid, uuid, text);
drop function public.form_photo_witness(uuid);

-- As in 0013.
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

drop table public.hire_purchase_form_photos;
end;
$rollback$;
