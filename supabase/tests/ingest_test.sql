-- Ingest v1 (#9): privileges, ownership, per-event rules, idempotency, upload deadline, rate
-- limits, immutable assignments and transaction safety. Synthetic data only. Runs inside a
-- transaction that is rolled back; now() is fixed for the whole transaction.
-- Concurrency (parallel sessions) is tested in tests/integration.
begin;
create extension if not exists pgtap with schema extensions;
select plan(76);

-- ---------------------------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------------------------
create temp table realtime_before as select count(*) as n from realtime.messages;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000e1', 'runner-one@example.test'),
  ('00000000-0000-0000-0000-0000000000e2', 'runner-two@example.test'),
  ('00000000-0000-0000-0000-0000000000e3', 'no-entry@example.test'),
  ('00000000-0000-0000-0000-0000000000e4', 'later-claimer@example.test');

insert into public.organizations (id, name)
values ('00000000-0000-0000-0000-00000000000a', 'Test organizer');

insert into public.races (id, organization_id, name, starts_at, ends_at, timezone,
                          upload_closes_after) values
  -- Running now.
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000000a', 'Live',
   now() - interval '1 hour', now() + interval '3 hours', 'UTC', '24 hours'),
  -- Ended 25 hours ago: the default 24-hour upload deadline has passed.
  ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-00000000000a', 'Closed',
   now() - interval '30 hours', now() - interval '25 hours', 'UTC', '24 hours'),
  -- Ended 30 hours ago, but with a 48-hour upload deadline.
  ('00000000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-00000000000a', 'Long deadline',
   now() - interval '35 hours', now() - interval '30 hours', 'UTC', '48 hours'),
  -- Ended exactly 24 hours ago: the deadline is now, which is still allowed.
  ('00000000-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-00000000000a', 'Boundary',
   now() - interval '29 hours', now() - interval '24 hours', 'UTC', '24 hours');

insert into public.participants (id, race_id, bib, display_name, user_id) values
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1', '1', 'Runner one', '00000000-0000-0000-0000-0000000000e1'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a1', '2', 'Runner two', '00000000-0000-0000-0000-0000000000e2'),
  ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000a2', '1', 'Runner one', '00000000-0000-0000-0000-0000000000e1'),
  ('00000000-0000-0000-0000-0000000000b4', '00000000-0000-0000-0000-0000000000a3', '1', 'Runner one', '00000000-0000-0000-0000-0000000000e1'),
  ('00000000-0000-0000-0000-0000000000b5', '00000000-0000-0000-0000-0000000000a4', '1', 'Runner one', '00000000-0000-0000-0000-0000000000e1'),
  ('00000000-0000-0000-0000-0000000000b6', '00000000-0000-0000-0000-0000000000a1', '3', 'Unclaimed', null),
  ('00000000-0000-0000-0000-0000000000b7', '00000000-0000-0000-0000-0000000000a3', '2', 'Never claimed', null);

insert into public.devices (id, participant_id, source_type, revoked_at) values
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000b1', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000b2', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-0000000000b3', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000c4', '00000000-0000-0000-0000-0000000000b4', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000c5', '00000000-0000-0000-0000-0000000000b5', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000c6', '00000000-0000-0000-0000-0000000000b6', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000c8', '00000000-0000-0000-0000-0000000000b1', 'simulator', now()),
  ('00000000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-0000000000b1', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000ca', '00000000-0000-0000-0000-0000000000b1', 'simulator', null),
  ('00000000-0000-0000-0000-0000000000cb', '00000000-0000-0000-0000-0000000000b1', 'simulator', null);

-- Synthetic event N as the Edge Function passes it: { index, event }.
create function pg_temp.eid(n integer) returns uuid language sql as $$
  select ('e0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;
create function pg_temp.ev(
  idx integer, n integer, recorded timestamptz default now(),
  lat double precision default 59.3, source text default 'simulator',
  extra jsonb default '{}'
) returns jsonb language sql as $$
  select jsonb_build_object('index', idx, 'event', jsonb_build_object(
    'contract_version', 1, 'event_id', pg_temp.eid(n), 'source_type', source,
    'recorded_at', recorded, 'lat', lat, 'lon', 18.05) || extra)
$$;
create function pg_temp.ingest(usr uuid, device uuid, events jsonb, submitted integer default null)
returns jsonb language sql as $$
  select public.ingest_positions(usr, device, events, coalesce(submitted, jsonb_array_length(events)))
$$;
-- "0:accepted,1:rejected:future" or the error code.
create function pg_temp.summary(r jsonb) returns text language sql as $$
  select coalesce(r->>'error', (
    select coalesce(string_agg((x->>'index') || ':' || (x->>'status') || coalesce(':' || (x->>'code'), ''),
                               ',' order by (x->>'index')::integer), '')
      from jsonb_array_elements(r->'results') x))
$$;

-- Readable IDs.
create temp table ids (name text primary key, id uuid);
insert into ids values
  ('u1', '00000000-0000-0000-0000-0000000000e1'), ('u2', '00000000-0000-0000-0000-0000000000e2'),
  ('u3', '00000000-0000-0000-0000-0000000000e3'), ('u4', '00000000-0000-0000-0000-0000000000e4'),
  ('c1', '00000000-0000-0000-0000-0000000000c1'), ('c2', '00000000-0000-0000-0000-0000000000c2'),
  ('c3', '00000000-0000-0000-0000-0000000000c3'), ('c4', '00000000-0000-0000-0000-0000000000c4'),
  ('c5', '00000000-0000-0000-0000-0000000000c5'), ('c6', '00000000-0000-0000-0000-0000000000c6'),
  ('c8', '00000000-0000-0000-0000-0000000000c8'), ('c9', '00000000-0000-0000-0000-0000000000c9'),
  ('ca', '00000000-0000-0000-0000-0000000000ca'), ('cb', '00000000-0000-0000-0000-0000000000cb');
create function pg_temp.id(n text) returns uuid language sql as $$ select id from ids where name = n $$;

-- ---------------------------------------------------------------------------------------------
-- Privileges and function security
-- ---------------------------------------------------------------------------------------------
select is(has_function_privilege('anon', 'public.ingest_positions(uuid,uuid,jsonb,integer)', 'EXECUTE'),
  false, 'anon cannot execute ingest_positions');
select is(has_function_privilege('authenticated', 'public.ingest_positions(uuid,uuid,jsonb,integer)', 'EXECUTE'),
  false, 'authenticated cannot execute ingest_positions');
select is(has_function_privilege('service_role', 'public.ingest_positions(uuid,uuid,jsonb,integer)', 'EXECUTE'),
  true, 'service_role can execute ingest_positions');
select is(
  (select count(*)::integer from pg_proc p, aclexplode(p.proacl) a
   where p.oid = 'public.ingest_positions(uuid,uuid,jsonb,integer)'::regprocedure
     and a.grantee = 0 and a.privilege_type = 'EXECUTE'),
  0, 'PUBLIC has no EXECUTE grant on ingest_positions');
select is(
  (select prosecdef and proconfig @> array['search_path=""'] from pg_proc
   where oid = 'public.ingest_positions(uuid,uuid,jsonb,integer)'::regprocedure),
  true, 'ingest_positions is security definer with an empty search_path');
select is(
  (select count(*)::integer
   from (values ('anon'), ('authenticated'), ('service_role')) r (role_name)
   where has_table_privilege(role_name, 'private.ingest_rate_limits',
           'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      or has_schema_privilege(role_name, 'private', 'USAGE')),
  0, 'no API role can use the private schema or the rate-limit table');

set local role anon;
select throws_ok($$ select public.ingest_positions(null, null, '[]', 0) $$, '42501', null,
  'anon: calling ingest_positions is denied');
reset role;
set local role authenticated;
select throws_ok($$ select public.ingest_positions(null, null, '[]', 0) $$, '42501', null,
  'authenticated: calling ingest_positions is denied');
reset role;
set local role service_role;
select is(pg_temp.summary(pg_temp.ingest('00000000-0000-0000-0000-0000000000e1',
    '00000000-0000-0000-0000-0000000000c1', jsonb_build_array(pg_temp.ev(0, 1, now() - interval '10 minutes')))),
  '0:accepted', 'service_role: ingest_positions stores a valid event');
reset role;

-- ---------------------------------------------------------------------------------------------
-- Device ownership (verified in the database, independent of the caller)
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c2'), jsonb_build_array(pg_temp.ev(0, 2)))),
  'forbidden', 'another user''s device is forbidden');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), gen_random_uuid(), jsonb_build_array(pg_temp.ev(0, 2)))),
  'forbidden', 'an unknown device is forbidden');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c8'), jsonb_build_array(pg_temp.ev(0, 2)))),
  'forbidden', 'a revoked device is forbidden');
select is(pg_temp.summary(pg_temp.ingest(null, pg_temp.id('c1'), jsonb_build_array(pg_temp.ev(0, 2)))),
  'forbidden', 'a missing user is forbidden');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u3'), pg_temp.id('c1'), jsonb_build_array(pg_temp.ev(0, 2)))),
  'forbidden', 'a user without the device''s participant entry is forbidden');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c6'), jsonb_build_array(pg_temp.ev(0, 2)))),
  'forbidden', 'a device of an unclaimed participant is forbidden');
select is((select count(*)::integer from private.ingest_rate_limits where device_id = pg_temp.id('c2')),
  0, 'a forbidden call does not touch the device''s rate limit');

-- ---------------------------------------------------------------------------------------------
-- Storing, server-derived fields, latest_positions
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 10, now() - interval '3 minutes'),
    pg_temp.ev(1, 11, now() - interval '1 minute', 59.31),
    pg_temp.ev(2, 12, now() - interval '2 minutes')))),
  '0:accepted,1:accepted,2:accepted', 'a valid batch is accepted');
select is(
  (select count(*)::integer from public.position_events
   where event_id in (pg_temp.eid(10), pg_temp.eid(11), pg_temp.eid(12))
     and participant_id = '00000000-0000-0000-0000-0000000000b1'
     and race_id = '00000000-0000-0000-0000-0000000000a1'
     and device_id = pg_temp.id('c1') and source_type = 'simulator' and received_at = now()),
  3, 'participant, race, device and received_at are set by the server');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 13, now() - interval '4 minutes', 59.3, 'simulator', jsonb_build_object('event',
      jsonb_build_object('contract_version', 1, 'event_id', pg_temp.eid(13), 'source_type', 'simulator',
        'recorded_at', now() - interval '4 minutes', 'lat', 59.3, 'lon', 18.05,
        'participant_id', '00000000-0000-0000-0000-0000000000b2',
        'race_id', '00000000-0000-0000-0000-0000000000a2', 'received_at', '2000-01-01T00:00:00Z')))))),
  '0:accepted', 'an event carrying identity fields is processed');
select is(
  (select participant_id::text || ' ' || race_id::text || ' ' || (received_at = now())::text
   from public.position_events where event_id = pg_temp.eid(13)),
  '00000000-0000-0000-0000-0000000000b1 00000000-0000-0000-0000-0000000000a1 true',
  'participant_id, race_id and received_at in the event are ignored');
select is(
  (select event_id from public.latest_positions where participant_id = '00000000-0000-0000-0000-0000000000b1'),
  pg_temp.eid(11), 'latest_positions holds the newest accepted position');

-- ---------------------------------------------------------------------------------------------
-- Idempotency, duplicates and conflicts
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 10, now() - interval '3 minutes'),
    pg_temp.ev(1, 11, now() - interval '1 minute', 59.31),
    pg_temp.ev(2, 12, now() - interval '2 minutes')))),
  '0:duplicate,1:duplicate,2:duplicate', 'a resent identical batch is reported as duplicates');
select is(
  (select count(*)::integer from public.position_events
   where event_id in (pg_temp.eid(10), pg_temp.eid(11), pg_temp.eid(12))),
  3, 'a resend stores nothing twice');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 10, now() - interval '3 minutes', 10.0)))),
  '0:rejected:conflict', 'the same event_id with different data is a conflict');
select is((select lat from public.position_events where event_id = pg_temp.eid(10)),
  59.3::double precision, 'a conflict never overwrites the stored event');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 20, now() - interval '1 minute', 59.4),
    pg_temp.ev(1, 20, now() - interval '1 minute', 10.0)))),
  '0:accepted,1:rejected:duplicate_in_batch', 'within a batch, the first occurrence of an event_id wins');
select is((select lat from public.position_events where event_id = pg_temp.eid(20)),
  59.4::double precision, 'the first occurrence is the one stored');

-- ---------------------------------------------------------------------------------------------
-- Per-event rules
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 30, now(), 59.3, 'mobile_app')))),
  '0:rejected:source_mismatch', 'a source type that differs from the device is rejected');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 31, now() + interval '6 minutes')))),
  '0:rejected:future', 'more than 5 minutes in the future is rejected');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 32, now() + interval '5 minutes')))),
  '0:accepted', 'exactly 5 minutes in the future is accepted');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 33, now() - interval '3 hours 1 minute')))),
  '0:rejected:outside_window', 'before the tracking window opens is rejected');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c4'), jsonb_build_array(
    pg_temp.ev(0, 34, now() - interval '27 hours')))),
  '0:rejected:outside_window', 'after the tracking window closes is rejected');

-- Partial success: invalid events do not stop valid ones in the same batch.
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 40, now() - interval '30 seconds'),
    pg_temp.ev(1, 12, now() - interval '2 minutes'),
    pg_temp.ev(2, 11, now() - interval '1 minute', 1.0),
    pg_temp.ev(3, 41, now() + interval '1 hour'),
    pg_temp.ev(4, 42, now() - interval '5 hours'),
    pg_temp.ev(5, 43, now() - interval '20 seconds')))),
  '0:accepted,1:duplicate,2:rejected:conflict,3:rejected:future,4:rejected:outside_window,5:accepted',
  'a mixed batch is partially accepted, with one result per index');
select is(
  (select count(*)::integer from public.position_events
   where event_id in (pg_temp.eid(40), pg_temp.eid(41), pg_temp.eid(42), pg_temp.eid(43))),
  2, 'only the valid new events of a mixed batch are stored');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), '[]'::jsonb, 3)),
  '', 'a batch with no contract-valid events still returns (empty) results');

-- ---------------------------------------------------------------------------------------------
-- Upload deadline
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c3'), jsonb_build_array(
    pg_temp.ev(0, 50, now() - interval '26 hours'), pg_temp.ev(1, 51, now() - interval '26 hours')))),
  '0:rejected:upload_closed,1:rejected:upload_closed', 'after the 24-hour deadline every event is rejected');
select is((select count(*)::integer from public.position_events
           where participant_id = '00000000-0000-0000-0000-0000000000b3'),
  0, 'nothing is stored after the deadline');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c4'), jsonb_build_array(
    pg_temp.ev(0, 52, now() - interval '31 hours')))),
  '0:accepted', 'a race with a 48-hour deadline still accepts uploads after 30 hours');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c5'), jsonb_build_array(
    pg_temp.ev(0, 53, now() - interval '25 hours')))),
  '0:accepted', 'an upload exactly at the deadline is accepted');
select throws_ok(
  $$ update public.races set upload_closes_after = interval '1 hour'
     where id = '00000000-0000-0000-0000-0000000000a1' $$,
  '23514', null, 'the upload deadline cannot be shorter than the tracking window after the end');
select throws_ok(
  $$ update public.races set upload_closes_after = interval '8 days'
     where id = '00000000-0000-0000-0000-0000000000a1' $$,
  '23514', null, 'the upload deadline cannot exceed 7 days');

-- ---------------------------------------------------------------------------------------------
-- Rate limits (per device, fixed one-minute window). The calls in a series reference the series
-- row (`+ 0 * n`); otherwise Postgres would evaluate the function only once.
-- ---------------------------------------------------------------------------------------------
select is(
  (select pg_temp.summary(r) from generate_series(1, 30) n,
     lateral pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c9'), '[]'::jsonb, 1 + 0 * n) r
   order by n desc limit 1),
  '', 'a device may send 30 requests per minute');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c9'), '[]'::jsonb, 1)),
  'rate_limited', 'the 31st request in the same minute is rate limited');
select ok(
  (select (r->>'retry_after_seconds')::integer between 1 and 60
   from pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c9'), '[]'::jsonb, 1) r),
  'a rate-limited response says when to retry (1–60 s)');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), '[]'::jsonb, 1)),
  '', 'another device of the same participant is not affected');
select is(
  (select pg_temp.summary(r) from generate_series(1, 12) n,
     lateral pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('ca'), '[]'::jsonb, 500 + 0 * n) r
   order by n desc limit 1),
  '', 'a device may send 6,000 events per minute');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('ca'), '[]'::jsonb, 1)),
  'rate_limited', 'event 6,001 in the same minute is rate limited');
update private.ingest_rate_limits set window_started_at = window_started_at - interval '1 minute'
where device_id = pg_temp.id('c9');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c9'), '[]'::jsonb, 1)),
  '', 'the limit resets in a new minute');

-- ---------------------------------------------------------------------------------------------
-- Assignments that cannot change
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$ update public.devices set participant_id = '00000000-0000-0000-0000-0000000000b6'
     where id = '00000000-0000-0000-0000-0000000000c9' $$,
  'P0001', null, 'a device cannot be moved to another participant');
select throws_ok(
  $$ update public.devices set source_type = 'mobile_app'
     where id = '00000000-0000-0000-0000-0000000000c9' $$,
  'P0001', null, 'a device cannot change source type');
select throws_ok(
  $$ update public.participants set user_id = '00000000-0000-0000-0000-0000000000e2'
     where id = '00000000-0000-0000-0000-0000000000b1' $$,
  'P0001', null, 'a claimed participant entry cannot be given to another user');
select throws_ok(
  $$ update public.participants set user_id = null
     where id = '00000000-0000-0000-0000-0000000000b1' $$,
  'P0001', null, 'a claimed participant entry cannot be unclaimed while the user exists');
select lives_ok(
  $$ update public.participants set user_id = '00000000-0000-0000-0000-0000000000e2'
     where id = '00000000-0000-0000-0000-0000000000b7' $$,
  'a never-claimed participant entry can be claimed for the first time');

-- ---------------------------------------------------------------------------------------------
-- One-time ownership: account deletion releases an entry for good
-- Scenario: u3 claims b6 (made public, live race), uploads, then deletes the account.
-- ---------------------------------------------------------------------------------------------
update public.races set is_published = true where id = '00000000-0000-0000-0000-0000000000a1';
update public.participants set user_id = '00000000-0000-0000-0000-0000000000e3', visibility = 'public'
where id = '00000000-0000-0000-0000-0000000000b6';
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u3'), pg_temp.id('c6'), jsonb_build_array(
    pg_temp.ev(0, 70, now() - interval '1 minute')))),
  '0:accepted', 'the owner uploads before deleting the account');
select ok(
  exists (select 1 from public.get_race_snapshot('00000000-0000-0000-0000-0000000000a1')
          where participant_id = '00000000-0000-0000-0000-0000000000b6'),
  'before the deletion, the public entry is on the live map');

delete from auth.users where id = '00000000-0000-0000-0000-0000000000e3';

select is(
  (select (user_id is null and ownership_released_at = now())::text || ' ' || bib || ' ' || display_name
   from public.participants where id = '00000000-0000-0000-0000-0000000000b6'),
  'true 3 Unclaimed',
  'account deletion releases ownership but keeps the roster entry (bib, name)');
select lives_ok(
  $$ update public.participants set display_name = 'Renamed by organizer', visibility = 'private'
     where id = '00000000-0000-0000-0000-0000000000b6' $$,
  'the organizer can still manage a released roster entry');
select throws_ok(
  $$ update public.participants set user_id = '00000000-0000-0000-0000-0000000000e4'
     where id = '00000000-0000-0000-0000-0000000000b6' $$,
  'P0001', null, 'a released participant entry cannot be claimed again');
select throws_ok(
  $$ update public.participants set ownership_released_at = null
     where id = '00000000-0000-0000-0000-0000000000b6' $$,
  'P0001', null, 'the release cannot be undone');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u2'), pg_temp.id('c6'), jsonb_build_array(
    pg_temp.ev(0, 71)))),
  'forbidden', 'another user cannot upload through the released entry''s old device');
select is(pg_temp.summary(pg_temp.ingest(null, pg_temp.id('c6'), jsonb_build_array(pg_temp.ev(0, 72)))),
  'forbidden', 'nobody can upload through the old device any more');
update public.participants set visibility = 'public' where id = '00000000-0000-0000-0000-0000000000b6';
select ok(
  not exists (select 1 from public.get_race_snapshot('00000000-0000-0000-0000-0000000000a1')
              where participant_id = '00000000-0000-0000-0000-0000000000b6'),
  'positions of a released entry are shown to nobody, even when the entry is public');

set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000e4","role":"authenticated"}', true);
select is(
  (select count(*)::integer from public.get_race_snapshot('00000000-0000-0000-0000-0000000000a1')
   where participant_id = '00000000-0000-0000-0000-0000000000b6'),
  0, 'another user does not see the previous owner''s position');
select is((select count(*)::integer from public.participants
           where id = '00000000-0000-0000-0000-0000000000b6'),
  0, 'another user cannot read the released roster entry');
select throws_ok('select * from public.position_events', '42501', null,
  'another user cannot read any GPS history directly');
reset role;

-- Other participants are unaffected by the release.
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u1'), pg_temp.id('c1'), jsonb_build_array(
    pg_temp.ev(0, 73, now() - interval '10 seconds')))),
  '0:accepted', 'other participants in the race can still upload');
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000e1","role":"authenticated"}', true);
select ok(
  exists (select 1 from public.get_race_snapshot('00000000-0000-0000-0000-0000000000a1')
          where participant_id = '00000000-0000-0000-0000-0000000000b1'),
  'other participants still see their own private position');
reset role;

-- Correction by recreating the entry: delete the released entry and create a new one with the
-- same bib. Nothing of the old entry carries over.
delete from public.participants where id = '00000000-0000-0000-0000-0000000000b6';
insert into public.participants (id, race_id, bib, display_name, user_id, visibility)
values ('00000000-0000-0000-0000-0000000000b8', '00000000-0000-0000-0000-0000000000a1', '3',
        'New entry, same bib', '00000000-0000-0000-0000-0000000000e4', 'public');
select is(
  (select count(*)::integer from public.position_events
   where event_id = pg_temp.eid(70)
      or participant_id = '00000000-0000-0000-0000-0000000000b8'),
  0, 'a recreated entry with the same bib inherits no GPS history');
select is(
  (select count(*)::integer from public.devices
   where participant_id = '00000000-0000-0000-0000-0000000000b8'
      or id = '00000000-0000-0000-0000-0000000000c6'),
  0, 'a recreated entry with the same bib inherits no devices');
select is(pg_temp.summary(pg_temp.ingest(pg_temp.id('u4'), pg_temp.id('c6'), jsonb_build_array(
    pg_temp.ev(0, 74)))),
  'forbidden', 'the new owner cannot use the old entry''s device');

-- ---------------------------------------------------------------------------------------------
-- Transaction safety: an unexpected failure rolls back everything
-- ---------------------------------------------------------------------------------------------
create function public.zz_test_fail_insert() returns trigger language plpgsql as $$
begin
  raise exception 'simulated database failure' using errcode = 'XX000';
end;
$$;
create trigger zz_test_fail before insert on public.position_events
  for each row when (new.event_id = 'e0000000-0000-4000-8000-000000000061')
  execute function public.zz_test_fail_insert();

select throws_ok(
  $$ select pg_temp.ingest('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000cb',
       jsonb_build_array(pg_temp.ev(0, 60), pg_temp.ev(1, 61))) $$,
  'XX000', 'simulated database failure', 'an unexpected database error aborts the call');
select is((select count(*)::integer from public.position_events where device_id = pg_temp.id('cb')),
  0, 'after a failure, no event of the batch is stored (not even the valid one)');
select is((select count(*)::integer from private.ingest_rate_limits where device_id = pg_temp.id('cb')),
  0, 'after a failure, the rate-limit count is rolled back too');
drop trigger zz_test_fail on public.position_events;
drop function public.zz_test_fail_insert();

select throws_ok(
  $$ select public.ingest_positions('00000000-0000-0000-0000-0000000000e1',
       '00000000-0000-0000-0000-0000000000cb', jsonb_build_array(pg_temp.ev(0, 62)), 0) $$,
  '22023', null, 'a submitted count lower than the number of events is refused');
select throws_ok(
  $$ select pg_temp.ingest('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000cb',
       jsonb_build_array(jsonb_build_object('index', 0, 'event', jsonb_build_object(
         'contract_version', 1, 'event_id', 'e0000000-0000-4000-8000-000000000063',
         'source_type', 'simulator', 'recorded_at', now(), 'lat', 'not a number', 'lon', 18.05)))) $$,
  '22P02', null, 'malformed input from the caller raises instead of being stored');

-- ---------------------------------------------------------------------------------------------
-- Nothing is published
-- ---------------------------------------------------------------------------------------------
select is((select count(*) from realtime.messages), (select n from realtime_before),
  'ingest creates no Realtime messages');

select * from finish();
rollback;
