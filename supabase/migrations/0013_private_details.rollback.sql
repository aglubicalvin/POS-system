-- 0013_private_details.rollback.sql
-- Reverts migration 0013_private_details.sql: the two private tables and their functions go,
-- and of the changes to a customer only a changed staff number is logged, as in 0010.
--
-- It refuses, and changes nothing, once a private detail or a witness has been saved:
-- there is nowhere else to keep them. The activity log keeps its rows.
--
-- All of it is one statement. So whatever runs this file undoes everything or nothing, and
-- nobody can save a detail between the check at the top and the end.

do $rollback$
begin
  -- Whoever is saving one right now finishes first, so nothing is missed. Every change to
  -- these details starts with a lock on its customer.
  lock table public.customers in access exclusive mode;
  if exists (select 1 from public.customer_private_details
              where ghana_card is not null or district_station is not null)
     or exists (select 1 from public.hire_purchase_witnesses where removed_at is null) then
    raise exception 'private details or witnesses would be lost: nothing was undone';
  end if;

drop trigger customers_log_change on public.customers;
create or replace function public.customers_log_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.office_audit('customer.changed', 'customer', new.customer_id::text, jsonb_build_object(
    'fields', jsonb_build_array('staff_number'),
    'staff_number', jsonb_build_object('from', old.staff_number, 'to', new.staff_number)));
  return null;
end;
$$;
create trigger customers_log_change
  after update on public.customers
  for each row when (old.staff_number is distinct from new.staff_number)
  execute function public.customers_log_change();

drop function public.office_hp_list();
drop function public.office_private_details_masked(uuid);
drop function public.office_remove_witness(uuid);
drop function public.office_save_witness(uuid, uuid, uuid, text, text, text, text, date);
drop function public.office_save_private_details(uuid, text, text);
drop function public.office_read_private_details(uuid);
drop function public.hp_list();
drop function public.private_details_masked(uuid);
drop function public.witness_save(text, uuid, uuid, uuid, text, text, text, text, date, text);
drop function public.private_details_save(text, uuid, text, text);
drop function public.person_name(text);
drop function public.mask_private(text, text);
drop function public.clean_ghana_card(text);

drop table public.hire_purchase_witnesses;
drop table public.customer_private_details;
end;
$rollback$;
