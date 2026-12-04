# Track

Real-time GPS tracking for endurance events. Race organizers offer Track to their participants
and spectators: runners carry their phone, and spectators follow them live on a map.

> **Status:** M0 Foundation. Repository structure, tooling and documentation are in place;
> no application features yet. See the [roadmap](docs/roadmap.md).

## How it works

```
Runner app ─┐                                                   ┌─▶ Spectator web app
Simulator  ─┼─▶ /ingest (Edge Function) ─▶ Postgres ─▶ Realtime ─┤    (live map, search, follow)
Future     ─┘   one contract for every     (Supabase)  (private  └─▶ Authorized followers
sources         GPS source                              channels)      of private runners
```

- **Any GPS source, one pipeline:** every source sends the same versioned position-event
  contract to one ingestion endpoint ([ADR-0002](docs/adr/0002-source-independent-ingestion.md)).
- **Private by default:** private runners' positions are only delivered on authorized channels
  ([architecture §6](docs/architecture.md#6-security-privacy-and-access-control)).
- **Offline-tolerant:** the phone buffers fixes and backfills when it reconnects.

## Repository layout

```
apps/
  mobile/            Expo (React Native) runner app — background tracking
  web/               React + Vite spectator app — search, follow, live map
packages/
  shared/            Domain types + Zod schemas (the position-event contract)
  tracking-client/   Platform-neutral offline queue + batch uploader
  config/            Shared TypeScript / ESLint presets
supabase/
  migrations/        Database schema, RLS and Realtime policies
  functions/         Edge Functions (ingest + future source adapters)
  tests/             pgTAP tests for RLS and Realtime authorization
  seed.sql           Local demo data
tools/
  simulator/         Replays GPX tracks as simulated runners
docs/                Architecture, roadmap, GitHub workflow, ADRs
```

## Prerequisites

| Tool                             | Version  | Needed for                                 |
| -------------------------------- | -------- | ------------------------------------------ |
| [Node.js](https://nodejs.org)    | ≥ 22.13  | Everything (see `.nvmrc`)                  |
| [pnpm](https://pnpm.io)          | 10.x     | Package manager (pinned in `package.json`) |
| [Docker](https://www.docker.com) | recent   | Local Supabase                             |
| Xcode / Android Studio           | optional | Native dev builds (from M1)                |

Enable pnpm via Corepack (ships with Node):

```sh
corepack enable
```

If `corepack enable` is not permitted on your machine, use `npm install -g pnpm@10` instead.
The Supabase CLI is installed as a dev dependency; run it as `pnpm supabase <command>`.

## Getting started

```sh
git clone git@github.com:elsakifr/track.git
cd track
pnpm install
pnpm check          # format check, lint, typecheck, tests — same as CI
```

**Web app**

```sh
cp apps/web/.env.example apps/web/.env.local
pnpm dev:web        # http://localhost:5173
```

**Mobile app**

```sh
cp apps/mobile/.env.example apps/mobile/.env.local
pnpm dev:mobile     # scan the QR code with Expo Go (M0 placeholder only)
```

From M1, background location requires a development build (`npx expo run:ios|android` in
`apps/mobile`, or EAS). Expo Go cannot run background location.

**Local Supabase** (requires Docker running)

```sh
pnpm db:start       # starts Postgres, Auth, Realtime, Studio — prints URLs and keys
pnpm db:status      # show URLs and keys again
pnpm db:reset       # re-apply migrations + seed
pnpm db:stop
```

Studio runs at http://127.0.0.1:54323. Put the printed API URL and anon key in the `.env.local` files.

`pnpm db:start` also serves the Edge Functions in `supabase/functions/` at
`http://127.0.0.1:54321/functions/v1/<name>`. **If a changed function is not picked up** (file
changes are not always detected through Docker on macOS), restart the Edge runtime:

```sh
docker restart supabase_edge_runtime_track   # reloads all functions
```

A **new** function, or a changed `supabase/config.toml`, needs `pnpm db:stop && pnpm db:start`.

**Local demo environment** (synthetic data, local only)

```sh
pnpm db:reset       # applies supabase/seed.sql: demo race, 20 participants, 20 devices
pnpm demo:setup     # creates the 20 demo accounts, claims their entries, makes the race live now
pnpm demo:simulate  # moves the 20 runners and uploads through ingest (Ctrl+C stops gracefully)
pnpm dev:web        # live map at http://localhost:5173 (needs apps/web/.env.local, see below)
pnpm demo:verify    # end-to-end check of all of the above in headless Chrome (see below)
```

The seed creates a published demo race with 20 synthetic runners (01–15 public, 16–20 private),
each with one simulator device. `pnpm demo:setup` creates one account per runner through the Auth
Admin API (`runner-01@demo.track.test` … `runner-20@demo.track.test`, password
`local-demo-runner-01` … `-20`) and lets it claim its entry. Running it again changes nothing
except moving the race window forward (run it again when the race is no longer live, about 8 h
after setup). It reads the local stack's keys from `supabase status` and refuses any non-local
URL. **These accounts and passwords are public and local-only: never apply `seed.sql` or run the
setup against a hosted project.** The synthetic course for the simulator is generated in
`tools/simulator/src/course.ts`.

`pnpm demo:simulate` signs in as each of the 20 demo runners and moves them along the course at
fixed, different speeds: one position per runner per second, uploaded about every five seconds
through the tracking-client (queue, uploader, HTTP transport) to the local `ingest` function, like
a real GPS source. Every five seconds it prints active runners, generated and acknowledged
positions, backlog and upload results; it never prints tokens, passwords or coordinates. Ctrl+C
uploads what is queued and stops (press twice to force); `--duration <seconds>` stops on its own
and `--json` adds the final statistics as one JSON line. It refuses non-local URLs. The upload
delay it reports (recorded → acknowledged by ingest) is not the map latency; #13 measures that.

**Live map.** Copy `apps/web/.env.example` to `apps/web/.env.local` and set
`VITE_SUPABASE_ANON_KEY` to the anon key from `pnpm db:status` (`VITE_SUPABASE_URL` and
`VITE_DEMO_RACE_ID` are already set for the local demo). Never put a service-role or secret key in
a `VITE_` variable: it would ship to every browser, and the app refuses to start with one. With the
simulator running, `pnpm dev:web` shows the 15 public runners moving (the 5 private runners are
never returned to an anonymous spectator). The map signs in anonymously once, then polls
`get_race_snapshot` every 3 s; if requests fail it keeps the last positions, shows
"Reconnecting…" with the age of the last update and retries (6 s, 12 s, 24 s, at most 30 s).
Map data © OpenStreetMap contributors; the public OSM tile servers are fine for local demos, not
for production use.

**End-to-end verification.** `pnpm demo:verify` (needs `pnpm db:start` and Google Chrome; set
`CHROME_PATH` if it is not in the default place) runs `demo:setup`, the simulator, the web app
on port 5174 and headless Chrome, and checks for 180 s (`--duration`): all 20 runners upload; every
snapshot the browser receives and every map marker is exactly the 15 public runners, never a
private one; markers keep moving without a reload; a 15 s snapshot outage keeps the markers, shows
"Reconnecting" and recovers. It measures latency from each fix's `recorded_at` to the map
poller's `firstSeenAt` (development builds record these on `window.__trackObservations`). Only
fixes the browser actually observed are measured: the snapshot shows each runner's latest fix,
so most fixes are superseded before any poll, which is expected. It also reports displayed-position age — how old a shown position
becomes before the next update replaces it (about one upload interval plus one poll) — which is
what "how far behind the map is" means; first-seen latency is how quickly a new fix appears. It
exits non-zero if any check fails, including p95 first-seen latency ≥ 10 s or too few
observations; `--json` adds the full report.

**Tests that need the local stack**

```sh
pnpm supabase test db     # pgTAP tests (database, RLS, ingest)
pnpm test:integration     # concurrency and HTTP tests against the running stack
pnpm check:functions      # Deno type-check of the Edge Functions (requires Deno)
```

## Scripts

| Command                 | Description                                         |
| ----------------------- | --------------------------------------------------- |
| `pnpm check`            | Everything CI runs (format, lint, typecheck, test)  |
| `pnpm lint`             | ESLint in all workspaces                            |
| `pnpm typecheck`        | TypeScript in all workspaces                        |
| `pnpm test`             | Tests in all workspaces                             |
| `pnpm build`            | Build all buildable workspaces                      |
| `pnpm format`           | Format the repository with Prettier                 |
| `pnpm dev:web`          | Start the web app                                   |
| `pnpm dev:mobile`       | Start the Expo dev server                           |
| `pnpm db:*`             | Local Supabase (`start`, `stop`, `reset`, `status`) |
| `pnpm demo:setup`       | Local demo accounts and live demo race (see above)  |
| `pnpm demo:simulate`    | Local 20-runner simulator (see above)               |
| `pnpm demo:verify`      | End-to-end demo verification in headless Chrome     |
| `pnpm test:integration` | Concurrency and HTTP tests (needs `pnpm db:start`)  |
| `pnpm check:functions`  | Deno type-check of the Edge Functions (needs Deno)  |

## Documentation

- [Architecture](docs/architecture.md): components, ingestion contract, data model, security, scaling
- [Roadmap](docs/roadmap.md): milestones M0–M5 and proposed issues
- [GitHub workflow](docs/github-workflow.md): branching, PRs, reviews, labels, project board
- [Architecture Decision Records](docs/adr/)
- [CLAUDE.md](CLAUDE.md): instructions for Claude Code (also a useful summary of project rules)

## Contributing

Branch from `main` as `<type>/<issue>-<description>`, open a PR with a Conventional Commits title,
get one approval and a green CI, then squash merge. Details in
[docs/github-workflow.md](docs/github-workflow.md).
