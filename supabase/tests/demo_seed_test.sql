-- Local demo seed (#10, supabase/seed.sql): the demo race's shape, and that the seed itself
-- grants nobody access. Holds both right after `db reset` and after `pnpm demo:setup` (which
-- only adds the 20 demo accounts as owners). Account sign-in and the privacy of the snapshot
-- through the real API are tested in tests/integration (demo-environment.test.ts).
-- Runs inside a transaction that is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

select is(
  (select count(*)::integer from public.races
    where id = 'd0000000-0000-4000-8000-000000000002' and is_published
      and organization_id = 'd0000000-0000-4000-8000-000000000001'),
  1, 'the demo race exists and is published');

select is(
  (select count(*)::integer from public.participants
    where race_id = 'd0000000-0000-4000-8000-000000000002'),
  20, 'the demo race has 20 participants');

select is(
  (select count(*)::integer from public.participants
    where race_id = 'd0000000-0000-4000-8000-000000000002' and visibility = 'public'
      and right(id::text, 2)::integer between 1 and 15),
  15, 'runners 01-15 are public');

select is(
  (select count(*)::integer from public.participants
    where race_id = 'd0000000-0000-4000-8000-000000000002' and visibility = 'private'
      and right(id::text, 2)::integer between 16 and 20),
  5, 'runners 16-20 are private');

select is(
  (select count(*)::integer from public.devices d
     join public.participants p on p.id = d.participant_id
    where p.race_id = 'd0000000-0000-4000-8000-000000000002'
      and d.source_type = 'simulator' and d.revoked_at is null
      and d.id = format('d2000000-0000-4000-8000-%s', right(p.id::text, 12))::uuid),
  20, 'each participant has exactly its own simulator device');

select is(
  (select count(*)::integer from public.participants
    where race_id = 'd0000000-0000-4000-8000-000000000002'
      and user_id is not null
      and user_id <> format('d3000000-0000-4000-8000-%s', right(id::text, 12))::uuid),
  0, 'an entry is owned by nobody or by its own demo account only');

select is(
  (select count(*)::integer from public.participants
    where race_id = 'd0000000-0000-4000-8000-000000000002' and ownership_released_at is not null),
  0, 'no demo entry is released');

select is(
  (select count(*)::integer from public.participants p
    where p.race_id = 'd0000000-0000-4000-8000-000000000002'
      and p.display_name !~ '^Demo Runner [0-9]{2}$'),
  0, 'display names are synthetic');

-- Without a session, nothing of the demo race is visible (only the 15 public runners are, once
-- they have positions; see the integration test).
set local role anon;
select throws_ok(
  $$ select * from public.get_race_snapshot('d0000000-0000-4000-8000-000000000002') $$,
  '42501', null, 'the anon role cannot call get_race_snapshot');
reset role;

select * from finish();
rollback;
