-- Ingest v1, database part (#9).
-- Design: docs/architecture.md §4.2–§4.5, ADR-0008, ingest contract (packages/shared, #43).
--
-- The Edge Function `ingest` authenticates the user from a verified JWT, validates the batch
-- against the shared contract and calls public.ingest_positions() with the service role. This
-- function independently verifies device ownership, applies the rate limit, the upload
-- deadline and the per-event rules, and stores positions — all in one transaction. It never
-- trusts a participant, race or device chosen by the client, and it publishes nothing.
--
-- SECURITY BOUNDARY: ingest_positions() trusts its caller for exactly one thing, p_user_id.
-- Only the service role may call it, and the Edge Function MUST take p_user_id exclusively
-- from a JWT it has verified itself (role "authenticated", not anonymous) — never from a header,
-- the request body or any other client-supplied value, and never assuming that the gateway's
-- JWT check alone proves an authenticated user.

-- ---------------------------------------------------------------------------------------------
-- Upload deadline
-- ---------------------------------------------------------------------------------------------

-- Uploads are accepted until ends_at + upload_closes_after (default 24 hours). It may not be
-- shorter than the tracking window after the end, nor longer than 7 days. The retention job
-- (#23) must delete data only after this deadline.
alter table public.races
  add column upload_closes_after interval not null default interval '24 hours',
  add constraint races_upload_deadline check (
    upload_closes_after >= tracking_closes_after
    and upload_closes_after <= interval '7 days'
  );

-- ---------------------------------------------------------------------------------------------
-- Assignments that must never change
-- ---------------------------------------------------------------------------------------------

-- A device belongs to one participant (and source type) forever. Queued positions recorded
-- under a device are therefore always attributed to the participant they were recorded for. A
-- new participant gets a new device row.
create function private.prevent_device_reassignment()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.participant_id is distinct from old.participant_id
     or new.source_type is distinct from old.source_type then
    raise exception 'A device cannot be reassigned to another participant or source type'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger devices_prevent_reassignment
  before update of participant_id, source_type on public.devices
  for each row
  execute function private.prevent_device_reassignment();

-- One-time ownership of a participant entry (the race roster row):
--   never claimed  (user_id null, ownership_released_at null)  -> can be claimed once
--   claimed        (user_id set)                               -> can never pass to anyone else
--   released       (user_id null, ownership_released_at set)   -> can never be claimed again
-- Ownership is released only when the owner's account is deleted (the foreign key's ON DELETE
-- SET NULL); the trigger then records ownership_released_at. A released entry stays in the
-- roster for the organizer, but its devices, GPS history and private access never pass to
-- another user. Correcting a wrongly claimed bib (future admin process) means creating a NEW
-- participant row, never reassigning this one. What happens to the released entry's GPS data
-- (erasure versus retention) is decided in ADR-0010 and implemented in #23.
alter table public.participants
  add column ownership_released_at timestamptz,
  add constraint participants_released_is_unclaimed check (
    ownership_released_at is null or user_id is null
  );

create function private.enforce_one_time_ownership()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.ownership_released_at is not null
     and new.ownership_released_at is distinct from old.ownership_released_at then
    raise exception 'The release of a participant entry cannot be undone' using errcode = 'P0001';
  end if;

  if new.user_id is distinct from old.user_id then
    if old.user_id is null then
      -- A claim: only an entry that was never owned before.
      if old.ownership_released_at is not null then
        raise exception 'A released participant entry cannot be claimed again'
          using errcode = 'P0001';
      end if;
    elsif new.user_id is null
          and not exists (select 1 from auth.users u where u.id = old.user_id) then
      -- The owner's account was deleted (ON DELETE SET NULL): release permanently.
      new.ownership_released_at := now();
    else
      raise exception 'A claimed participant entry cannot be reassigned or unclaimed'
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger participants_one_time_ownership
  before update of user_id, ownership_released_at on public.participants
  for each row
  execute function private.enforce_one_time_ownership();

-- Positions of a released participant are shown to nobody (not even if the entry was public):
-- the former owner's account no longer exists, and nobody else may see their history. Entries
-- that were never claimed are unaffected (future device-key sources may report for them). The
-- only caller is public.get_race_snapshot(); the roster itself (participants) is not affected.
create or replace function private.can_view_participant(target_participant_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.participants p
    where p.id = target_participant_id
      and p.ownership_released_at is null
      and (
        p.visibility = 'public'
        or (p.user_id is not null and p.user_id = auth.uid())
      )
  );
$$;

revoke all on function private.prevent_device_reassignment() from public;
revoke all on function private.enforce_one_time_ownership() from public;

-- ---------------------------------------------------------------------------------------------
-- Rate limits
-- ---------------------------------------------------------------------------------------------

-- One row per device: a fixed one-minute window with request and event counts. Only the row of
-- the uploading device is locked, so devices in the same race never wait for each other.
-- This protects the database from a single device; it is NOT a complete defense against
-- excessive API traffic (unauthenticated floods, many devices, other endpoints) — that relies on
-- the platform's own limits.
create table private.ingest_rate_limits (
  device_id uuid primary key references public.devices (id) on delete cascade,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count >= 0),
  event_count integer not null check (event_count >= 0)
);

alter table private.ingest_rate_limits enable row level security;
revoke all on table private.ingest_rate_limits from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- Ingest
-- ---------------------------------------------------------------------------------------------

-- Arguments (supplied by the Edge Function, which runs with the service role):
--   p_user_id          the user ID ("sub") from the JWT verified by the Edge Function — never
--                      from client-supplied data (see SECURITY BOUNDARY above)
--   p_device_id        the device ID from the X-Track-Device-Id header (verified here)
--   p_events           the contract-valid events with their batch index:
--                      [{ "index": 0, "event": { contract fields } }, ...]
--   p_submitted_count  the number of events in the request, including invalid ones (rate limit)
--
-- Returns one of:
--   { "error": "forbidden" }
--   { "error": "rate_limited", "retry_after_seconds": n }
--   { "results": [{ "index", "status": "accepted" | "duplicate" }
--                 | { "index", "status": "rejected", "code" }] }   (ordered by index)
-- Reason texts are added by the Edge Function from the shared contract (REJECTION_REASONS).
-- Unexpected errors raise, so the whole call rolls back and the client may retry safely.
create function public.ingest_positions(
  p_user_id uuid,
  p_device_id uuid,
  p_events jsonb,
  p_submitted_count integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
-- Bounded lock waits: if a lock (e.g. an account deletion in progress) is held longer than
-- this, the call fails with lock_not_available (55P03) and rolls back; the client retries.
-- (statement_timeout is deliberately not set here: Postgres arms it when the outer statement
-- starts, so a function-level value has no effect. The work is bounded by 500 events instead.)
set lock_timeout = '5s'
as $$
declare
  max_requests_per_minute constant integer := 30;
  max_events_per_minute constant integer := 6000;
  max_future constant interval := interval '5 minutes';

  v_now constant timestamptz := now();
  v_window constant timestamptz := date_trunc('minute', now());
  v_device record;
  v_race record;
  v_limits record;
  v_rejected jsonb;
  v_candidates jsonb;
  v_inserted uuid[];
  v_results jsonb;
begin
  if jsonb_typeof(p_events) is distinct from 'array' then
    raise exception 'p_events must be a JSON array' using errcode = '22023';
  end if;
  if p_submitted_count is null
     or p_submitted_count < jsonb_array_length(p_events)
     or p_submitted_count > 500 then
    raise exception 'p_submitted_count is out of range' using errcode = '22023';
  end if;

  -- 1. Device ownership: the device must exist, not be revoked, and belong to a participant
  --    claimed by this user. Participant and race come from the database, never the client.
  --
  --    Both rows are locked FOR SHARE until this transaction ends, so ownership cannot change
  --    between this check and the insert below. Transaction-ordering guarantee:
  --      * upload first: an account deletion (which releases the participant) or a device
  --        revocation waits until this upload has committed or rolled back;
  --      * deletion/revocation first: this upload waits until it commits, then Postgres
  --        re-checks this query against the new row versions and the upload is forbidden.
  --    So no position can be committed after an account deletion or device revocation has
  --    completed. Shared locks do not conflict with each other: uploads of other participants,
  --    and other uploads of the same participant, are not blocked by this lock.
  select d.id, d.participant_id, d.source_type, p.race_id
    into v_device
    from public.devices d
    join public.participants p on p.id = d.participant_id
   where d.id = p_device_id
     and d.revoked_at is null
     and p.user_id is not null
     and p.user_id = p_user_id
     for share of d, p;
  if not found or p_user_id is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  -- The race row is read FOR SHARE: a concurrent change to its times waits until this upload
  -- has finished, so the deadline and window checks match what is stored. Shared locks do not
  -- block other uploads to the same race.
  select r.starts_at, r.ends_at, r.tracking_opens_before, r.tracking_closes_after,
         r.upload_closes_after
    into v_race
    from public.races r
   where r.id = v_device.race_id
     for share;

  -- 2. Rate limit, per device (only this device's row is locked). Counted after the ownership
  --    check, so nobody can use up another device's limit.
  insert into private.ingest_rate_limits as l
    (device_id, window_started_at, request_count, event_count)
  values (v_device.id, v_window, 1, p_submitted_count)
  on conflict (device_id) do update set
    request_count = case when l.window_started_at = excluded.window_started_at
                         then l.request_count + 1 else 1 end,
    event_count = case when l.window_started_at = excluded.window_started_at
                       then l.event_count + excluded.event_count else excluded.event_count end,
    window_started_at = excluded.window_started_at
  returning l.request_count, l.event_count into v_limits;

  if v_limits.request_count > max_requests_per_minute
     or v_limits.event_count > max_events_per_minute then
    return jsonb_build_object(
      'error', 'rate_limited',
      'retry_after_seconds',
      greatest(1, ceil(extract(epoch from (v_window + interval '1 minute' - v_now)))::integer)
    );
  end if;

  -- 3. Upload deadline: after it, no event of this race is accepted.
  if v_now > v_race.ends_at + v_race.upload_closes_after then
    select coalesce(jsonb_agg(jsonb_build_object(
             'index', (x->>'index')::integer, 'status', 'rejected', 'code', 'upload_closed')
             order by (x->>'index')::integer), '[]'::jsonb)
      into v_results
      from jsonb_array_elements(p_events) x;
    return jsonb_build_object('results', v_results);
  end if;

  -- 4. Per-event rules. Only contract fields are read from each event; anything else in the
  --    JSON (e.g. a participant_id) is ignored.
  with typed as (
    select (x->>'index')::integer as idx,
           (x->'event'->>'event_id')::uuid as event_id,
           x->'event' as event
      from jsonb_array_elements(p_events) x
  ),
  ranked as (
    select t.*,
           row_number() over (partition by t.event_id order by t.idx) as occurrence,
           (t.event->>'recorded_at')::timestamptz as recorded_at,
           t.event->>'source_type' as source_type
      from typed t
  ),
  classified as (
    select r.idx, r.event,
           case
             when r.occurrence > 1 then 'duplicate_in_batch'
             when r.source_type is distinct from v_device.source_type then 'source_mismatch'
             when r.recorded_at > v_now + max_future then 'future'
             when r.recorded_at < v_race.starts_at - v_race.tracking_opens_before
               or r.recorded_at > v_race.ends_at + v_race.tracking_closes_after
               then 'outside_window'
           end as code
      from ranked r
  )
  select coalesce(jsonb_agg(jsonb_build_object(
                    'index', c.idx, 'status', 'rejected', 'code', c.code))
                    filter (where c.code is not null), '[]'::jsonb),
         coalesce(jsonb_agg(jsonb_build_object('index', c.idx, 'event', c.event))
                    filter (where c.code is null), '[]'::jsonb)
    into v_rejected, v_candidates
    from classified c;

  -- 5. Store with server-derived identity and arrival time. An event_id already stored for this
  --    participant (also by a concurrent request) is skipped, never overwritten.
  with ins as (
    insert into public.position_events (
      participant_id, race_id, device_id, source_type, event_id, contract_version,
      recorded_at, received_at, lat, lon, accuracy_m, altitude_m, speed_mps, heading_deg
    )
    select v_device.participant_id,
           v_device.race_id,
           v_device.id,
           v_device.source_type,
           (c->'event'->>'event_id')::uuid,
           (c->'event'->>'contract_version')::smallint,
           (c->'event'->>'recorded_at')::timestamptz,
           v_now,
           (c->'event'->>'lat')::double precision,
           (c->'event'->>'lon')::double precision,
           (c->'event'->>'accuracy_m')::double precision,
           (c->'event'->>'altitude_m')::double precision,
           (c->'event'->>'speed_mps')::double precision,
           (c->'event'->>'heading_deg')::double precision
      from jsonb_array_elements(v_candidates) c
    on conflict (participant_id, event_id) do nothing
    returning event_id
  )
  select coalesce(array_agg(ins.event_id), '{}') into v_inserted from ins;

  -- 6. Classify every candidate. This is a new statement, so it also sees rows that a
  --    concurrent request committed while this one waited on the unique constraint. Stored
  --    data is only compared, never changed.
  with candidate as (
    select (c->>'index')::integer as idx,
           (c->'event'->>'event_id')::uuid as event_id,
           (c->'event'->>'contract_version')::smallint as contract_version,
           (c->'event'->>'recorded_at')::timestamptz as recorded_at,
           (c->'event'->>'lat')::double precision as lat,
           (c->'event'->>'lon')::double precision as lon,
           (c->'event'->>'accuracy_m')::double precision as accuracy_m,
           (c->'event'->>'altitude_m')::double precision as altitude_m,
           (c->'event'->>'speed_mps')::double precision as speed_mps,
           (c->'event'->>'heading_deg')::double precision as heading_deg
      from jsonb_array_elements(v_candidates) c
  ),
  outcome as (
    select c.idx,
           case
             when c.event_id = any (v_inserted) then 'accepted'
             when s.event_id is null then null  -- impossible: raises below
             when s.device_id = v_device.id
              and s.contract_version = c.contract_version
              and s.recorded_at = c.recorded_at
              and s.lat = c.lat
              and s.lon = c.lon
              and s.accuracy_m is not distinct from c.accuracy_m
              and s.altitude_m is not distinct from c.altitude_m
              and s.speed_mps is not distinct from c.speed_mps
              and s.heading_deg is not distinct from c.heading_deg
               then 'duplicate'
             else 'conflict'
           end as status
      from candidate c
      left join public.position_events s
        on s.participant_id = v_device.participant_id
       and s.event_id = c.event_id
  )
  select coalesce(jsonb_agg(
           case when o.status = 'conflict'
                then jsonb_build_object('index', o.idx, 'status', 'rejected', 'code', 'conflict')
                else jsonb_build_object('index', o.idx, 'status', o.status)
           end), '[]'::jsonb)
    into v_results
    from outcome o;

  if exists (select 1 from jsonb_array_elements(v_results) r where r->>'status' is null) then
    raise exception 'An event was neither stored nor found' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(r order by (r->>'index')::integer), '[]'::jsonb)
    into v_results
    from jsonb_array_elements(v_results || v_rejected) r;

  return jsonb_build_object('results', v_results);
end;
$$;

-- Only the service role (the Edge Function) may call it. Supabase grants new functions in
-- public to anon and authenticated by default, so those grants are removed explicitly.
revoke all on function public.ingest_positions(uuid, uuid, jsonb, integer)
  from public, anon, authenticated;
grant execute on function public.ingest_positions(uuid, uuid, jsonb, integer) to service_role;
