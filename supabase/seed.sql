-- Local development seed data (#10). Runs after migrations on `pnpm db:reset` — never part of a
-- migration, and never to be applied to staging or production (#24).
--
-- Demo race for the 20-runner demonstration: one published race, 20 synthetic participants
-- (01–15 public, 16–20 private) with one simulator device each. All names are synthetic; no
-- real personal data. IDs are fixed so the seed, `pnpm demo:setup` and the tests agree:
--   organization d0000000-0000-4000-8000-000000000001
--   race         d0000000-0000-4000-8000-000000000002
--   participant  d1000000-0000-4000-8000-0000000000NN   (NN = 01..20)
--   device       d2000000-0000-4000-8000-0000000000NN
-- The participants are claimed by the local demo accounts (d3000000-…NN) that
-- `pnpm demo:setup` creates through the Auth Admin API; the seed itself creates no accounts.
-- Re-running this file changes nothing (`on conflict do nothing`).

insert into public.organizations (id, name)
values ('d0000000-0000-4000-8000-000000000001', 'Track Demo Organizer (synthetic)')
on conflict (id) do nothing;

-- Live from the moment of the reset; `pnpm demo:setup` moves the window forward again.
insert into public.races (id, organization_id, name, starts_at, ends_at, timezone, is_published)
values (
  'd0000000-0000-4000-8000-000000000002',
  'd0000000-0000-4000-8000-000000000001',
  'Track Demo Race (local, synthetic)',
  date_trunc('minute', now()) - interval '30 minutes',
  date_trunc('minute', now()) + interval '6 hours',
  'Europe/Stockholm',
  true
)
on conflict (id) do nothing;

insert into public.participants (id, race_id, bib, display_name, visibility)
select
  format('d1000000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid,
  'd0000000-0000-4000-8000-000000000002',
  (100 + n)::text,
  format('Demo Runner %s', lpad(n::text, 2, '0')),
  case when n <= 15 then 'public' else 'private' end
from generate_series(1, 20) as n
on conflict (id) do nothing;

insert into public.devices (id, participant_id, source_type)
select
  format('d2000000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid,
  format('d1000000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid,
  'simulator'
from generate_series(1, 20) as n
on conflict (id) do nothing;
