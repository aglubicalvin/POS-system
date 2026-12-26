-- 0015_payroll_take_back.rollback.sql
-- Reverts migration 0015_payroll_take_back.sql: payroll money can no longer be taken back.
--
-- It refuses, and changes nothing, once a line was taken back: who did it and why would be
-- lost, and the same line could not be recorded once more.
--
-- All of it is one statement. So whatever runs this file undoes everything or nothing, and
-- nobody can take a line back between the check at the top and the end. If it stops with
-- "could not obtain lock", somebody was using payroll just then: run it again.

do $rollback$
begin
  -- Whoever is taking one back right now finishes first, so nothing is missed.
  perform public.payroll_lock();
  -- Every payroll function reads profiles and then waits for this lock. Waiting for them here
  -- would be a deadlock.
  lock table public.profiles, public.payroll_receipts, public.payroll_report_lines, public.payroll_take_backs
    in access exclusive mode nowait;
  if exists (select 1 from public.payroll_take_backs) then
    raise exception 'payroll money was taken back, and that would be lost: nothing was undone';
  end if;

drop function public.admin_take_back_payroll_line(uuid, uuid, uuid, text);

-- These two and the check are as 0012 made them.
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

create or replace function public.payroll_booking_id(p_line_id uuid, p_contract_id uuid) returns uuid
language sql stable set search_path = '' as $$
  select md5(p_line_id::text || p_contract_id::text)::uuid;
$$;

alter table public.payroll_receipts drop constraint payroll_receipts_transfer_total_check;
alter table public.payroll_receipts add constraint payroll_receipts_check check (transfer_total >= total);

drop table public.payroll_take_backs;
end;
$rollback$;
