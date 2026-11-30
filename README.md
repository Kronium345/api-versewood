# api-versewood

Backend API for **Versewood**, an ad-free interactive Bible storybook (ages 8–12 and families).

```
Expo app ──HTTPS──▶ Express API (this repo) ──▶ Supabase Postgres + Storage
                                             └─▶ API.Bible (server-side key only)
```

This is the only public application API. The mobile app never reads or writes Supabase tables or
calls API.Bible directly. The one exception is **Supabase Auth**: the app signs parents in with
supabase-js (publishable key) and sends the access token here. Accounts are optional and for
parents only; children never sign in. Without an account everything stays on the device; with
one, only story progress and saved stories are synced. No tracking, chat or payments.

**Contract version:** v1 (`schemaVersion: 1`). The source of truth is `src/contracts/v1.ts`.
The generated JSON Schema is in `contracts/v1.schema.json`, and example responses are in `contracts/fixtures/`.

## Quick start (no credentials needed)

Requires Node ≥ 24.11 (see `.nvmrc`) and npm.

```sh
npm install
cp .env.example .env          # optional: fixtures mode is the default outside production
npm run dev                   # http://localhost:3000
```

Fixtures mode serves the `peace-in-the-storm` story from `content/stories/` with **placeholder art**,
and sends Scripture requests through the real normalization pipeline using **placeholder text,
not Scripture**. Production refuses to start in fixtures mode.

To test on a physical phone, set `PUBLIC_ASSET_ORIGIN=http://<your-LAN-IP>:3000` so asset URLs
resolve from the device.

```sh
curl localhost:3000/health
curl 'localhost:3000/v1/stories?limit=20'
curl -i localhost:3000/v1/stories/peace-in-the-storm
curl -i -H 'If-None-Match: "peace-in-the-storm.v1.s1"' localhost:3000/v1/stories/peace-in-the-storm   # 304
curl localhost:3000/v1/scripture/translations
curl 'localhost:3000/v1/scripture/passages/MRK.4.35-MRK.4.41?translation=BSB'
```

## API (v1)

Success responses are `{ "data": ... }`. Errors are `{ "error": { "code", "message", "requestId" } }`.

| Method/path | data | Notes |
|---|---|---|
| `GET /health` | `{status:"ok"}` | Never touches the DB or the provider |
| `GET /ready` | `{status:"ok"}` | DB check with a 1.5 s timeout; 503 with no details |
| `GET /v1/stories?limit=1..50&cursor=` | `{items: StorySummary[], nextCursor}` | Keyset pagination by (publishedAt desc, id asc); `max-age=60` |
| `GET /v1/stories/:storyId` | `StoryManifest` | Published only; `ETag` + 304 on a matching `If-None-Match`; `max-age=300` |
| `GET /v1/scripture/translations` | `{items: Translation[]}` | Rights-approved translations only |
| `GET /v1/scripture/passages/:passageId?translation=BSB` | `ScripturePassage` | Only passages referenced by published stories; `no-store` |
| `GET /v1/scripture/audio/:chapterId` | — | Always `503 AUDIO_UNAVAILABLE` for now (feature-gated) |
| `GET /v1/me/library` | `AccountLibrary` | Bearer token required; the signed-in parent's synced progress and bookmarks; `no-store` |
| `PUT /v1/me/progress/:storyId` | `{saved}` | Body `{contentVersion, sceneId, completed, updatedAt}`; an older `updatedAt` is ignored (`saved:false`), future times clamp to now |
| `PUT` / `DELETE /v1/me/bookmarks/:storyId` | — (204) | Add or remove a saved story |
| `DELETE /v1/account` | — (204) | Deletes the synced rows, then the Supabase Auth user; tokens stop working |

| Status | Codes |
|---|---|
| 400 | `BAD_REQUEST` (also unknown query params, bad cursor, unlisted translation) |
| 401 | `UNAUTHENTICATED` (account routes: missing, invalid, expired or deleted-user token) |
| 409 | `ACCOUNT_LIMIT` (500 progress rows or 500 bookmarks per account) |
| 404 | `NOT_FOUND` (unknown/unpublished story, passage not in a published story) |
| 413 | `PAYLOAD_TOO_LARGE` |
| 429 | `RATE_LIMITED`, `QUOTA_EXCEEDED`, both with `Retry-After` |
| 502 | `UPSTREAM_ERROR` (provider failure or a payload we cannot normalize confidently) |
| 503 | `SCRIPTURE_UNAVAILABLE`, `AUDIO_UNAVAILABLE`, `SERVICE_UNAVAILABLE`, `ACCOUNTS_UNAVAILABLE` (fixtures mode, or Auth unreachable) |
| 500 | `INTERNAL_ERROR` (generic; never leaks details) |

Stories keep working when Scripture is disabled or the provider is down.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` / `build` / `start` | Develop / compile to `dist/` / run compiled |
| `npm run lint` / `typecheck` | ESLint (type-aware) / `tsc --noEmit` |
| `npm test` | Unit and API (Supertest) tests; no network, Docker or credentials |
| `npm run test:migration` | Runs the migration on in-process Postgres (PGlite) and checks grants, RLS, publishing, rollback, quota and cache rules. Needs about 1.5 GB of free memory |
| `npm run test:integration` | DB tests against **local** Supabase (see below) |
| `npm run contracts:export` | Regenerate `contracts/v1.schema.json` and `contracts/fixtures/*` |
| `npm run content:validate [dir]` | Offline validation of story content directories |
| `npm run content -- <cmd>` | Publishing workflow (see below) |
| `npm run scripture:discover -- BSB` | List Bible ids/attribution from **your** account (uses 1 quota call) |
| `npm run scripture:purge-cache` | Delete expired cache rows (schedule daily once caching is approved) |
| `npm run db:start` / `db:stop` / `db:reset` / `db:types` | Local Supabase helpers |

## Local Supabase

Requires Docker. The local stack needs several GB of RAM. `db:start` skips Studio, Realtime,
the mail server, edge functions and analytics to keep it small.

```sh
npm run db:start                 # applies supabase/migrations and seed.sql
npx supabase status -o env       # prints local URL and keys
npm run db:types                 # regenerate src/lib/database.types.ts
```

To run the DB tests (RLS, publishing, immutability, rollback, quota atomicity, cache revocation):

```sh
export TEST_SUPABASE_URL=http://127.0.0.1:54321
export TEST_SUPABASE_SERVICE_KEY=<SERVICE_ROLE_KEY from status>
export TEST_SUPABASE_ANON_KEY=<ANON_KEY from status>
npm run test:integration
```

To run the API against local Supabase, set `DATA_MODE=live`, `SUPABASE_URL=http://127.0.0.1:54321`,
`SUPABASE_SERVICE_ROLE_KEY=<service key>` and `PUBLIC_ASSET_ORIGIN=http://127.0.0.1:54321`.

### Schema overview

`supabase/migrations/20261130120000_initial_schema.sql`:

- `stories` and `story_versions`: immutable JSONB manifest snapshots. Summary columns are enforced by a check constraint to match the manifest. The status flow is draft → reviewed → published ⇄ retired, and triggers block edits after review.
- `assets`: the rights registry. Hash, size and MIME are immutable.
- `story_version_assets` and `story_version_passages`: the rights check and the Scripture passage allowlist.
- `scripture_translations`: explicit rights flags. Enabling anything requires `policy_verified_at`. Revoking caching purges the cache through a trigger.
- `scripture_cache`: expiry-indexed. Expired rows are never served.
- `provider_quota`: atomic `reserve_provider_quota()` shared by all instances.
- RLS is enabled on every table with no policies. All grants are revoked from `anon`, `authenticated` and `PUBLIC`, including function execute. Only the service role is granted access, and the server enforces published-only reads in SQL functions.
- Storage buckets: `story-drafts` (private) and `story-assets` (public-read). No storage policies exist, so there are no public uploads, lists or writes.

**Migrations are applied explicitly.** Never `db reset` a remote project. To roll back a remote migration, write a new forward migration. Test it on a branch or staging project first.

## Deploy (Render)

`render.yaml` defines the `api-versewood` web service: Node 24, `frankfurt`, health check `/health`, auto-deploy **off**.
GitHub Actions (`.github/workflows/ci.yml`) runs these jobs on every push and PR:

- lint, typecheck, build and tests
- content validation and a contract-drift check
- the Supabase DB tests

On `main`, once those pass, it POSTs to the `RENDER_DEPLOY_HOOK_URL` secret.

One-time setup:

1. In Render, go to **New → Blueprint** and select this repo. It reads `render.yaml`.
2. Set the secret env vars in the Render dashboard: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (the secret key), `PUBLIC_ASSET_ORIGIN` (the Supabase project URL), and later `BIBLE_API_KEY` and `BIBLE_BSB_ID`. Leave `CORS_ALLOWED_ORIGINS` empty unless a browser client needs it.
3. Copy **Settings → Deploy Hook** into the GitHub repo secret `RENDER_DEPLOY_HOOK_URL`.
4. Apply migrations to the remote project explicitly. CI never does this:
   `npx supabase link --project-ref <ref>`, then `npx supabase db push`.

`TRUST_PROXY_HOPS=1` assumes Render's single load balancer. After the first deploy, confirm rate limiting keys on the client IP rather than the proxy's.
The free plan sleeps when idle, so expect a cold start of a few seconds; upgrade before launch.

## Content publishing workflow

Content lives in `content/stories/<storyId>/v<contentVersion>/`:

- `story.json`: the manifest. Assets are listed as `{id, kind, file}` and the cover as an asset id.
- `rights.json`: licence, creator, source and attribution for each asset.
- The asset files themselves.

Hashes, sizes, MIME types (sniffed from bytes) and immutable URLs
(`stories/<id>/<version>/<sha256>.<ext>`) are computed by the tooling.

```sh
npm run content:validate
npm run content -- stage content/stories/peace-in-the-storm/v1      # private staging + draft row
npm run content -- approve-assets peace-in-the-storm 1 --by "<name>" # refuses placeholder art
npm run content -- review peace-in-the-storm 1 --by "<name>"         # editorial + theological sign-off
npm run content -- publish peace-in-the-storm 1 --smoke https://api.example.com
npm run content -- rollback peace-in-the-storm 1                     # re-point to a retired version
npm run content -- status peace-in-the-storm
```

Publishing works in this order:

1. Verify that the rights are approved.
2. Promote the staged objects to public, verifying hashes.
3. Run `publish_story_version()` in one transaction, which checks the status and the asset rights, then moves the pointer.
4. Do a smoke read.

If anything fails, the previous version stays live. Public objects can't be reliably retracted (devices and CDNs cache them), so rights must be approved **before** upload.

## Scripture (API.Bible)

- The fixed origin is `https://rest.api.bible` (enforced in config), and the `api-key` header is server-only.
- Passages are fetched with `content-type=json&include-notes=false&include-titles=false&include-verse-numbers=true`.
- The normalizer follows the documented node format: text nodes carry `attrs.verseId`. It rejects anything it can't attribute, and also rejects truncated ranges (the returned `id` differs), verse-count mismatches, out-of-range or out-of-order verses, and missing or markup-bearing copyright. All of these return a safe 502 instead of risking a misquote.
- **Quota:** one call is reserved atomically before every upstream attempt, including retries and failures. The default is 5,000 per UTC calendar month. When the budget is spent the API returns `429 QUOTA_EXCEEDED`, with `Retry-After` set to the next period.
- **Resilience:** an 8 s timeout, a 2 MB response cap, no redirects, one retry on transient errors, a circuit breaker after 5 consecutive failures, and upstream `Retry-After` is honoured.
- **Cache:** off by default. It requires `BIBLE_CACHE_ENABLED=true` *and* a translation row with `cache_allowed` and `max_cache_days`. The TTL is `min(BIBLE_CACHE_TTL_DAYS, max_cache_days)`. Rights are re-checked at read and write, there is no stale fallback, and responses stay `no-store`. The client may reuse text only until `cacheExpiresAt`, which is `null` when caching isn't permitted.
- Concurrent identical requests share one upstream call (in-process single-flight).

Translations are enabled **only** by inserting a verified row in `scripture_translations`. `npm run scripture:discover` prints a template. Setting `BIBLE_BSB_ID` pins the expected provider id, and a mismatch disables the translation.

## Security and privacy notes

- `helmet`, a 10 kB JSON limit, strict query validation (unknown params → 400) and server-generated request ids.
- Rate limits are 120/min per IP globally and 30/min on Scripture. The store is in-memory, so **use a shared store before running more than one instance**.
- Access logs record method, route pattern, status and duration only. They contain no IPs, query strings, headers or bodies. Errors from unknown sources are logged by class name only, and pino redaction is a second line of defence.
- `TRUST_PROXY_HOPS` must match the real deployment topology. The default is 0 (trust nothing).
- CORS is off unless `CORS_ALLOWED_ORIGINS` is set. Native apps don't need it, and it isn't authentication.
- Graceful shutdown on SIGTERM, with request, header and keep-alive timeouts and capped connections.

## Known blockers and owner decisions

These are not done, and nothing here claims they are:

1. **Supabase project:** no remote project, credentials or region chosen. Nothing has been deployed or migrated remotely.
2. **API.Bible account:** no key provided, and Scripture has **not been live-tested**. Before enabling BSB, verify the exact text Bible id, attribution, terms, caching limits, billing period and commercial status with API.Bible in writing.
3. **FUMS:** API.Bible docs say FUMS is required for web apps and may be skipped for native-only apps. Confirm this applies to Versewood (native app via proxy). The server currently drops `meta.fumsToken`.
4. **Audio:** the docs don't specify units for `expiresAt` or the format of timecode `start`/`end`, and audio needs separate licensing. Enabling it is refused at startup until those are verified against a real response.
5. **Content:** the art is generated placeholders, and the retelling text is an original **DRAFT** that needs editorial and theological review. No memory verse is set (it needs approval).
6. **Deployment:** Render is configured (`render.yaml`, CI deploy hook). The service and secrets still need creating in the Render dashboard.
7. **Rate limiting:** for multiple instances, add a shared store such as Redis or Postgres.
8. **DB integration tests:** the migration is verified in-process with `npm run test:migration` (and in CI). The full Supabase suite (anon key, storage, PostgREST) runs in CI. Locally it needs Docker with enough free RAM.
