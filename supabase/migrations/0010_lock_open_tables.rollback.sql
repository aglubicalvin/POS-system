-- 0010_lock_open_tables.rollback.sql
-- Reverts migration 0010_lock_open_tables.sql: signed-in users get the 14
-- tables back as they were, without access rules.
--
-- WARNING: after this, anyone who can sign in can read the staff PIN hashes in
-- `users`. If one screen broke, add a policy for that one table in a new
-- migration instead.
--
-- Two parts of 0010 stay, on purpose:
--   - the public key (`anon`) gets nothing back. Nothing in this repo reads a
--     table with it, and giving it back would publish the PIN hashes;
--   - tables added later still start closed, as Supabase does by itself since
--     30 October 2026.

drop policy if exists stock_movements_admin_read on public.stock_movements;

grant select, insert, update, delete on
  public.users,
  public.devices,
  public.device_tokens,
  public.device_sync_state,
  public.shifts,
  public.stock_movements,
  public.suppliers,
  public.goods_received,
  public.goods_received_items,
  public.receipt_counters,
  public.outbox,
  public.processed_events,
  public.pending_events,
  public.rejected_events
to authenticated;

alter table public.users                disable row level security;
alter table public.devices              disable row level security;
alter table public.device_tokens        disable row level security;
alter table public.device_sync_state    disable row level security;
alter table public.shifts               disable row level security;
alter table public.stock_movements      disable row level security;
alter table public.suppliers            disable row level security;
alter table public.goods_received       disable row level security;
alter table public.goods_received_items disable row level security;
alter table public.receipt_counters     disable row level security;
alter table public.outbox               disable row level security;
alter table public.processed_events     disable row level security;
alter table public.pending_events       disable row level security;
alter table public.rejected_events      disable row level security;
