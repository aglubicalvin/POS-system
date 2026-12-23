-- 0015_payroll_take_back.rollback.sql
-- Reverts migration 0015_payroll_take_back.sql: payroll money can no longer be taken back.
--
-- It refuses, and changes nothing, once a line was taken back: who did it and why would be
-- lost, and the same line could not be recorded once more.
--
-- All of it is one statement. So whatever runs this file undoes everything or nothing, and
-- nobody can take a line back between the check at the top and the end.

do $rollback$
begin
  -- Whoever is taking one back right now finishes first, so nothing is missed.
  lock table public.payroll_report_lines, public.payroll_take_backs in access exclusive mode;
  if exists (select 1 from public.payroll_take_backs) then
    raise exception 'payroll money was taken back, and that would be lost: nothing was undone';
  end if;

drop function public.admin_take_back_payroll_line(uuid, uuid, text);

-- As 0012 made it.
create or replace function public.payroll_booking_id(p_line_id uuid, p_contract_id uuid) returns uuid
language sql stable set search_path = '' as $$
  select md5(p_line_id::text || p_contract_id::text)::uuid;
$$;

drop table public.payroll_take_backs;
end;
$rollback$;
