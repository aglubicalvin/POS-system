-- 0016_customer_at_sale.rollback.sql
-- Reverts migration 0016_customer_at_sale.sql: `till_customer` is the one of migration 0014
-- again, and every new customer needs a manager. Customers that cashiers added stay. Those that
-- still wait on a till are refused from now on, and a manager sees them in the sync's error list.

do $rollback$
begin
create or replace function public.till_customer(p_type text, p jsonb) returns jsonb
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
end;
$rollback$;
