# Standard Reader — TODO

Derived from [`APP_VISION.md`](./APP_VISION.md). Organized toward the **v1 milestone**, then post-v1
work from [`.cursor/plans/post-v1_feature_roadmap_0dbfa3bd.plan.md`](./.cursor/plans/post-v1_feature_roadmap_0dbfa3bd.plan.md).
Check items off as they land.

---

## 0. Foundation & infra

- [x] Confirm TanStack Start + hip-ui + StyleX baseline runs (`pnpm dev`, `pnpm build`, `pnpm lint`, `pnpm typecheck`).
- [x] Set up env management (`.env` for `DATABASE_URL`, AT Proto OAuth secrets, ingest config) + `.env.example`.
- [x] Confirm Neon project + connection (`src/db/index.ts`) and Drizzle migration flow (`drizzle.config.ts`, `drizzle/`).
- [x] Decide deployment target (Node server output) and wire CI for lint/format/typecheck/build (`.github/workflows/ci.yml`).
- [x] **Production deploy (Railway).** Services in the `standard-reader` project (GitHub
      auto-deploy on push to `main`), sharing the existing Neon read-model DB:
  - `web` — TanStack Start + Nitro (`pnpm build` → `pnpm start` = `node .output/server/index.mjs`);
    pre-deploy `pnpm db:migrate`; healthcheck `/api/auth/atproto/metadata.json`; custom domain
    `standard-reader.app` (OAuth `client_id`/`jwks` authority). Root `railway.json`.
  - `ingest` — standalone worker (`pnpm ingest:start` = `tsx src/server/ingest/service.ts`), binds
    `[::]:3099`, subscribes to Jetstream v2 directly. Config file `railway.ingest.json`. (The
    `tap`, `tap-docs` and `tap-bridge` services it used to consume were retired with the Jetstream
    cutover — see §1.)
  - `recompute-cron` — `node scripts/recompute-cron.mjs` on `0 * * * *`, POSTs the ingest worker's
    `/api/ingest/recompute` over private networking. Config file `railway.cron.json`.
  - `reconcile-cron` — `pnpm reconcile:repos` on `20 * * * *`, the PDS repair round-robin. Unlike
    `recompute-cron` it does the work in its own process rather than POSTing ingest: repair
    enumerates and rewrites whole repos, and running that on the ingest worker made the backstop
    compete with the live stream it backstops. Batch is derived from the fleet count so one
    full lap stays ~24h as the fleet grows (`RECONCILE_LAP_HOURS` /
    `RECONCILE_INTERVAL_HOURS`). Config file `railway.reconcile.json`.
  - `thread-cron` — `pnpm thread:post` on `0 16 * * 5`, the weekly "hottest articles" Bluesky
    thread. Config file `railway.thread.json`. **A cron service's start command also runs on every
    redeploy and restart**, which is how this job posted the same thread several times a week. It
    is guarded twice, both times _before_ it writes: an ISO-week claim in `weekly_thread_runs`, and
    a read of the bot's own repo for a root already carrying this week's marker
    (`findWeekThreadRoot`) for when the ledger cannot be trusted. `THREAD_FORCE=1` posts a second
    thread deliberately. The posts themselves are `createRecord` at fresh TIDs and are **never**
    rewritten — an earlier fix wrote them at week-derived rkeys with `putRecord` so a re-run would
    "upsert" the thread, which silently mutated posts the network had already replied to and liked:
    their strongRefs pin a `cid`, so every overwrite orphaned them, and AppViews that had indexed an
    earlier version disagreed with the PDS about what the post said. A published post is immutable;
    a duplicate is prevented before the write or not at all. That `putRecord` scheme also froze one
    `createdAt` across the whole thread (so a rewrite was byte-identical), and the frozen clock
    outlived the rkeys by five weeks: Bluesky's author feed sorts on `min(indexedAt, createdAt)`,
    and every thread whose six posts shared a timestamp lost five of them from the bot's profile —
    records written fine and hydratable by `getPosts`, but only the last-written post of the group
    reached the feed, so the profile's Posts tab showed no thread at all. `postThread` now stamps
    each post as it writes it; do not hoist that back out. The thread roots on `/weekly/$week` (a
    ranked Standard Reader page, OG image as the card thumb) and each reply links its article's
    **canonical URL**, not our `/a/…` mirror; the run stamps its picks into
    `weekly_thread_runs.article_uris` (migration `0047_weekly_thread_picks`) before posting so the
    page shows exactly what went out. **Run `pnpm db:migrate` before the `thread-cron` service
    picks up this code**, or the Friday run fails writing the picks.
  - **Runbook gotcha:** Railway auto-detects only the root `railway.json`, so every non-web service
    in this monorepo needs its **Config File Path** set explicitly (Dashboard → service → Settings →
    Config-as-code, or `serviceInstanceUpdate{ railwayConfigFile }` via the GraphQL API) to
    `railway.ingest.json` / `railway.cron.json` / `railway.reconcile.json` / `railway.push.json` /
    `railway.thread.json`;
    otherwise it silently falls back to the web build.
    Shared `INGEST_WEBHOOK_SECRET`; `JETSTREAM_API_KEY` on `ingest`;
    `PUBLIC_URL=https://standard-reader.app`;
    `ATPROTO_PRIVATE_KEY_JWK` is the ES256 private JWK. Prod DB was reset to a clean schema (drop
    `public` + `drizzle`, then `pnpm db:migrate`) before first backfill.
  - **Build gotcha (StyleX + Vite 8 / Rolldown):** `nitro()` must run **before** `tanstackStart()`
    in `vite.config.ts`, and `build.cssCodeSplit` must be `false`. Otherwise Rolldown hoists the
    shared StyleX stylesheet into a single route chunk instead of linking it globally, so most
    pages render unstyled on first paint.
- [x] **Honeycomb o11y.** Structured server events (`observe` / `logEvent`) forward to Honeycomb
      when `HONEYCOMB_API_KEY` is set (`src/server/observability/honeycomb.ts`). Set
      `HONEYCOMB_DATASET=standard-reader` on Railway `web` + `ingest` services; dashboards track
      error rate, slow endpoints, and ingest health.
- [x] **Nav perf (Honeycomb audit).** `getShellBootstrap` seeds session, theme, track-reading,
      home scope, and (signed-in) one `loadShellSnapshot` round trip (sidebar + own lists + saved
      lists). `_layout` blocks on sidebar for signed-in readers; guests prefetch sidebar in the
      background. 5m `staleTime` on shell queries; `getHomePage` / `getHomeExtras` read prefs from
      the auth session row (no extra `user.findFirst`). Combined `tag.getPage` loader, parallel
      article status fetches, deferred comments, subscription skeleton in AppShell, client
      `nav.transition` telemetry.
- [x] **`/saved` perf: PLC lookups + preload stale time.** Honeycomb MCP revealed
      `getShellBootstrap` at 4.3s P99 (vs `reader.getSaved` at 363ms P99). Root cause:
      `lookupOwners` in `loadSavedListsHydrated` called `resolveIdentity(did)` (network
      fetch to `plc.directory`, 8s timeout) for every saved-list owner missing a handle
      in the `profiles` table — sequential PLC lookups blocking the critical path. Fix:
      made `lookupOwners` DB-only (tap ingester syncs handles from the firehose; owners
      missing from the DB get null handles, which the UI already handles gracefully).
      Also set `defaultPreloadStaleTime: 30_000` in the router so hover→click preloaded
      data stays fresh instead of refetching (was `0`). Wrapped `getShellBootstrap` in
      `observe()` for ongoing Honeycomb visibility. Result: cold `/saved` 5.2s→3.6s,
      cold `/likes` 3.7s, cold `/history` 1.3s; warm loads ~0.8s across all routes.
- [x] **`/saved` perf: sequential DB query chains.** Phase timing revealed
      `loadShellSnapshot` was dominated by `savedListsForReader` (3 sequential DB
      round trips: listSaves → refetch listSaves → lists) and `loadSidebarData`
      (bookmark count blocked behind `effectiveFollowUris`). Fix: rewrote
      `savedListsForReader` to use a single `listSaves LEFT JOIN lists` query (one
      round trip instead of 3); eliminated the redundant re-query on the non-backfill
      path; started the bookmark count query in parallel with `effectiveFollowUris`
      in `loadSidebarData`. Remaining cold latency (~2–3s) is Neon compute wake-up
      (scale-to-zero); warm loads are ~0.4–0.7s across all routes.
- [x] **`/latest` perf: whole-corpus count on the route loader.** Honeycomb showed
      `feed.getLatestFeedCounts` at P50 919ms / P95 1.96s / P99 5.2s — flat across signed-in
      (947ms) and signed-out (781ms), so every `/latest` load paid it, and
      `_layout.latest.tsx`'s loader `await`s it alongside the feed. Root cause:
      `countNetworkDocuments` (the "All" tab badge) is an unbounded `count(*)` over every
      document left-joined to publications; the eligibility predicate
      (`p.uri IS NULL OR … p.url NOT ILIKE …`) can't be index-served, so it planned as a
      parallel seq scan — EXPLAIN on prod: 1080ms, `read=270120` buffers over 1.4M rows /
      2.2GB, and re-read the heap from storage on each call (a second run went _further_
      cold: `hit=2397 read=283455`), evicting pages the sibling tabs rely on. Fix:
      precompute the scalar into a new `network_stats` key/value table via
      `recomputeNetworkStats()` in the sweep; `countNetworkDocuments` is now a single
      primary-key lookup (**1080ms → 0.027ms**, 2 buffers), with `countNetworkDocumentsLive`
      as the pre-first-sweep fallback and migration `0031` seeding the row so that window
      never opens. Guarded by two cases in the gated `queries.explain.test.ts`
      (`pnpm perf:explain`): the badge read must not scan `documents`, and the cached scalar
      must stay within 2% of a live count so the two predicates can't silently diverge.
      Verified on a Neon branch off prod. Expect the `unread` / `subscriptions` P95 tails
      (1.85s / 2.11s against ~107ms P50s) to fall too — unproven, but consistent with the
      cache eviction.
- [x] **Load perf regression suite.** Playwright budgets for guest + signed-in views
      (`pnpm perf:test`, `perf/load-regression.spec.ts`); JSON report in `perf/results/latest.json`;
      fixture discovery via `pnpm perf:discover-fixtures`; signed-in auth via
      `PERF_TEST_IDENTIFIER` + `PERF_TEST_APP_PASSWORD` (or legacy session cookie).
- [x] **`/collections` read path → DB.** `listCollectionsPublications` /
      `getCollectionsPublication` made up to 7 paginated PDS `listRecords` round
      trips on the loader's critical path. Added `publications.collections_publication`
      (bool, mirrored from the `app.standard-reader.collectionsPublication` sidecar
      by the tap ingester) and rewrote both reads to hit the DB with a PDS backfill
      on cold start; write fns eagerly set the flag for read-after-write
      consistency (`drizzle/0022_cold_silk_fever.sql`).
- [x] **Article/narration content resolution → DB-backed.** The article detail and
      narration read paths re-ran the fetch-backed content resolvers
      (`resolveLeafletContent` / `resolvePcktContent` / `resolveGreengaleContent` /
      `resolveFetchedContent`) on every view for Leaflet/pckt/Greengale/standard-markdown/
      yrriban/markpub documents whose body lives out-of-record. The ingester already
      inlines these into `documents.content_json` at tap time, but any row that landed
      un-inlined (transient PDS outage, newly-supported format) triggered a per-request
      `com.atproto.sync.getBlob` / `getRecord` fetch forever — the result was never
      written back. Added `resolveAndPersistContent`
      (`src/server/content/resolve-and-persist.ts`): skips the PDS entirely when the
      row is already inlined, otherwise resolves once and writes the inlined form +
      recomputed `text_content` / `has_renderable_body` back to `documents` so
      subsequent reads stay on the DB (per the "never hit the PDS for a read when
      data exists in the DB" rule). `buildArticleDetail` and `resolveNarration` both
      route through it.
- [x] **Browser image URLs → Bluesky CDN (derived from CID, not stored).**
      Publication icons and document cover images were stored in the DB as raw
      `com.atproto.sync.getBlob` URLs on the author's PDS, so every `<img>` load
      hit the PDS directly — exposing the PDS hostname, defeating CDN caching
      (PDS serves `Cache-Control: private` + `Content-Disposition: attachment`),
      and routing through a non-CDN-optimized server. The Bluesky CDN
      (`cdn.bsky.app`) serves _any_ PDS blob by (did, cid), not just Bluesky app
      blobs — confirmed it serves standard.site icons/covers with
      `Cache-Control: public, max-age=604800` + inline disposition, and can
      transcode format.
      **The DB no longer stores the URL at all** — `publications.icon_url` and
      `documents.cover_image_url` are dropped (migration `0023_woozy_jane_foster`).
      The ingester writes only the CID (`icon_cid` / `cover_image_cid`); every
      read path selects `(did, cid)` and derives the CDN URL at serve time via
      `cdnImageUrl(did, cid, format)` (`src/server/atproto/blob.ts`). This is
      strictly better: the column can't go stale when an author migrates PDS, the
      row is smaller, and the backfill script (`backfill:blobs` /
      `backfillBlobUrls`) is deleted entirely. The `pdsBlobUrlToCdn` URL-rewriter
      helper is also gone — with no stored getBlob URLs to rewrite, callers use
      `cdnImageUrl` directly. Icons use `@png` (alpha-preserving); covers use
      `@jpeg`. Affected read paths: card mappers (`toPublicationCard` /
      `toArticleCard`), `buildArticleDetail`, `getPublicationEmbedMeta`,
      collection summaries, OG image routes (article/collection/publication/list/
      quote), extension page resolver, raw SQL in `queries.ts` /
      `collection-magazine.ts`, and in-content image builders
      (`leafletImageUrl` / `pcktImageUrl` / `structuredImageUrl` / `blobImageUrl`).
- [x] **`/saved` (and `/likes`, `/history`) read-path → no PDS client restore.**
      The personal queue server fns (`getSaved`, `getLikes`, `getReadingHistory`,
      `getBookmarkStatus`, `getReadStatus`, `getReadDocuments`, `getFollowStatus`,
      `getRecommendStatus`) only need the reader's DID for DB queries, but called
      `getAtprotoSessionForRequest()` which restores the PDS client
      (`manager.resume()` — a network round trip to the PDS). Added
      `getReaderDidForRequest()` (`src/middleware/auth-session.server.ts`): a
      DB-only session-row lookup with a DID-only token cache, reused across
      sibling read fns during SSR. `dbMiddleware`'s
      `resolveTrackReadingHistoryEnabled` also restored the PDS client just to
      read a boolean — rewritten to read the `user.track_reading_history` column
      directly from the DB session row. Finally, `getSessionQueryOptions` had
      `staleTime: 0` (default), so every `ensureQueryData` in the
      `/saved` `/likes` `/history` `beforeLoad` blocks refetched the session
      (another `getSession()` server fn → PDS restore + PLC identity lookup)
      on every navigation, even though root `beforeLoad` already seeds it via
      `getShellBootstrap()`. Set `staleTime: 5min` to match the root bootstrap.
      Combined: cold `/saved` load dropped from ~4.4s to ~1.1s; client-side nav
      from `/likes` → `/saved` dropped from ~7.8s to ~2.1s.
- [x] **Collection magazine load → no PDS restore for span labeling + parallel SQL.**
      `attachReaderSpanContext` (`src/server/observability/span-context.ts`)
      called `getAtprotoSessionForRequest()` purely to label the Honeycomb span
      with the reader's DID — restoring the full PDS client (`manager.resume()`)
      on every read endpoint, including `getCollection`. Switched it to the
      DB-only `getReaderDidForRequest()`; handlers that actually need the PDS
      client (e.g. collection owners reading a fresh manifest) restore it
      explicitly. Also parallelized `loadCollectionMagazine`
      (`src/server/reader/collection-magazine.ts`): the bundle SQL and the
      reader-context lookup now run concurrently via `Promise.all` instead of
      sequentially, so the session-row lookup overlaps with the query.
- [x] **Collection owner reads → pure DB, no PDS round trip.** The write path
      (`putCollection` / `deleteCollection` in `api-collections.functions.ts`)
      wrote the manifest to the PDS but never mirrored it into the DB, relying
      on the async tap firehose (`upsertCollectionSidecar`) to land the row.
      To paper over that ingest lag for the owner viewing their own just-edited
      collection, `loadCollectionMagazine` and `getArticle` restored the PDS
      client and re-read the manifest from the owner's repo (up to two
      `com.atproto.repo.getRecord` calls) on every owner view — a read-side
      band-aid for a write-side omission, and a violation of the "never hit the
      PDS for reads when data exists in the DB" rule. Fixed at the source:
      `putCollection` now eagerly mirrors the manifest into
      `documents.collectionJson` after the PDS write succeeds (the manifest is
      already in memory — one cheap DB `UPDATE`, no round trip; the firehose
      event lands idempotently), and `deleteCollection` eagerly clears it. The
      owner-PDS-read blocks were then deleted from both read paths, and the now-
      dead `src/lib/collections/resolve-manifest.ts` was removed. Measured
      (owner viewing their own collection, signed in, A/B vs. baseline HEAD):
      mean SSR latency dropped from ~800ms to ~700ms (~12–17% faster, ~100–135ms
      saved per view), p95 dropped ~150–170ms. The create-collection case still
      has a pre-existing gap (the document row doesn't exist in the DB until the
      firehose lands), but the removed PDS read never solved that either.

## 1. Data ingestion — Jetstream v2 → Neon

- [x] **Replaced tap with Jetstream v2** (2026-08-14). One collection-filtered Jetstream v2
      subscription replaces the whole tap tier. The point is not throughput, it is that a
      collection filter has **no repo-tracking boundary**: every repo on the network that writes
      one of our records arrives, including ones the graph would never have reached. So the signal
      collections, the three tap instances, `/repos/add` registration, the 24 `ensureTracked` call
      sites, the per-event ack path (and its deadlock, its timeout, and
      `patches/@atproto__tap@0.3.0.patch`), the per-lane in-flight budgets, and the
      `TAP_RETRY_TIMEOUT` redelivery storms are all gone rather than reimplemented. `tracked_repos`
      survives as an inventory, not a gate. Live volume for our collections is ~9 events per 45s. - **Kept a class of record tap was losing.** The SDK's typed decode skips any record that is
      not a `$type`'d map; ~0.05% of `standard.site` records are, and they include live
      publications and documents already in the read-model. The channel consumes `raw: true` and
      decodes DAG-CBOR itself (`#/server/ingest/jetstream-event`). tap dropped the same records
      via `lexParse` — counted as `parseErrors`, recovered only by the PDS reconcile sweep. - **Profiles and handles moved from push to pull** (`#/server/ingest/profile-refresh`):
      network-wide `app.bsky.actor.profile` is tens of millions of records for the ~15k we
      display, and Jetstream's DID filter caps at 10,000 — below the 14.6k we track. - **Cutover:** `pnpm jetstream:cutover --since=3h --write` maps a wall-clock instant to a
      resume seq via `listSegments`' witnessed-at windows and stores it in `ingest_state`. The
      margin has to clear the seal lag — segments seal on a ~256MB boundary, so the sealed tip
      trails real time and a too-small `--since` errors rather than silently skipping the gap.
      Rehearsed on a Neon branch forked from prod: resumed from the seq, caught up, and applied
      ~4,300 events with zero dead letters and zero errors. - **Region failover (2026-09-19):** `JETSTREAM_SERVICE` takes a comma-separated,
      preference-ordered host list (`src/server/ingest/jetstream-endpoint.ts`); the first host that
      answers wins, and when none does the worker backs off 5s→60s and keeps probing instead of
      exiting. It used to name one host, default to `us-east`, and `process.exit(1)` on any channel
      error — so when that region's load balancer 503'd on 2026-09-17T21:15Z the worker crash-looped
      for a day, Railway stopped restarting it, and ingest was down 29 hours (~18k documents; normal
      is ~15k/day). Prod runs `us-west,us-east`. A v2 cursor is portable across regions — verified
      by the flip resuming at the stored seq. - **Gap repair:** `pnpm jetstream:replay-window
--from=<iso> --to=<iso>` re-applies a closed archive window through the normal handlers
      without touching `ingest_state`, for gaps the live cursor has already passed. Rewinding the
      cursor would also work and is wrong — the channel would stop tailing until it caught back up.
      Needed because the reconcile sweep cannot see a hole in the middle of a repo: it compares PDS
      head rev to `last_seen_rev`, so any later event from that repo hides the gap forever. - **Stream
      watchdog:** `/health` on the ingest worker now reports whether the Jetstream cursor is still
      advancing (503 when `ingest_state.last_event_at` is older than `INGEST_STALE_AFTER_MS`,
      default 15m) instead of always 200, and `recompute-cron` polls it hourly from its own service
      so an unreachable worker fails the cron. Row counts are not a substitute: `reads`,
      `recommends` and `subscriptions` have a direct app-side writer and looked healthy throughout
      the outage. Both September outages were found by a reader, not by us. - Migration `0038` drops `tracked_repos.added_to_tap_at`; the table survives as an inventory
      for the profile sweep and PDS reconcile, not as a gate on what gets indexed. - **Repo repair and read-path backfills fold the archive too** — no PDS reads left
      in the ingest tier. `reconcileRepoFromArchive` / `repairRepoFromArchive` replace
      the per-collection PDS sweep (killing the 20k `listRecords` cap and the
      lexicon-invalid "park it for a week" class), and `backfillRepoFromArchive`
      replaces the four `backfillXFromRepo` functions: one DID-scoped fold covers
      every collection, coalesces concurrent calls, advances `last_seen_seq` so the
      sweep skips the repo, and replays archived delete markers — which the
      upsert-only backfills never did (that is what left ghost sidebar-list rows
      behind when a delete event was dropped).
- [x] **On-demand index of a document the stream hasn't delivered yet** (2026-09-23; requested
      by Context Bot, whose Bluesky replies link `/a/{did}/{rkey}` right after `putRecord`, so
      readers and OG scrapers hit "We couldn't find the article"). A miss in `getArticle` or
      `app.standard-reader.getDocument` calls `indexDocumentOnDemand`
      (`src/server/ingest/on-demand.ts`): fetch the record from the author's PDS (Slingshot as
      fallback), run it through the stream's own `upsertDocument`, and re-read through the usual
      filters. Bounded because any URL reaches it: `site.standard.document` URIs only, one attempt
      per URI per minute, deduped in flight, 8 concurrent max, 4s timeout. No push notification
      from this path — the stream's own event still sends it.
- [ ] **Measure a from-scratch Jetstream backfill.** The cutover only replays a few hours, which is
      what was rehearsed. A full replay from seq 0 is attractive because it would heal the records
      tap lost to `lexParse`, but its cost is **not measured**: a partial dry run reached 1.25M
      events at ~1,000/s before being stopped, and `planSnapshot` reports blocks rather than
      matching events, so the total is unknown. Measure before planning a window around it.

- [ ] **`reconcile-cron` is running a stale build — the sweep is 100% dead.** `ingest.repoReconcile`
      fails ~99.9% of the time (43,495 failures over 7d, flat at ~350–440/hr for the whole window;
      96.5% of failures are one query). It selects `tracked_repos.last_seen_rev` — the column
      migration [`0041_tidy_last_seen_seq`](drizzle/0041_tidy_last_seen_seq.sql) **dropped** in favor
      of `last_seen_seq`. No current source generates that query, so the deployed reconcile service
      predates 0041. Only the web service runs `preDeployCommand` migrations, so the shared DB moved
      on without it. **Redeploy `reconcile-cron`/ingest**, then confirm the failures stop — no repo
      has been reconciled (i.e. no drift repaired) for at least a week.
- [ ] **Clean up the dropped column's leftovers.** [`scripts/tmp-drain.ts`](scripts/tmp-drain.ts)
      still filters on `t.last_seen_rev is null` (raw SQL, so it fails at runtime rather than
      typecheck), and several `repo-sync.ts` comments still describe `last_seen_rev` as the
      watermark. Delete the temp script if it has outlived its purpose; refresh the comments.

- [x] **Collections authors could not like anything** (2026-09-11). The collections tier
      _replaced_ `include:site.standard.authSocial` with `include:site.standard.authFull`
      on the theory that `authFull` is a strict superset. It lists all four
      `site.standard.*` collections, but a permission set is expanded by the reader's PDS
      **at grant time**, and a grant keeps that expansion. Authors holding a token issued
      before `graph.recommend` joined `authFull` kept writing publications, documents and
      subscriptions while every like came back `ScopeMissingError` — a like wrote nothing to
      the repo, the optimistic heart rolled back, and the failure looked like a dead button.
      Basic-tier readers, who keep `authSocial`, were never affected, which is why this read
      as one account rather than a broken feature. `collectionsScope` now **adds** `authFull`
      to the basic tier instead of swapping `authSocial` out, so follows and likes never
      depend on a single upstream set we don't control. Both tokens were already in
      `clientMetadataScope`, so the client metadata string is byte-identical and no extra
      consent surface appears. Existing sessions recover through the reconnect prompt that
      already fires on a PDS scope rejection (`showReauthToast` via the mutation cache) —
      re-authorizing now asks for `authSocial` too. Covered by
      `src/integrations/auth/scope.test.ts`.

- [x] **Blacksky readers looped on the collections upgrade prompt** (2026-11-26, userinput
      bug report of 2026-11-05). rsky (blacksky.app) expanded `include:` permission sets into
      `repo:?collection=A&collection=B`: an empty positional slot followed by the query form,
      which rsky stopped writing on 2026-11-06. `parseRepoScopeCollections` read only the
      positional slot of a `repo:` token, so a valid grant snapshotted to `account.scope`
      looked like it had no collections. `hasCollectionsScope` returned false, and the gate
      re-opened after every successful re-auth. rsky skips consent for scopes it already
      granted, so the round trip was nearly invisible and read as "the pop up just reloads".
      The parser now reads the positional slot **and** every `collection=` param for both
      `repo:` and `repo?` tokens. That also fixes the userinput, Margin, Semble, mute and
      block checks, which share the parser. Grants already stored in the old form start
      passing once this deploys, with no re-auth needed. Covered by
      `src/integrations/auth/scope.test.ts`.
- [ ] **Say so when an upgrade comes back without the scope.** If a PDS returns a grant
      we can't read, or the reader unticks a permission, the upgrade gate just opens again,
      with no error. Flag the return leg of an upgrade (e.g. a `scopeUpgrade` param) and show
      "your PDS didn't grant …" instead of the same prompt.

- [x] **Personal state no longer waits on the ingest queue** (2026-08-01). With the ingest worker
      backlogged, a reader's own read/unread state — the one thing they watch change in the moment —
      queued behind everyone else's backfill, so articles stayed unread for hours after being read.
      The write path now mirrors its own records into Neon
      (`#/server/reader/personal-state-mirror`), keyed by the same record AT-URI ingest uses, so the
      tap's later replay overwrites identical values instead of being the only way the row appears.
      Covers **reads** (`markRead` / `markUnread` / `markPublicationAllRead` /
      `markFollowsAllUnreadRead`, plus the batched `markDocumentsRead` — which mirrors per committed
      `applyWrites` batch, so a partial failure reflects exactly what's durable), **bookmarks**
      (`bookmarkDocument` / `unbookmarkDocument`) and **likes** (`recommendDocument` /
      `unrecommendDocument` — article like counts are a live count over `recommends`, so the number
      moves with the heart), on both the server fns and the XRPC procedures behind MCP + the
      extension. Removals delete by record AT-URI, not by `(owner, document)`, so another client's
      record for the same document keeps its row. Best-effort: a mirror failure degrades to the old
      wait-for-tap behavior, never fails the write.

- [x] **Bridged repos on their own tap** (2026-07-31). Bridgy Fed began publishing
      `site.standard.document` for every site it mirrors; ~969k documents landed in one day
      (99.98% of that day's inserts) across 909 `*.brid.gy` repos, and the backfill saturated
      tap's resyncer and the ingest channels (`inflight` pinned, ack timeouts, outbox retry
      storm). Added a `tap-bridge` Railway service (own volume, own resync queue, **no signal
      collection** — it only carries repos we add). `ensureTracked` /
      `reconcilePendingTrackedRepos` route `*.brid.gy` there via `TAP_BRIDGE_API_URL`; with no
      lane configured the bulk `*.web.brid.gy` bridge is turned away instead. See
      `#/lib/atproto/bridged-repo`. Isolation is per-tap and per-channel only — the ingest
      process and Neon pool are shared.
  - [x] **Per-lane in-flight budget** (2026-08-01). Bridgy came back at scale — ~68k
        `*.web.brid.gy` document writes/hour against ~100–1,400 for everyone else (98.5% of all
        document writes), 909 → 3,626 bridged repos — and non-bridge edits went slow to apply.
        The tap split did its job; the clog was past it. All three channels shared one
        `INGEST_CONCURRENCY` (12 each, 36 potential concurrent applies) against one 16-connection
        pg pool, and each `upsertDocument` holds its connection across ~6–8 sequential
        cross-region round trips. `laneConcurrency` in `service.ts` now gives the bridge its own
        `INGEST_BRIDGE_CONCURRENCY` (default 2, deliberately **not** falling back to
        `INGEST_CONCURRENCY`). Channel logs gained `lane` + `maxInflight` — the heartbeat
        previously reported a bare `inflight` with no channel identity, so "which lane is pinned"
        was only answerable by counting rows in Postgres.
  - [x] **Web-bridge mirrors get their own reconcile lap** (2026-08-01). The per-lane in-flight
        budget above did _not_ explain the write volume — the lane heartbeat counters it added
        disproved it. All three tap channels combined process ~730 record events/min while
        `*.web.brid.gy` document rows were being written at ~1,200–2,500/min; a 10-minute sample
        was 12,055 rows across only **128 repos**, 96.5% of it content older than 7 days. That is
        the hourly PDS reconcile sweep walking repo by repo, not ingest. The rev gate that makes
        the wide sweep affordable doesn't hold for mirrors Bridgy rewrites continuously, and they
        were a third of the fleet. `reconcilePublisherReposBatch` now gives them a quota beside
        the batch (`WEB_BRIDGE_BATCH_SHARE`, 5%) and `countReconcilableRepos` excludes them:
        7,877 main-lane repos keep the 24h lap (batch 329/hr), 3,530 mirrors lap in ~8.7 days at
        17/hr — down from ~147/hr.
  - [x] **tap retry timeout + unparseable-frame ack** (2026-08-01). The real source of the write
        flood, after the lane budget and the reconcile lap both failed to explain it. `cmd/tap`
        starts a per-event timer when it _sends_, and re-sends anything unacked after
        `TAP_RETRY_TIMEOUT` (default **60s**) — so our own in-flight backpressure was being read as
        failure and the same records came back and were re-applied (the main lane
        replayed a ~500k id range every 5 minutes for 90+ minutes). All three tap services now run
        `TAP_RETRY_TIMEOUT=10m`. Separately, frames `lexParse` rejects never yield an event id, so
        they can never be acked — re-sent forever, and `blockedOnLive` means one malformed Bridgy
        blob kills that repo's whole live stream. `patches/@atproto__tap@0.3.0.patch` recovers the
        id from the raw frame and acks it. Latest tap (0.3.12) has the identical code, so upgrading
        is not a fix. Worth reporting upstream.
    - [ ] Re-measure `INGEST_BRIDGE_CONCURRENCY=2` against the 10m timeout. Under the 60s timeout a
          smaller budget meant longer slot waits and _more_ redelivery, so the lane budget may have
          been working against itself; it should be sound now, but it was tuned blind.
  - [ ] Optional next step: a dedicated `ingest-bridge` worker for full process/pool isolation.
        Needs a channel-selection guard — `service.ts` currently always starts the main channel.
        Note this isolates the event loop but **not** the database — same Neon compute either
        way — so the per-lane budget above is the load-bearing part.
  - [x] **Park repos that can never be read** (2026-08-01). A PDS refuses to serve a whole
        collection when one record in it fails lexicon validation — Bridgy writes
        `site.standard.document` tags over `maxGraphemes 128` and `listRecords` then 400s for that
        repo's entire document collection. The 24h backoff cap meant 169 such repos were retried
        every single lap forever, one having failed **33** consecutive times. The ceiling is now a
        week, and `isPermanentlyUnreadable` sends a validation failure straight to it instead of
        climbing over a week of daily retries. Classified by the error, never the handle — only
        124 of the 169 were `*.web.brid.gy`; 24 were `ap.brid.gy` and 21 ordinary repos. Existing
        rows self-correct on their next failure, so no migration. Transient failures still climb
        gradually, so a network blip never costs a repo a week of staleness.
    - [ ] Better still: `listRecords` fails per _collection_, so a repo with one bad document
          could have its publications/reads/subscriptions reconciled normally instead of the whole
          repo failing. Needs care — advancing `last_seen_rev` while a collection was unreadable
          would mark the repo fully mirrored when it isn't, which is the exact silence this sweep
          exists to break.
  - [ ] `reconcileTrackedWithBackfill` (`service.ts`) issues one COUNT per reader/subscriber repo
        — 1,482 sequential round trips — every 60s, unconditionally and with no limit;
        `setInterval` doesn't wait for the previous pass, so passes overlap and each holds a pool
        connection. Independent of Bridgy but eating the same pool. Collapse to one `GROUP BY`.
- [x] **Self-healing reconcile** (2026-07-31). tap can advance past a commit whose record never
      reaches the read-model, silently and without dead-lettering (confirmed in prod: a live post
      was missing while tap's cursor was already past it). `repairRepoIfAdvanced` compares each
      repo's `getLatestCommit` against `tracked_repos.last_seen_rev` and re-applies what's
      missing, gated by head-rev then CID so unchanged repos cost one request. Now covers **every**
      tracked repo — readers previously had no safety net, which is why "mark all as read" could
      revert.
  - [ ] Remove the `IS NULL` latch in `backfillSerialPublicationRecords` — it writes
        `prev_next_direction` without touching `cid`, so a bad read can never be re-derived and
        the CID gate cannot detect it (this is what left a comic reading as a blog).
- [x] Stand up the **tap instance** to backfill all `standard.site` data from the network
      (`tap/` — docker-compose for `bluesky-social/indigo` cmd/tap, signal collection
      `site.standard.publication`, filters `site.standard.*` + `app.bsky.actor.profile`, webhook
      delivery to `/api/ingest/tap`; `tap/README.md` runbook + `tap/seed-repos.sh`).
- [x] **Loose documents** — `site.standard.document` records whose `site` is an `https://` URL
      (no publication record, e.g. Leaflet-hosted). A third `tap-docs` instance signals on
      `site.standard.document` so author repos with no publication still get tracked + backfilled
      (`tap/docker-compose.yml`, `TAP_DOCS_API_URL` on the ingest worker). The read model relaxes
      `publication_uri IS NOT NULL` to "loose doc OR discover-eligible publication"
      (`discoverEligibleArticleWhere`), so loose docs surface in Latest All, Trending, tags, and
      search. `articleCardColumns` joins the author profile on `documents.did` so bylines resolve
      (avatar/handle fall back to the author when there's no publication). Author profile `/u/$did`
      gains a "Documents" section listing the author's loose docs; `authorProfileStats.documentCount`
      adds the loose-doc total.
      **Verified in production (2026-06-27):** `tap-docs` is online (`:2482`,
      `TAP_SIGNAL_COLLECTION=site.standard.document`, volume `tap-docs-volume` at `/data`,
      actively backfilling repos). The ingest worker has `TAP_DOCS_API_URL` set but is still on
      `main` (no `docsTapChannel` wiring), so only the primary + labeler channels are connected —
      the docs channel will come online once `feat/loose-docs-tap-signal` is merged + redeployed.
      DB check: 795 loose docs already present (authored by 229 DIDs, 28 of which have no
      publication — those arrived via the primary tap, which includes `site.standard.document` in
      its collection filter, for authors who previously had a publication). The read-model +
      byline changes are required to surface them: on `main`, the Latest All feed filters
      `publication_uri IS NOT NULL`, so loose docs are invisible there until the branch lands.
- [x] Keep the read-model in sync (tap firehose + backfill; consumer expands tracking along the
      graph via tap `/repos/add` when it sees contributor/subscription/recommend references).
- [x] Operational basics: cursor persistence (tap-owned) + `ingest_state` high-water mark;
      retry/backoff (tap) + idempotent upserts + `ingest_dead_letter`; `/api/ingest/status`
      observability + structured logs.
- [x] Topic derivation: `recomputeTopics()` sets each publication's `topic` to its most
      frequent document tag (lexicon has no topic field).
- [x] Local-dev run verified end-to-end via the **real tap pipeline** against a local Postgres:
- [x] Local-dev run verified end-to-end via the **real tap pipeline** against a local Postgres:
      `tap/` docker-compose → acknowledged WebSocket channel → standalone ingest worker
      (`pnpm ingest:dev`) → consumer → `standard_reader` db. `src/db/index.ts` is driver-aware
      (node-postgres for local URLs, Neon serverless for Neon; override `DB_DRIVER`). Backfilled
      5k+ pubs / 60k+ docs / 5k+ subs / 8k+ profiles. The ingest worker, not the TanStack app
      server, owns tap event processing, operational status, and recompute endpoints.
- [x] **Reader-repo subscription sync.** Follows write to the reader's PDS immediately but the UI
      reads Neon. Fixed: write-through on follow/unfollow, retry tap `/repos/add` when
      `tracked_repos.added_to_tap_at` is null, ingest reconcile loop + PDS backfill for reader
      repos with zero mirrored subs (`/api/ingest/reconcile-tracked`). Set `TAP_API_URL` on **both**
      Railway `web` and `ingest` services (`http://tap.railway.internal:2480`).
- [x] **Publisher-repo delete reconcile.** Tap delete events are applied on the hot path, but missed
      deletes (dead-letter cap, stream gaps, out-of-order backfill) are repaired by comparing each
      publisher repo to its PDS: `reconcileRepoFromPds` prunes stale rows in batched deletes.
      Runs on a 30-minute ingest timer (5 repos/tick), each hourly recompute sweep (50 repos), and
      manually via `pnpm backfill:repo-documents` / `POST /api/ingest/reconcile-repo`.
- [x] **Fix false-positive publication dedup** (2026-08-12). `dedupeRecords`'s hourly sweep grouped
      publications by `(did, url)` alone and collapsed every group to its newest-`rkey` row,
      soft-deleting the rest and repointing their documents/subscriptions — on the assumption that a
      shared url only happens when a publisher re-creates their record. It doesn't: two genuinely
      distinct publications can share a url (e.g. a second one left on a publishing platform's
      un-customized default URL before the owner set a custom domain), and creating one silently
      "disappeared" the other, PDS record and all, plus its documents. `reconcilePublicationGroup`
      now checks each candidate loser against the repo (`listRepoRecords`, same primitive as
      `reconcileRepoFromPds`) before touching it — only a row the PDS no longer serves is a
      superseded duplicate; a row still live in the repo is left alone. An unresolved identity or a
      failed repo list bails out and leaves the group untouched for the next sweep, rather than
      treating "couldn't check" as "confirmed gone". The repo check turned this loop from pure DB
      work into one network round trip per duplicate group, so it also runs with bounded concurrency
      (`PUBLICATION_DEDUP_CONCURRENCY = 8`) and each group's failure is caught rather than aborting
      the whole sweep — and, after `recompute-cron`'s trigger crashed intermittently against a PR
      preview environment with enough duplicate groups to blow past the trigger's default fetch
      timeout, the sweep also caps how many groups it checks per pass
      (`PUBLICATION_DEDUP_BATCH = 100`), leaving the rest for the next hourly run.
- [x] **Retire gone repos.** When a PDS responds with a permanent "repo not found" (400/404
      `InvalidRequest` — the repo was deleted or migrated away from the PDS PLC points at),
      `reconcileRepoFromPds` returns `gone: true`, `markRepoGone` prunes all read-model rows for
      the DID and sets `tracked_repos.backfill_state = 'gone'`, and the round-robin query excludes
      `gone` repos so we stop paying a 400 every tick for repos that will not reappear.
      `listRepoRecords` (in `src/server/atproto/fetch-record.ts`) is the single repo-record read
      primitive — it surfaces the host `error`/`message` body in the thrown error instead of just
      the status code, so transient failures (502, fetch failed, timeout) are self-diagnosing in
      Honeycomb and stay on the retry path. It also tries Slingshot (a caching proxy aggregating
      records across PDSes) before hitting the author's PDS directly.
- [x] **PDS migration retry.** A "repo gone" response can mean the repo was _deleted_ or that it
      _migrated_ to a new PDS (PLC directory updated, our cached identity still points at the old
      one). `listRepoRecords` handles this: on `RepoGoneError` from the PDS, it calls
      `refreshIdentity(did)` to force a fresh DID-doc fetch (bypassing the identity cache) and
      retries once against the new PDS before re-throwing. A repo is only marked `gone` when the
      fresh DID doc points at the same PDS (or can't be resolved). When a migration is recovered,
      the reconcile result carries `migrated: true` + `migratedFrom`/`migratedTo` for observability
      (logged as `ingest.repoReconcile { migrated: true }` and surfaced in the manual reconcile
      API + `pnpm backfill:repo-documents` output).
- [x] **Profile edits land in hours, not a day** — the move from push to pull left a 24-hour
      window in which a changed avatar, display name or bio was simply wrong everywhere it was
      rendered (reported: a reader whose old icon was still standing in for three of their
      publications). Three changes, none of which reintroduces a network-wide subscription:
      the sweep window drops to **6 hours** (~44 refreshes/min against a 200-per-minute batch, so
      ~4x headroom); `revalidateProfile` refreshes a single row **out of band when someone
      actually looks at that profile**, deduped to once per DID per 15 minutes and capped at four
      in flight; and **sign-in forces the reader's own row**, so signing out and back in — the
      obvious thing to try — now fixes it. The reader's sidebar identity reads the `profiles`
      mirror too, instead of the `user.name`/`user.image` copy that was written at sign-up and
      then frozen (67 of 540 signed-in accounts were rendering an avatar their owner had already
      replaced), and that copy now tracks a changed Bluesky avatar on each login rather than only
      when it was empty.

## 2. Read-model schema (Drizzle)

- [x] Replace `demo_users` placeholder with real tables (`src/db/schema/`, migration `0000`,
      applied to Neon).
- [x] `publications` (`site.standard.publication`: uri/cid/did, name, url, description, icon blob,
      flattened `basicTheme`, `showInDiscover`, `prevNextDirection`, app-derived `topic` +
      `serialKind`, verification state).
- [x] `documents` (`site.standard.document`: uri, publication ref + raw `site`, title, path,
      canonical URL, description, `content`/`textContent`, cover image blob, tags, app-derived
      `featured`, `bskyPostRef`, published/updated) + `document_contributors`.
- [x] `profiles` — author/contributor identity backfilled from Bluesky (`app.bsky.actor.profile`
  - identity layer): did, handle, pds, display name, bio, avatar/banner (standard.site has no
    profile lexicon).
- [x] `subscriptions` (`site.standard.graph.subscription`: subscriber DID → publication) +
      `recommends` (`site.standard.graph.recommend`: recommender DID → document) — for social proof
  - recommendations.
- [x] Derived/aggregate tables for **trending** and **recommendations**: `publication_stats`
      (counts, freshness, rolling-window velocity, normalized trending score, Constellation backlink
      aggregate) + precomputed `documents.trending_score` / backlink columns + `publication_cosubscriptions`
      (co-subscription similarity). Recomputed via `src/server/ingest/recompute.ts`.
- [x] Indexes for feed, directory sort (Readers / Active / A–Z), and search (GIN `tsvector` on
      documents + publications).
- [x] Generate + run migrations (`drizzle/0000_premium_gorgon.sql`).

## 3. Auth — AT Proto / Bluesky OAuth

Ported from `~/Documents/at-store` (`@atcute/oauth-node-client`). OAuth client +
stores in `src/integrations/auth/`, session/user server fns in
`src/integrations/tanstack-query/api-{auth,user}.functions.ts`, routes under
`src/routes/api/auth/atproto/*` + `src/routes/login.tsx`, auth tables in
`src/db/schema/auth.ts` (migration `drizzle/0002_true_vermin.sql`).

- [x] Implement OAuth sign-in flow (handle/PDS resolution, callback, session).
      Loopback (public) client locally; confidential client (`metadata.json` +
      `jwks.json`) in prod via `ATPROTO_PRIVATE_KEY_JWK`. Saved-handles cookie + signup flow included.
- [x] Persist session; expose current user **DID** to server functions + UI.
      Opaque HttpOnly session cookie → `session` row; DID always read from the
      `user` row (never the client). `maybeAuthMiddleware` / `requireAuthMiddleware`
      attach the DID + `@atcute/client` to server fns; `getSession` query feeds the UI.
- [x] Sign-out + session refresh handling (`user.signOut` deletes the session row + revokes the AT Proto session; OAuth session blobs stored in `verification`
      and restored per request).
- [x] Guard personal views on auth state. `unauthMiddleware` bounces signed-in
      users from `/login`; `requireAuthMiddleware` is ready to gate personal
      server fns/routes as Home/Latest/likes land. Header shows a **Log in**
      button that becomes the signed-in **user menu** (avatar → Copy DID / Log out).
- [x] **Permission-set OAuth scopes.** Granular `repo:` scopes replaced with
      `include:` references to permission-set lexicons (per
      [atproto.com/guides/permission-sets](https://atproto.com/guides/permission-sets)).
      Three tiers in [`src/integrations/auth/scope.ts`](src/integrations/auth/scope.ts):
      **basic** (default sign-in: `app.standard-reader.authBasicFeatures` +
      `site.standard.authSocial`), **collections** (upgrade: adds
      `app.standard-reader.authCollections` + `site.standard.authFull`),
      and **subscribe** (embed-only: `site.standard.authSocial`). The
      `user.collections_authoring_enabled` flag
      ([`drizzle/0024_sturdy_living_lightning.sql`](drizzle/0024_sturdy_living_lightning.sql))
      persists the collections upgrade so subsequent logins silently request the
      collections tier; `auth.upgradeToCollections` revokes + re-authorizes on
      first opt-in (per [OAuth Patterns](https://atproto.com/guides/oauth-patterns)).
      Granted scope snapshotted to `account.scope` on every callback and threaded
      into the session shape (`grantedScope`); the collections gate
      (`CollectionsUpgradeGate`, used by `/collections/new` + `/collections/edit/$rkey`)
      checks the **granted scope** via `hasCollectionsScope()` — not the opt-in flag —
      so readers with collections but a missing/stale grant (consent revoked on the
      PDS, flag set but re-auth never completed) get re-prompted instead of hitting
      write failures. Handle autocomplete switched to
      [`typeahead.waow.tech`](https://typeahead.waow.tech) so the selected actor's
      `did` threads through to the authorize flow. See APP_VISION.md §5 "OAuth scopes".
- [ ] **Publish permission-set lexicons** — `pnpm atproto:publish-lexicons`
      for `app.standard-reader.authBasicFeatures` +
      `app.standard-reader.authCollections` when `_lexicon.*` DNS ready (manual,
      requires `LEXICON_PUBLISH_*` creds).
- [x] **Stop the refresh lock starving the request pool.** `withAdvisoryLock`
      holds its connection across the PDS refresh round trip, so slow
      third-party PDSes drained the shared `pg` pool (`max: 16`); with no
      `connectionTimeoutMillis`, node-postgres queued acquires forever and every
      signed-in read parked behind them — `user.getShellBootstrap` P95 hit ~9.7
      min (max 50 min) while still returning 200, so it never showed up as an
      error. The lock now borrows from an isolated pool (`getLockDb`), and both
      pools have acquire timeouts so exhaustion fails loudly. See
      [`src/db/index.ts`](src/db/index.ts).
- [ ] **Don't hold a pool connection across PDS I/O at all.** The isolated pool
      contains the blast radius but the refresh still pins a connection for a
      whole network round trip. The real fix is a lease/claim row (short
      transaction to claim, release the connection, refresh, short transaction to
      release) with a TTL so a crashed process can't strand the lease — replacing
      `pg_advisory_xact_lock`. Needs a migration.
- [x] **Readers got stuck in a zombie signed-in state when their OAuth session vanished.** Nothing
      reconciled our app `session` row with atcute's stored OAuth session — the only place a session
      row was deleted was the explicit `user.signOut`
      ([`api-user.functions.ts:1568`](src/integrations/tanstack-query/api-user.functions.ts)) — so
      once the OAuth blob was gone the session cookie stayed valid, the app kept believing the
      reader was signed in, and every request silently degraded to guest data forever;
      `attachSessionEventLogging` only logged the `deleted` event. The signature was
      `auth.oauth.session_deleted` firing **every 60 seconds on the dot** for an affected DID,
      inside a `GET` span, indefinitely (one account looping since at least 2026-08-13), each
      attempt also taking the advisory lock and a lock-pool connection. Fixed request-scoped rather
      than from the global listener, because `"session was deleted by another process"` can also
      occur on a benign race and tearing down sessions by DID would risk logging people out on a
      transient blip: the OAuth client records deletions in
      [`session-deletions.ts`](src/integrations/auth/session-deletions.ts), and
      `endSessionIfOauthSessionDeleted` in
      [`auth-session.server.ts`](src/middleware/auth-session.server.ts) consumes that signal when a
      restore fails, ending only the session row for the token on that request.
- [ ] **Read `auth.oauth.session_deleted` counts as ~half what they say.** Both OAuth client kinds
      get a listener and `restoreAtprotoSession` tries both, so one failed restore emits the event
      twice (`default` **and** `review`, same trace, ~20ms apart). Worth collapsing to one event per
      restore so the number means what it looks like. For reference, the 25,331 events over 7d that
      looked like mass logouts were **21 distinct DIDs**, 4 of them 99.8% (16,800 / 5,060 / 2,178 /
      1,216) — and the refresh lock itself was fine: `auth.oauth.refresh_lock_unavailable` and
      `auth.oauth.refresh_lock_timeout` were both **0** over the same window.
- [ ] **Re-check `JETSTREAM_APPLY_CONCURRENCY` against `DB_POOL_MAX`.** Both
      default to 16, so ingest apply can by itself own every connection in a
      process that also serves requests (519 `ingest.*` spans were observed on
      the `web` component). Either lower the apply ceiling or give ingest its own
      pool the way the refresh lock now has one.

## 4. Lexicons & writes (records = source of truth)

- [x] Define app-owned lexicons under `app.standard-reader` (JSON in `lexicons/`):
  - [x] `app.standard-reader.read` (`subject` = document at-uri + `createdAt`)
  - [x] `app.standard-reader.list` (publication list / sidebar folder: `name` + optional
        `description` + ordered `publications` at-uris + `createdAt`, tid rkey) and
        `app.standard-reader.listSave` (another reader's list added to this app: `list`
        at-uri + `createdAt`, deterministic rkey). Not mirrored into Neon — read/written
        directly against the owning repo (`listCollectionRecords`/`putListRecord`/
        `putListSaveRecord` in `repo-records.ts`, `listApi` in `api-lists.functions.ts`;
        public list pages fetch via unauthenticated `getRecord` on the owner's PDS).
        OAuth scope includes both collections, so sessions created before this change
        need a re-login to write lists.
  - [x] Collections sidecar lexicons (`app.standard-reader.collection`,
        `app.standard-reader.collectionsPublication`, `app.standard-reader.publicationTheme`):
        same-rkey sidecars instead of extension fields on `site.standard.*` records; dual-read
        legacy `readerCollection` / `readerCollections` / `basicTheme.fonts` until repos migrate;
        tap filters + ingest handlers wired; OAuth scope updated (re-login to write).
  - [x] Likes reuse `site.standard.graph.recommend` (no app-owned like lexicon)
  - [x] Publish tooling via `goat` (`scripts/goat-lex.mjs`): `pnpm lex:lint`,
        `pnpm atproto:publish-lexicons`. Needs `LEXICON_PUBLISH_*` creds for the
        `standard-reader.app` authority + `_lexicon.*` DNS (`goat lex check-dns`).
- [x] Confirm `standard.site` subscription lexicon shape: `site.standard.graph.subscription`
      (`publication` at-uri + optional `createdAt`); read-model ingests it.
- [x] Read-model + ingester for our own records: `reads` table (`drizzle/0003_*`), tap
      collection filters + consumer/handlers/deletes, and a `reader` track-reason so a
      reader's repo is registered with tap on first write. Likes use the network
      `site.standard.graph.recommend` collection (ingested into `recommends`).
- [x] Write path: create/delete records in the user's repo for follow / like (recommend) /
      read. Server-side helper `src/server/atproto/repo-records.ts` (`putRecord`/`deleteRecord`
      via `@atcute/atproto` + `@atcute/tid`, deterministic subject rkeys).
- [x] **Reader API layer** (`src/integrations/tanstack-query/api-reader.functions.ts`,
      mirrors `~/Documents/at-store`): `readerApi` server fns for follow / like /
      read (status reads from the cache + create/delete writes to the repo), structured
      o11y (`src/server/observability/log.ts`), and React Query `*QueryOptions` /
      `*MutationOptions` for the UI (pair mutations with optimistic updates).

## 5. Data layer (server functions)

Read-side query layer mirroring the reader API's server-fn + `*QueryOptions`
shape (`src/integrations/tanstack-query/api-{feed,discover,publication,search}.functions.ts`).
Shared DTOs / column projections / mappers in `api-shapes.ts`; shared read-model
SQL (article-card selector, follow set, unread counts, trending / recommended /
readers-also-follow rails) in `src/server/reader/queries.ts`. Every fn is wrapped
in structured o11y (`observe`) and reads from the Neon read-model.

- [x] Feed queries: Home (featured lead + latest unread + Trending/You-might-follow
      rails, with signed-out/cold-start fallback) + Latest (All / Unread + counts,
      offset pagination). `feedApi` in `api-feed.functions.ts`.
- [x] Directory queries: topic chips + All publications (topic filter, Readers/Active/A–Z
      sort, pagination) + Trending/Recommended rails for Discover. `discoverApi` in
      `api-discover.functions.ts` (rankings are simple reads over the precomputed
      aggregates; quality tuning stays in §7).
- [x] Tag directory: `/tag/$tag` lists publications with indexed posts carrying the tag
      and per-publication tagged-post counts; topic chips on cards link there.
      `tagApi` in `api-tag.functions.ts`.
- [x] Tag Articles tab sort: Recent / Trending / Most popular select in the tab row
      (`?articleSort=`, its own search param so the Publications-tab `sort` is
      independent). Backed by `ArticleCardSort` on `selectArticleCards`.
- [x] Publication profile query (header + owner identity, recent writing,
      readers-also-follow). `publicationApi.getPublicationProfile`.
- [x] Article query (full content + publication card + byline contributors +
      recommend count). `publicationApi.getArticle`; the GET stays side-effect-free.
      The UI marks read on link interaction (`ArticleLink` → `readerApi.markRead`,
      so it works for external articles too) and again on article open as a
      backstop; both apply an optimistic cache update (`read-optimistic.ts`).
      Feed cards carry an inline `isRead` flag (`selectArticleCards` `readForDid`)
      so read state renders correctly on first paint.
- [x] Search: publications + articles split over the GIN `tsvector` columns
      (`websearch_to_tsquery` + `ts_rank`). Article bodies index record
      `textContent` plus extracted content blocks into `text_content`.
      `searchApi.searchPublications` + `searchApi.searchArticles` with totals,
      offset pagination, load-more (publications), and infinite scroll (articles).
- [x] Fix compounded `text_content`: `documentSearchText` deduped on exact
      equality only, and `backfillDocumentSearchText` fed the stored blob back
      in as record text — every run appended another copy of the extracted
      block plaintext (some rows reached ~20 copies, inflating reading times
      and making the page reader re-narrate the article after finishing).
      Dedupe is now approximate containment (punctuation-insensitive word
      5-gram coverage), the backfill strips legacy compounded copies via
      `repairCompoundedSearchText` (so re-running it is a fixed point), the
      prod rows were repaired (~194M → ~170M chars), and narration/reading
      time (`articleReadingText`) now prefers structured `contentJson`
      extraction over the `textContent` search blob.
- [x] Handle resolution: AT Proto handle/domain → publication preview for the Add
      modal. `searchApi.resolvePublicationByHandle` resolves handle→DID, reads the
      read-model first, then falls back to listing the author's repo from their PDS
      (and kicks off tap tracking) for not-yet-indexed publications.

## 6. UI — port screens to TanStack Start + hip-ui

Build each on hip-ui components + StyleX tokens (no raw HTML/inline styles).

- [x] App shell: desktop persistent left sidebar; mobile top bar + bottom tab nav; Following list.
- [x] **Mobile chrome gets out of the way while reading** — the top bar already scrolled
      away and slid back on scroll up (`useAnimatedNavbar`); the bottom tab nav now mirrors
      it downward (`useAnimatedBottomNav`), sliding out through the bottom edge as you read
      forward and coming back on a small scroll up. The dock follows it partway so the page
      reader transport drops into the vacated slot instead of floating over a gap. On iOS
      the bar fades in and out where it stands instead — Safari's own bottom toolbar resizes
      the dynamic viewport with the same scroll, so the travel distance is re-decided
      mid-slide and the bar lands short. Platform check is react-aria's `isIOS()`.
      Above the fold the same gesture clears the top: `useAnimatedNavbar` now publishes
      `--app-chrome-hidden` next to `--app-navbar-offset`, and the article's sticky header
      reads it to pull itself up by its own measured height — so back/byline/actions leave
      with the app bar and the only thing left against the top of the screen is the reading
      progress track. ([Mobile Screen Real-Estate](https://userinput.app/d/did:plc:3x5npw4cb2twifyqcox7jmqj/3mrwcpbgousq2))
- [x] **Pull to refresh** — every feed and directory refreshes with the gesture a phone
      already taught the reader: Home, Latest, Discover, Saved, History, Search, Tag,
      Topics (index + slug), Subscriptions, Friends, Recommended, Collections, and the
      list / publication / profile pages. Routes opt in with `usePullToRefresh()`
      (`components/reader/pull-to-refresh.tsx`), which registers into a store the shell's
      `PullToRefreshLane` subscribes to — a store, not context state, so a navigation
      doesn't re-render the whole shell to swap handlers. The default handler refetches the
      page and nothing else: `router.invalidate()` filtered to the matches below `_layout`,
      alongside `refetchQueries({ type: "active" })` filtered by `isShellQuery`
      (`integrations/tanstack-query/shell-queries.ts`) — so the session, every saved
      preference and the sidebar are left where they are, and the page refetches in place
      keeping scroll position and local UI state. A route can pass its own handler.
      Reading views, settings and the static pages are deliberately left out.
      Mechanics live in `lib/use-pull-gesture.ts` + `lib/pull-gesture.ts`: the content
      column itself travels with the finger — the top bar and dock hold still, and the
      indicator rides the gap that opens, centred in it — so the gesture is direct
      manipulation rather than an overlay. Pull distance is
      rubber-banded toward a 120px asymptote and written straight to the DOM per frame
      (only the phase goes through React), a flick commits short of the 64px threshold,
      and the gesture is handed back on a horizontal drag, a second finger, a scrolled page,
      or a touch inside a dialog. `touchstart` is passive and bails in two comparisons; the
      non-passive `touchmove` only goes on once a touch qualifies, so the rest of the app
      never carries a scroll-blocking listener. `overscroll-behavior: none` (already set in
      `styles.css`) means the browser's own pull-to-refresh isn't competing for the gesture.
      The lane and the surface it drags both sit inside `PublicationThemeScope` (`above` +
      `contentRef`), so on a themed publication page the chip wears that publication's
      colors and the gap the pull opens shows its background, not the app's.
- [x] **Home** — masthead (date + unread count), featured lead, latest unread rows, right rail (Trending articles + You might follow).
- [x] **Latest** — chronological list, segmented Unread / Subscriptions / All-network filter with counts (Unread = unread docs from subs, Subscriptions = all docs from subs, All = whole network).
- [x] **Discover** — Trending / Topics / Recommended / Followed-by-people-you-follow / All (chips, sort, grid⇄list toggle).
- [x] **Topics** — `/topics` index (client-side search over names, descriptions, and
      member tags) and `/topics/$slug` (Articles + Publications tabs, sub-area chips into
      `/tag/$tag`). `TopicCard` mirrors `PubCard`; `PubGridList` generalized into
      `EntityGridList` so both share the keyboard/routing shell.
- [x] **Search** — editorial field, live results split into Publications + Articles. Route `/search` with URL `?q=`; paginated search APIs with full counts; load more (publications) + infinite scroll (articles); reuses `PubDirectoryRow` + `ArticleRow`.
- [x] **Search result snippets** — `ts_headline` excerpts in `searchArticles` /
      `searchPublications`; highlighted `<mark>` terms in `ArticleRow` and
      `PubDirectoryRow` on `/search`. Phrase-aware: when the source contains the whole
      query the excerpt highlights the phrase, and an unmarked snippet falls back to the
      description rather than rendering the head of the body.
- [x] **Search relevance ranking** — articles were ordered `published_at DESC` with no
      `ts_rank` at all, so a title you already knew ranked below every newer body match
      ([bug report](https://userinput.app/d/did:plc:fip3nyk6tjo3senpq4ei2cxw/3mtky44lqwi2h)).
      Tier ladder + `ts_rank` over a title/description/tags vector in
      `server/reader/document-search.ts`, backed by the `documents_meta_search_idx`
      expression index (migration 0044, built CONCURRENTLY out of band via
      `scripts/search-relevance-indexes.sql`). Behind `SEARCH_RANKING=legacy` until the
      index is built on prod.
- [x] **Bounded search candidate pool** — a common single word (`q=ai`, ~100k matches)
      cost **16s** on prod: recency ordering never avoided the work, it still
      bitmap-scanned and heap-fetched the whole match set. Per-arm `LIMIT` caps
      (title/body/author) bound it to ~600ms. A 30-day window makes it _worse_ (36s — the
      lossy GIN bitmap poisons the `BitmapAnd`); `work_mem` 4MB → 256MB only gets 16.1s →
      9.2s, so it's a follow-up, not a substitute.
- [x] **Search: People results** — `server/reader/people-search.ts`, reusing
      `FriendPersonRow`. Replaces the old behavior where any plain-text query ≥3 chars
      ILIKE'd handles/display names and OR'd up to 50 authors' documents into the article
      results, indistinguishable from real text matches.
- [x] **Shared publication search ranking** — `/search` and Discover's directory had
      separately drifted weights (0.2/0.15/0.15 vs 0.12/0.1/0.05), and both used an
      un-normalized `ts_rank` (~0.05–0.1) that lost to a hardcoded 0.15 substring bonus.
      One `server/reader/publication-search.ts`, normalization 32, plus a tie-break —
      rank alone is not a total order, so OFFSET paging duplicated and dropped rows.
- [ ] **Retire `SEARCH_RANKING`** — one release after the ranked path is default, delete
      the flag and the legacy pool arm rather than maintaining two ranking codepaths.
- [x] **Viewer's own recommend indicator** — document items across every surface (home, latest,
      discover, tag, publication, author, search, saved, history, article byline, and mention hover
      cards) **fill and tint the heart on the document's like count** when the signed-in reader has
      recommended that document — no separate "Recommended by you" eyebrow. Attached server-side in
      one batched, index-served query (`attachViewerRecommendedToArticles` → `viewerHasRecommended`
      on `ArticleCard`), toggled optimistically alongside the recommend action
      (`recommend-optimistic.ts`), and rendered by `LikeCount` / `ArticleEngagement`
      (`primitives.tsx`) via the `filled` / `viewerHasRecommended` props. `RecommendedByLine`
      (`cards.tsx`) now carries only the followed-user "@handle and N others" attribution.
- [x] **Article** (reading view) — ~680px measure, drop-cap, pull quotes, hero, sticky bar (back/byline/follow/save/share), reading-progress bar, footer pub card + "More from {publication}". Route `/a/$did/$rkey` (`_layout.a.$did.$rkey.tsx`); feed/profile cards link here; `publicationApi.getArticle` returns core content + stale-while-revalidate `commentCount`; below-the-fold rails (`moreFrom`, `readersAlsoFollow`) and discussion load client-side via `getArticleExtras` + `commentsApi.getDocumentComments`. Save toggle writes `site.standard.graph.recommend`; like counts on cards + article byline.
- [x] **Article discussion** — Bluesky comment section on documents: Constellation backlink discovery for external + app quote-share URLs, direct replies to the author's `bskyPostRef` (excluded from the list itself), hydrated via public AppView, facet-rendered commentary, reply counts linking to bsky threads (`commentsApi.getDocumentComments`).
- [x] **Article discussion — margin.at** — merge `at.margin.note` / `at.margin.annotation` / `at.margin.highlight` and `network.cosmik.card` NOTE cards on the document's canonical URL into the same Discussion feed via Constellation (`at.margin.*` at `.target.source`, cosmik at `.url` / `.content.url`); hydrate from author PDS + Bluesky/margin profile; quote-style cards for `TextQuoteSelector` passages; reply counts via `at.margin.reply`; margin notes link to margin.at; cosmik NOTE cards link to Semble (`semble.so/url?id=…`); cosmik URL bookmarks excluded from counts.
- [x] **Article discussion — Constellation expansion** — widen Bluesky link paths (`embed.media.external`, alternate facet shape); below-fold **Cited in** rail plus **Related reading** merged with bidirectional `network.cosmik.connection` graph edges (`.target` + `.source`); `pnpm scan:discussion-sources` for ongoing `/links/all` discovery. (Skyreader shares evaluated and excluded from Discussion — full-article HTML reshare does not fit the comment-card model.)
- [x] **Article discussion — "Add comment"** (2026-08-08). Button in the Discussion section head
      (and its empty state) opening a dialog of places to write one, since the reader stores no
      comments itself. Reply mode when the document has a `bskyPostRef` — every Bluesky client that
      can render the post, sourced from the `@aturi.to/waypoints` catalog
      (`blueskyClients`/`blueskyForks`) so new clients need no code change; post mode otherwise —
      a compose intent pre-filled with `@author` and the article's Standard Reader URL, limited to
      the official app and its forks (the only ones with `/intent/compose`). Plus a per-platform
      row for Leaflet (comment drawer) and pckt. Client labels/icons and off-catalog clients
      (mu.social) live in `#/lib/bsky-clients`; app icons vendored under `public/brand/clients/`.
      The compose-capable list also now backs the share menu's "Share to Alternate Client".
- [x] **Article discussion — badge count derives from the rendered list** (2026-08-02). Two bug
      reports: badges that showed fewer comments than the section rendered (19 items behind a "3"),
      and badges no reader could reconcile against the items. Both came from the count being a
      second, independent computation. Fixed by building the Discussion list once per document
      (cached, capped) and using `items.length` as the badge. Also fixed the Constellation
      `/links/count` parser: the endpoint switched from a bare integer to `{"total":N}`, and the
      integer-only parser had been silently returning 0 since ~2026-06-09 — which zeroed the
      Bluesky share of every comment count and `documents.backlink_count` too (a trending input;
      45,357 of 45,363 synced rows were 0). Regression test in `constellation.test.ts`.
  - [ ] After deploy, the first `recomputeDocumentBacklinks` lap restores real counts against a
        stored `backlink_count_prev` of 0, so `bl_vel` spikes for one cycle. Flatten it with
        `UPDATE documents SET backlink_count_prev = backlink_count WHERE backlink_synced_at > now() - interval '1 hour'`
        after that lap, or accept one skewed trending cycle.
- [x] **Article discussion — every card links to its comment** (2026-08-09). Bluesky cards had
      always linked out to the post; Leaflet cards often rendered unlinked because
      `leafletCommentDrawerUrl` decided "is this Leaflet?" by sniffing for a `leaflet.pub` host —
      the exact custom-domain miss `publishing-platform.ts` documents — so every Leaflet
      publication on its own domain lost its link. The check now runs through
      `publishingPlatform` (content format first, host as fallback, Skyreader linkblogs still
      vetoed), and `commentLink` (`src/lib/comment-permalink.ts`) gives any source that still
      can't build a platform permalink a PDSLS record link, so no card renders unlinked. The
      card's accessible name only names a platform when the link actually goes there. Same helper
      in the extension popup, whose copy of `ExtensionDiscussionComment` had also drifted — it was
      missing `note` / `leaflet`, labelling pckt and Leaflet comments "on Bluesky".
- [x] **Page reader (Listen)** — on-device TTS for the reading view via `kokoro-js` (lazy-loaded on first use; `src/lib/page-reader/*`). Top-bar "Listen" button reads the whole article; selection toolbar adds "Read from here". The transport is a floating action bar (`PageReaderBar`) docked above the bottom nav on every route — same position on desktop and mobile — with status/time, title, back-15s, accent play/pause, speed menu, close, and a thin draggable seek track; the article keeps its own scroll-progress bar (`PageReaderProvider` + `PageReaderBar`).
- [x] **Publication profile** — banner + inline header (avatar/topic/name/desc/stats/Copy DID/Follow),
      recent writing (infinite scroll via `publicationApi.getPublicationDocuments` offset
      pagination), right rail (About + DID + readers-also-follow). Route `/p/$did/$rkey`
      (`_layout.p.$did.$rkey.tsx`); sidebar Following rows + cards link here instead of the
      external publication URL. The "followed by people you follow" social-proof line is tracked in
      §8 (post-v1 Tier 1).
- [x] **Add / Follow modal** — Search field + publication rows (no tabs); uses `searchPublications` API; trending suggestions when empty.
- [x] **ATStore review prompt** — one-time returning-reader toast, review modal (rating + optional body), progressive ATStore reviewer reauth on **Create** only, automatic post-auth review publish, standalone thank-you page with a return button, a dedicated review-only OAuth metadata/callback flow so default login scopes stay untouched, and granted-scope detection that accepts both `include:` and expanded `repo:` scope formats.
- [x] **Feedback (userinput.app)** — bug / feature / question feedback hosted on
      userinput.app as `app.userinput.discussion` records in the reader's repo,
      pinned to a Standard Reader feedback space. `/feedback` lists discussions
      grouped by tag via the constellation AppView (read-only, no DB mirror —
      third-party collection). Header/sidebar **Submit feedback** button opens a
      dialog (segmented tag chooser + title + optional body). First **Create**
      triggers a progressive granular-scope upgrade
      (`upgradeToUserinputFeedback`: set `user.userinputFeedbackEnabled`,
      revoke, re-authorize on the default client with
      `repo?collection=app.userinput.discussion` appended); a server-stashed
      `feedback_draft` row carries the draft through OAuth, and `/feedback/return`
      consumes it once and auto-creates the record. The flag + granted-scope
      check persist the grant so subsequent logins silently re-request the scope
      (grant once). See APP_VISION.md §4 "Feedback".
- [x] **In-app upvoting (userinput.app)** — each discussion card's upvote pill
      is an interactive button that writes an `app.userinput.upvote` record to
      the voter's repo at the subject's rkey (lexicon `key: "any"`, idempotent
      replace). Adds `USERINPUT_UPVOTE_SCOPE`
      (`repo?collection=app.userinput.upvote`) to the client metadata and the
      `upgradeToUserinputFeedback` flow (both discussion + upvote scopes granted
      in a single consent). When the reader lacks the upvote scope, the intent
      is stashed as an `upvote_draft` row and the same OAuth upgrade runs;
      `/feedback/return?upvote=<id>` consumes it and creates the record. The
      card optimistically marks upvoted (+1) and reconciles on settle. Subject
      cid is re-resolved server-side at write time.
- [x] **"Show only mine" feedback filter** — a toolbar toggle (next to the
      show/hide implemented control) filters `/feedback` to the signed-in
      reader's own discussions by matching `author.did` against the session DID,
      so readers can quickly retrieve the bugs, feature requests, and questions
      they've submitted. Signed-in only; empty state prompts them to submit
      feedback when they have none.
- [x] Global follow toggle reflects everywhere instantly (optimistic).
- [x] Theme picker (light / dark / system) + editorial dark tokens + Shiki `standard-reader-dark`.
- [x] Theme tokens / dark mode parity with prototype (remaining hardcoded surfaces).
- [x] **Custom theme mode (palette + shape/type dials)** — Theme becomes
      light / dark / system / **custom**; custom opens a palette picker of eight curated
      Radix pairs (Almanac, Meadow, Press, Ink / Almanac Night, Archive, Tide, Ember) plus the
      reader's own accent + paper. A palette states its own scheme — the paper color decides
      light vs dark — so `color-scheme` is pinned rather than tracking the OS. Curated palettes
      are static `createTheme`s over the vendored Radix scales (`appearance-themes.ts`); the
      reader's own two colors run through the _publication_ scale generator under an `--sr-*`
      prefix (`appearance-vars.ts`), so ink, borders and all 26 steps are derived and
      contrast-checked. Palette tiles wear the real theme, so the preview can't drift.
      Alongside it, four dials that apply in **every** theme mode: interface font
      (editorial / sans / any Google family), text size (XS–XL, 14→24px), roundness
      (sharp / soft / default), density (compact / default / relaxed). Text size scales the root
      font size so every rem follows it (chrome, sidebar width, content shells, article body);
      roundness and density are multipliers on the radius / spacing token scales, with density
      held out of control geometry. The Reading section still overrides the article on top.
      Along the way: a global `font-family: inherit` for form controls (they never inherited it,
      so the segmented control and friends sat outside the type system), a stated font size on
      segmented-control items, and layout `px` dimensions converted to `rem`. Persisted as `user.appearance` + the
      `standard-reader-appearance` cookie (`drizzle/0021_melodic_texas_twister`), seeded through
      `getShellBootstrap` so the first paint is already themed
      (`#/lib/appearance`, `useAppearance`, `AppearancePalettePanel`).
- [x] **Witchsky themes in the palette picker** — signed-in readers see a "From Witchsky" row
      of their own + saved `app.witchsky.theme.*` themes (base + variants), fetched client-side
      from their PDS (`#/lib/witchsky-themes`). `canvas` → paper, `accent` → accent; picking one
      fills the custom pair. Material You (generator) themes hidden. Requested by
      danielmorrisey.com on Bluesky.
- [x] **"Use publication themes" preference** — Settings → Appearance toggle that repaints
      `/p/$did/$rkey` and `/a/$did/$rkey` in the publication's own `basicTheme` colors.
      `publicationThemeScaleVars` expands the four flat colors into light + dark UI/accent
      scales; the `publicationUi` / `publicationPrimary` StyleX themes (previously used only by
      the themed subscribe login) override the design-system `uiColor` / `primaryColor` tokens
      on a `PublicationThemeScope` wrapper. A route opts in by returning `publicationTheme`
      from its loader; `AppShell` reads it off the deepest match (no apply-on-effect flash) and
      wraps the content column **plus `SiteFooter`**, so the palette runs to the bottom of the
      page. Sidebar and mobile bar stay Standard Reader chrome. Signed-in only:
      `user.use_publication_theme` (`drizzle/0019_use_publication_theme`), served through
      `getShellBootstrap` so the first paint is already themed. Gated on
      `hasPublicationThemeColors`, so publications with no colors keep the editorial theme.
      Theme colors ride along on the existing header query (`selectPublicationHeader`) and on
      `article.collectionTheme` — no extra round trips (`#/lib/publication-theme-preference`,
      `usePublicationThemePreference`).
- [x] **Feed settings** — a new Settings → **Feed** section with two signed-in-only dials
      (`drizzle/0025_spotty_frightful_four`, both seeded through `getShellBootstrap` so the first
      paint is already correct — otherwise the meta line pops and the sentinel can fire once
      before the preference lands): - **Hide recommend and comment counts** (`user.hide_feed_metrics`, `null` = shown) drops the
      engagement tallies wherever they read as a metric — article cards, result rows, the article
      byline, mention hover cards, and the count on the end-of-article Recommend button. The
      Recommend action itself never goes away. The gate lives in `LikeCount` / `CommentCount` /
      `ArticleEngagement` (`#/components/reader/primitives`); every call site that draws a
      separator dot around them reads the same `useFeedMetricsVisible()`, so the dot leaves with
      the counts instead of dangling. - **Loading more** (`user.feed_pagination`, `null` = `infinite`) swaps infinite scroll for an
      explicit **Load more** button. All 14 paginated lists now render one shared `FeedLoadMore`
      (`#/components/reader/feed-load-more`) where they used to hand-roll a sentinel `div` — in
      `infinite` mode it is the IntersectionObserver probe, in `button` mode it is the button and
      nothing is observed. Discover's hand-rolled `IntersectionObserver` effect and `/u/$did`'s
      `sentinelRef` plumbing collapse into it too. Call sites keep their own loading and
      end-of-list markup (`#/lib/feed-preferences`, `useHideFeedMetrics`, `useFeedPagination`).
- [x] **Publisher-native themes beyond `basicTheme`** — ingest now keeps the platform's own
      theme block as `theme_json.nativeTheme`, and `resolvePublicationTheme`
      (`#/lib/publication-theme-source`, unit-tested against real Leaflet/PCKT/Offprint records)
      narrows it per `$type`: Leaflet's `pageBackground`-over-`backgroundColor` page surface
      (`basicTheme.background` only mirrors the canvas), and PCKT/Offprint **authored dark
      palettes** used verbatim instead of darkening their light colors
      (`buildDarkUiScale` / `buildDarkAccentScale`). Unknown `$type`s fall back to `basicTheme`.
      **Existing rows only pick this up on re-ingest** — `theme_json.nativeTheme` is written by
      `upsertPublication`, so a repo resync (`src/server/ingest/repo-sync.ts`) or the publisher's
      next record update is needed to backfill it.
- [x] **Stated neutral scale steps instead of derived ones** — `ThemePalette` carries optional
      `surface` / `surfaceHover` / `border` anchors, and `applyNeutralAnchors`
      (`publication-theme-scale.ts`) re-lays the neutral ramp as a piecewise-linear curve through
      whatever the publisher actually stated, interpolating only between anchors. Offprint's
      `base200` → `component1` and `base300` → `border1`; PCKT's `surfaceHover` → `component2`
      (a hover fill, so it must not become the resting card surface). Publications stating nothing
      keep the derived scale byte-for-byte. Light and dark anchor independently — light-mode
      anchors never leak onto a derived dark ramp.
- [x] **Route a stated background to the mode its luminance matches** — dark publications
      (Leaflet on a black canvas, dark-scheme Offprint themes) were painting a dark page in
      light mode, and the light ramp then _darkened_ from near-black so all eight neutral steps
      landed within ~10 RGB units — invisible borders, cards indistinguishable from the page.
      `isDarkColor` now decides which mode the stated background serves; the other mode is
      synthesized by `invertLightness` — an OKLCH mirror that keeps the hue, moves lightness to
      the opposite end (0.975 / 0.17, calibrated against the app's own editorial backgrounds),
      and damps chroma so a dark plum inverts to pale paper rather than a lurid pink. The ink is
      mirrored from the publisher's own text colour too, so a warm palette keeps warm ink.
      Achromatic and unparseable colours fall back to neutral defaults.
      `buildUiScale`/`buildAccentScale`
      split into explicit `buildLight*`/`buildDark*` pairs so the caller supplies each mode's
      background, and stated neutral anchors only apply to the ramp actually using the surface
      they were authored against. Light publications are unaffected.
- [x] **Fonts from native themes** — `#/lib/publication-fonts` reads each platform's font format
      (Leaflet's self-describing `custom:<Family>:…` plus built-in keys, PCKT's single squashed
      `font`, Offprint's `typography.headingFont`/`bodyFont` slugs) and resolves them against the
      Google Fonts catalog by normalized key (lowercase, alphanumerics only) — no hand-maintained
      per-platform table. `PLATFORM_FONT_ALIASES` covers the three keys that don't normalize onto
      their family (`source-sans` → Source Sans 3, `cactusserif`, `anon`). Unresolved keys are
      deliberately left alone so the reader keeps their own typography: PCKT's `legible` / `sans`
      are generic slots, and `quattro` / `iawritermono` are iA Writer faces Google doesn't serve.
      The catalog cache moved to `#/server/fonts/google-catalog.server` and is shared with the
      reading-typography picker; a Google Fonts outage degrades to "no publisher fonts".
      `publicationFonts` (a `createTheme` over `fontFamily`) layers `--pub-font-title` /
      `--pub-font-body` over the editorial stack, so each slot falls back to the app's own family
      when nothing resolved.
      **Open:** how publication fonts should interact with the reader's explicit
      **reading-typography** body-font choice — right now the publication's font wins inside the
      themed scope. Arguably an explicit reader preference should take precedence.
- [x] **Code blocks match the publication theme** — rather than synthesizing syntax colours from
      four theme colours (inventing a whole colour system per publication, which reads as noise
      next to hand-designed ones), `pickCodeTheme` (`#/server/shiki/match-theme`) scores Shiki's
      65 bundled themes against the publication's background/text/accent by perceptual ΔE in
      OKLab, weighted toward the accent, and filtered to the requested light/dark type. The
      chosen theme is loaded on demand by the highlighter, falling back to the editorial theme
      if it can't be registered. Gated per-reader: `usePublicationThemeForRequest` is resolved
      alongside `themeModeForRequest`, so a reader with the preference off keeps editorial code
      blocks. Two corrections after the first pass: scoring uses the **rendered** surface for
      each scheme (`publicationRenderedSurfaces`) rather than the stated background, which can
      belong to the other mode entirely and was being reused for both; and the background is a
      **gate** (ΔE ≤ 0.035) rather than just a weighted term, because a code block is mostly
      background — a cream `gruvbox-light-hard` panel was winning on accent alone against a
      near-white page. Character still tracks the accent within the gate: magenta → `dracula`,
      gold → `gruvbox-dark-hard`, teal → `min-light` / `vitesse-dark`.
- [ ] **Decorative parts of native themes** — Leaflet `backgroundImage` (20%) / `wordmark` (2%) /
      `pageWidth` (67%), PCKT `tileBackground` (71%) / `transparency` (95%) / `highlightShape` /
      `corners`, Offprint `sizing` (85%) / `effects` (84%), plus PCKT's `link` colour (we have no
      distinct link token). Deferred pending a product call on how far a publication's styling
      should reach into reader chrome — these change shape and texture, not just palette.
- [x] **"Open on original site" preference** — user-menu toggle that bypasses the in-app reader:
      document links (feed/search cards, "More from", embedded standard.site post cards) open the
      article's canonical URL in a new tab (marking it read), and `/a/$did/$rkey` redirects to the
      publication site. Cookie `standard-reader-open-links` for everyone + `user.open_links_externally`
      when signed in (`drizzle/0011_*`); articles without a canonical URL fall back to the reader
      (`#/lib/open-links`, `useOpenLinks`, `OpenLinksMenuItem`).
- [x] **Image server preference** — Settings → Behavior → "Image server" (userinput feature
      request): load blob images from `cdn.bsky.app` or a vetted Bluesky-CDN-compatible mirror
      (porxie / luna / blueat, each probed for `/img/<preset>/plain/<did>/<cid>@<fmt>` on bsky and
      self-hosted PDS blobs). Server URLs stay canonical; the rewrite is render-time via the design
      system's `ImageSrcProvider` + `useResolveImageSrc`. Cookie `standard-reader-image-cdn` +
      `user.image_cdn` (`drizzle/0053_image_cdn.sql`); `renderer-core` 0.5.0 gains `imageCdn` /
      `createImageUrlResolver` / `DEFAULT_IMAGE_CDN`.
- [ ] **Image server: fall back on failure** — a mirror that goes down breaks every image until the
      reader switches back; consider an `onError` retry on `cdn.bsky.app`, and re-probing the list
      periodically (mirrors are community-run). Author-supplied HTML blocks are not rewritten.
- [x] **Reader profile** — browse the signed-in user's likes (`site.standard.graph.recommend` records via `readerApi.getLikes`); `/likes` infinite scroll (20 per page, IntersectionObserver sentinel).
- [x] **Subscriptions manage page** — the sidebar's "Subscriptions" heading links to
      `/subscriptions` (`_layout.subscriptions.tsx` + `subscriptions-table.tsx`): one sortable,
      multi-selectable table of every followed publication _and_ person, with Name / Type /
      Unread / Last post / Articles / Followers / Topic / Lists columns, a client-side
      name-handle-topic filter, and bulk **add to list** / **unsubscribe** (confirmation names
      publication and people counts separately). No bulk mark-as-read: one selection could mean
      thousands of `read` records written to the reader's repo. Selection controls replace the
      result count in the filter row, so selecting never shifts the table. Rows are free from the
      shell's `["feed","sidebar"]` + `["reader","lists"]` caches; the one added query is
      `subscriptions.getPeopleStats` (grouped `documents` + `user_follows` aggregates, so people
      rows get real Articles / Last post / Followers). Bulk writes go through
      `readerApi.unfollowSubscriptions` and `listApi.addToList`; the per-subject unfollow bodies
      live in `server/reader/unfollow-subject.server.ts` (a `.server` module — module-scope
      helpers in a `*.functions.ts` file are not stripped from the client bundle). Virtualized
      via react-aria's `Virtualizer` + `TableLayout` against the **page** scroll
      (`allowsWindowScrolling`, no inner scrollport), with fixed (not measured) row heights —
      skipping the per-row `ResizeObserver` roughly halves the main-thread cost of a fast fling. Four responsive
      column tiers sized to the real content width (the desktop sidebar takes 264px); the
      narrowest keeps one column with the date + unread moved to the row's trailing edge, and a
      toolbar sort control covering the dropped columns.
- [x] **Design-system table fixes** (`src/design-system/table/`, surfaced by the subscriptions
      page): cell content is now a flex box that fills the cell, so a one-line value sits level
      with a two-line name in **both** layout modes (`vertical-align` means nothing to a
      virtualized row's positioned divs); header cells fill the header row, so the sorted column
      — taller because it carries the arrow — no longer drops its label below the others; the
      sort arrow is boxed so it stops inflating that cell; the leading (checkbox) cell's inset
      scales with table size instead of staying 16px at every size; virtualized `rowheader`
      cells fill the row like `gridcell`s already did; a row can mark itself `data-last-row` to
      drop its bottom border, which `:last-child` cannot detect once rows are windowed; the
      virtualized row fills its layout wrapper so its hover/selection background has a box to
      paint in (absolutely-positioned cells left the row itself zero-height, so the wash simply
      vanished); and a synthetic scroll after mount re-syncs the virtualizer's viewport offset,
      which react-aria only ever learns from a scroll _event_ — scroll restoration lands in a
      layout effect, before that listener exists, so reopening a page mid-scroll rendered the
      top window and showed nothing until the reader scrolled. New props:
      `TableHeader variant="filled" | "plain"`, and `rowHeight` / `estimatedRowHeight` /
      `headingHeight` on `Table`.
- [x] **Publication lists (sidebar folders)** — named, ordered lists of publications
      (one level deep, a publication can be in several lists): folder-plus button in the
      Subscriptions header creates one, each list header has an edit (pencil) button opening
      `ListEditModal` (name + description fields, drag-to-reorder ListBox with per-row remove,
      react-aria autocomplete over the remaining subscriptions). List groups render above the
      flat "All" list (desktop sidebar only).
- [x] **Sort the sidebar's subscriptions** — an overflow menu (`⋮` next to the Subscriptions
      heading) holds a **Sort** submenu (**Default**, **Recent activity**, **A–Z**, **Most
      unread**), plus **New list** and **Collapse/Expand all**. **Default** is a true no-op (the
      reader's manually-arranged / natural order, untouched) and is the actual default value —
      **Recent activity** genuinely interleaves publications (by `lastDocumentAt`) and people (by
      `followedAt`, new on `FollowingUser`) into one combined most-recent-first ranking; **A–Z** /
      **Most unread** interleave the same way by name / unread count (`orderSubscriptions` +
      `OrderableSubscription.recentAt` in `use-sidebar-pref.ts`), applied to both a list group's
      own members and the groups themselves. New `subscriptionSort` field on
      `app.standard-reader.sidebarPref` (mirrored to `sidebar_prefs`).
- [x] **Full drag-and-drop subscriptions tree (desktop sidebar + mobile sheet)** — the sidebar's
      Subscriptions section is a single one-level-deep tree built directly on react-aria-components'
      headless
      `Tree`/`TreeItem`/`TreeItemContent` + `useDragAndDrop` (not the `design-system/tree` wrapper,
      which imposes its own level-based indent/chevron-spacer styling — this keeps the sidebar's
      existing flush, no-indent row look) instead of a separate flat list + list-group sections:
      list groups and ungrouped publications/people are siblings at the top level, and each list's
      own members are its children, rendered with the same row style regardless of nesting (both
      use the same `columnGap`, so a nested member's avatar lines up with its group's name exactly
      — a mismatched gap after the drag handle was the earlier cause of a slight nested-row
      indent). Dragging is never implicitly on — a **Reorder subscriptions…** menu item (a
      local, unpersisted toggle, not a `subscriptionSort` value) must be explicitly turned on
      first; it flips to **Done reordering** while active, the overflow trigger itself swaps from
      the settings gear to a checkmark (pressing it directly exits reorder mode), and it's disabled
      (and auto-turned back off) whenever `subscriptionSort` isn't **Default**, since an automatic
      sort computes its own arrangement. Drag handles only render while reordering is genuinely on:
      react-aria-components' own per-item `allowsDragging` render prop reflects only whether drag
      hooks exist at all (`!!dragState`), not `useDragAndDrop`'s `isDisabled`, so it stayed `true`
      (and drag handles kept showing on every row) regardless of reorder mode — fixed by computing
      a local `dragEnabled` flag instead of trusting that prop. While reordering is on, dragging
      supports every rearrangement: reorder lists, reorder members within a list, move a member
      between two lists, move a member into or out of a list, and reorder members relative to lists
      at the top level — with a custom drag preview pill (name + avatar), a drop-target line
      indicator between rows, and a highlighted list row while it's a valid "drop into" target
      (`useDragAndDrop`'s `renderDragPreview`/`renderDropIndicator`/the `data-drop-target` attribute
      react-aria-components sets on the target `TreeItem`). New
      `treeOrder` field on `app.standard-reader.sidebarPref` (top-level order, list at-uris
      interleaved with ungrouped subject ids; supersedes the legacy `listOrder`-only field, kept as
      a fallback for readers who haven't touched the new tree yet) plus a new `setListMembers` list
      mutation (full publications/users array replace in one write, used for member reorder/move).
      Cross-kind (publication vs. person) order **within** one list isn't separately persisted —
      each kind keeps its own relative order, same limitation `ListEditModal`'s member editor
      already has.
      Saved lists (not owned by this reader) are read-only containers in the tree — only their own
      top-level position is draggable, not their membership. The old `ReorderListsModal` /
      `ReorderSubscriptionsModal` dialogs are removed, superseded by inline drag.
      The tree's data-building (`useSubscriptionsTree` in `use-subscriptions-tree.tsx`) and its
      rendering (`SubscriptionsTree` in `subscriptions-tree.tsx`) are shared between surfaces: the
      desktop sidebar (`app-shell.tsx`) computes the tree once and renders it directly, and passes
      the same `topNodes`/`groupNodes`/`dragAndDropHooks` down to the mobile `SubscriptionsSheet`
      drawer, which renders its own `<Tree>` instance from that same data/config (react-aria's
      `dragAndDropHooks` is a stateless hook-factory bag, safe to share across two separate `<Tree>`
      mounts) so the two surfaces can never drift apart. Mobile gained full parity with desktop:
      the same **Sort** submenu, the same **Reorder subscriptions…** / **Done reordering** toggle
      with the settings-gear/checkmark icon swap, and the same drag-and-drop tree (drag preview,
      drop-line indicator, drop-target highlight) inside the bottom sheet — replacing the old
      accordion-style `Disclosure` list groups and flat publication/person rows. The `reorderMode`
      toggle itself is one shared, unpersisted `useState` in `AppShell` (not duplicated per
      surface), since only one of the two `<Tree>` mounts is ever visible/interactive at a given
      viewport width. The `/subscriptions` directory table's own column sorting is
      untouched. Migrations: one consolidated `drizzle/0023_zippy_boom_boom.sql` adds both
      `subscription_sort` and `tree_order` to `sidebar_prefs` (an earlier draft of this PR added a
      transient `subscription_order` column and dropped it again in a follow-up migration — since
      neither had reached `main`, squashed into the single clean migration instead of preserving
      that history).
- [x] **Fixed: sidebarPref not seeded by the root bootstrap, causing a first-paint flash** —
      `__root.tsx`'s root loader seeded `sidebar` / `lists` / `savedLists` from `getShellBootstrap()`
      but never `sidebarPref`, even though `loadShellSnapshot` already returns it alongside the
      other three. Every signed-in page load rendered list groups expanded and hidden nav items
      visible for a tick, then snapped to the reader's real collapsed / hiddenNav / subscriptionSort
      state once a client-side fetch resolved (also meant drag-and-drop could appear briefly
      enabled/disabled incorrectly before the real sort mode loaded). Fixed by seeding
      `sidebarPrefQueryOptions()` in `__root.tsx` alongside the other three, and by widening
      `ensureShellSnapshot`'s (`shell-queries.ts`) already-seeded guard to require both `sidebar`
      _and_ `sidebarPref` present — a partial seed no longer silently skips the snapshot fetch.
- [x] **Shareable list pages** — every list has a public route `/l/$did/$rkey` (hero with
      name/description/owner handle, **Articles** tab with a paginated feed across member
      publications + **Publications** tab with ranked member rows and follow buttons, social meta).
      Owners get Edit and Delete buttons (delete confirms, then returns home); other signed-in
      readers get **Add list / Remove list**, which
      writes/deletes an `app.standard-reader.listSave` record — saved lists then render as
      extra sidebar groups (attributed `name · @owner`, label links to the list page).
- [x] **Customize sidebar (hide nav items)** — a **Customize sidebar** toggle in Settings reveals a
      per-item switch for each primary nav link (Home, Latest, Saved for later, Collections, Discover,
      Search); turning one off hides it from both the desktop sidebar and the mobile bottom-nav.
      Subscriptions and its list groups stay put (never hideable). Persisted on the
      `app.standard-reader.sidebarPref` singleton (`customizeNav` gate + `hiddenNav` id set,
      mirrored to `sidebar_prefs`); when the toggle is off every item shows regardless. Shared nav
      metadata lives in `src/lib/sidebar-nav.ts`.
- [x] **Saved lists act as virtual subscriptions** — feeds, the sidebar, unread counts, and
      mark-all-read operate on the reader's _effective_ follow set (subscriptions ∪ saved-list
      publications) via `effectiveFollowUris` in `src/server/reader/saved-lists.ts`; saved
      lists are resolved from the PDSes with a 60s per-reader cache (busted on save/unsave),
      and recommendation rails anchor on / exclude the effective set so list members aren't
      re-suggested. No `site.standard.graph.subscription` records are written.
- [x] **Per-page OG cards** — satori-rendered Open Graph images for the main routes (Today, Discover, Latest, Saved, Search, About, Sign in) in the site-card editorial style, served from `/api/og/page/$slug` (`src/server/og/page-card.tsx`); copy lives in `PAGE_OG_CARDS` and each route's `head` emits full social meta via `pageSocialMeta` (`src/lib/site-metadata.ts`). Article quote shares and the site-wide card already had their own OG endpoints.
- [x] **Article + publication OG cards** — publication-themed satori cards for plain article links
      (`/api/og/article?did&rkey`, `src/server/og/article-card.tsx`: kicker, headline, description,
      pub icon/handle footer, date + reading time, cover image side panel when present) and for
      publication profiles (`/api/og/publication?did&rkey`, `src/server/og/publication-card.tsx`:
      icon, topic kicker, name, description, @handle + readers/posts footer). Both reuse the quote
      card's theme resolution (`resolveQuoteOgColors`, WCAG-guarded). `/a/...` (non-quote) and
      `/p/...` route `head`s now emit full social meta via `siteSocialMeta` +
      `articleOgImageUrl`/`publicationOgImageUrl`. `loadOgImage` fetches original blobs first
      (png/jpeg pass through, alpha preserved) and falls back to the Bluesky CDN `@png` variant
      for formats satori can't parse (webp blobs previously 500'd quote cards too).
- [x] **List OG cards** — editorial-style satori cards for shared publication lists
      (`/api/og/list?did&rkey`, `src/server/og/list-card.tsx`: "Publication list" kicker, name,
      description, overlapping row of up to 6 member icons + "+N" bubble, by @owner +
      publication-count footer). List record comes from the PDS (`fetchPublicList`); member
      icons/owner handle hydrate from the read model. `/l/...` route `head` emits the card via
      `listOgImageUrl`; cached more briefly than article cards since lists are editable.
- [x] **Collection OG cards** — publication-themed satori cards for magazine collection links
      (`/api/og/collection?did&rkey`, `src/server/og/collection-card.tsx`: theme colors,
      publication kicker, collection title, editorial/description, "In this issue" TOC, feature
      count). `/collection/...` route `head` emits the card via `collectionOgImageUrl` +
      collection-specific title/description.
- [x] **OG render memory leak** — satori caches its font loader per `fonts` array and appends
      every fallback face to it, so passing the process-lifetime `loadOgFonts()` array grew the
      loader with every CJK/symbol segment ever rendered (suspected driver of prod RSS creeping
      3.3 → 5.4 GB between restarts).
      `ogSatoriOptions` now hands satori a per-render copy; the user-text-keyed fallback/subset/
      emoji caches and the TTL-only comment/session caches go through `setCapped`
      (`src/lib/capped-map.ts`); `loadOgImage` skips images over 8 MiB.
- [x] **standard.site discovery hints** — `/p/...` emits
      `<link rel="site.standard.publication" href="at://…">` and `/a/...` emits
      `rel="site.standard.document"` (+ the publication hint when the document belongs to one),
      per https://standard.site/docs/verification/#discovery-hint (hints only; verification
      stays with the publisher's `.well-known`). `/collection/...` emits the same pair for the
      collection manifest document. Part of the site.standard spec and still the only thing many
      clients read — kept permanently, not a migration step.
- [x] **`at:` record meta tags** — the topic convention adopted across the network in 2026
      (`at:canonical` / `at:alternate` / `at:author`), emitted _alongside_ the rels above.
      `/a/...`, `/p/...`, `/l/...`, `/u/...` and `/collection/...` declare their records via an
      `atMeta` key on loader data; `AtRecordMeta` renders them as raw tags in `RootDocument`'s
      `<head>` (route `head.meta` dedupes by `name` and the convention repeats). We deliberately
      do not emit `at:me` — every record we render belongs to someone else. Discovery-hint
      parsing reads the meta tags first and falls back to the rels, so peers that drop the old
      tags still resolve. See `src/lib/at-meta-tags.ts`.
- [x] **HTML `rel=canonical`** — the reader renders other people's writing natively, so an
      article page here is a near-duplicate of the same article on the publication's own site.
      `/a/...` and `/comic/...` canonicalize to the publication's own page for that article when
      one is known (`articleSourceUrl`, strict — never the publication root); `/collection/...`
      self-canonicalizes because an edition is our own curation, and `/p/...`, `/l/...`,
      `/u/...` self-canonicalize to fold their `?filter=` / sort / tab variants onto one URL.
      No `noindex` anywhere: canonical hands the ranking signal back to the publisher while
      keeping us crawlable, and the reader page can still win when the original is unstable.
      Helper: `canonicalLink` in `src/lib/site-metadata.ts`. Requested in
      https://userinput.app/d/did:plc:bpotnohnlgcj3fbmp7ugx4en/3ms3oynnzff2l.

## 7. Discovery engine (network-powered)

- [x] **Recommended for you** — blends co-subscription, co-recommend (`publication_corecommends`), and likes from co-readers.
- [x] **Followed by people you follow** — co-subscriptions + likes from co-readers.
- [x] **Trending publications / Trending articles** — cron-precomputed normalized scores (decay,
      velocity, z-score blend, Constellation backlinks, distinct recommenders excl. self); 4-day
      recency gate; per-publication + per-author diversity caps on rail reads. The full Trending
      page requires one recommender other than the author, so it can't be filled by volume alone
      (a porn site's feed had taken a third of it), and lists at most two per author.
- [x] **Adult content off Trending, network-wide Latest and the signed-out app** — hourly `adult_publishers` sweep plus a
      read-time title filter; signed-out feeds also cap bursts from one author.
- [x] **Spam accounts off every network-wide surface** — hourly `recomputePublisherSpam` sweep into
      `publisher_spam` (`drizzle/0055_*`), judged by Jev ([`judge.ts`](src/server/spam/judge.ts)) and
      read by [`spam-filters.ts`](src/server/reader/spam-filters.ts). `pnpm backfill:spam` judges
      everything due at once, for the first run after deploy.
- [ ] Let readers report a publication, feeding `adult_publishers` / `publisher_spam` `manual` rows.
- [x] **Cold start** — popularity fallback (`trending_score` incl. likes) excluding the trending set (rails stay distinct).
- [x] **Readers also follow** — co-subscription + co-recommend affinity on publication profiles.
- [x] **Topics** — auto-derived topic clusters, so Discover stops being ranked by raw tag
      frequency (which put atproto-native topics on top of a page meant to represent the whole
      network). `recomputeTopics()` clusters the tag co-occurrence graph each sweep via
      weighted label propagation and names each cluster with Claude, cached by cluster identity;
      slugs are permanent across drift and renames. Edges count **per publisher, not per article**
      (one blogger's tagging habit had made `fediverse` a Music tag), and the quality bar turns on
      **author concentration** rather than counts (the top-3 network tags are one bot network on a
      single DID that clears every count threshold). Surfaces: a personalized rail on `/discover`,
      the `/topics` index with search, and `/topics/$slug` with Articles + Publications
      tabs and sub-area chips back into `/tag/$tag`.
      Bridgy Fed's passive `*.web.brid.gy` mirrors are never _shown_ — no bridged publication or
      article appears in a topic — but they do feed the co-occurrence graph, because they are
      75% of the tagged corpus and excluding them there too leaves only 5 publishable topics
      instead of 44. The test is on the document's **author**, not its publication: most bridged
      content is loose documents with no publication row, so a publication-level test missed 82% of
      it. (`*.ap.brid.gy` is never excluded — those authors opted in.)
      Ops: `pnpm topics:derive` inspects read-only; `pnpm topics:recompute` runs the pass.
- [x] **Topics — mega-cluster splitting + junk tags** — clusters over 150 tags are re-split on
      a tightened subgraph (429 → 124 max), and placeholder tags (`uncategorized`, `read more`,
      `@gmail.com`, bare numbers, single letters) never enter the vocabulary.
- [x] **Topics — semantic tag edges** — `tag_embeddings` + MiniLM, embedding each tag by the
      titles of articles carrying it, so subjects whose publishers split still cluster together
      (`typescript`+`css` are now one Web Development topic). Off unless
      `TOPIC_EMBEDDINGS=1`; ~4 min to build the cache, ~40s per sweep after.
- [x] **Topics — a topic's feed is all its tags** — the Articles tab matched only the ten
      highest-weight tags of a cluster, a fixed cut applied to clusters ranging from 10 to 242
      tags. Measured on the corpus that left **8 of 148 published topics with a completely
      empty Articles tab** and 34 under five articles, matching 16,037 articles where the full
      tag set matches 40,886. Reported by a TV blogger whose posts never reached the TV topic
      because `tv` ranked 11th in a 14-tag cluster. Scoping to member publications is what keeps
      the tab from drifting off-subject; tag rank was never carrying that. Warm cost on the
      heaviest topics: 80–170ms → 170–400ms.
- [x] **Topics — losing a cluster is not dying** — a published topic was unlisted whenever no
      new cluster matched it at 0.5 Jaccard, which conflated "the clustering reshuffled" with
      "this topic is over". A 24-tag TV topic with 84 publications and 81 authors was dropped
      because a 14-tag Daredevil cluster formed in its place, and its URL now dead-ends at the
      index. Unclaimed published topics are now re-measured on their own stored tags (filtered to
      the live vocabulary) and kept if they clear the retention bar; only failing _that_ unlists
      them. Absorption is the exception — a cluster containing ≥75% of the topic **is** the topic
      re-derived, measured by containment rather than Jaccard so a narrow fragment of a broad
      topic does not count. Sweep summary gains `carriedForward`; watch it for clustering
      instability.
- [x] **Topics — resurrect wrongly-dissolved topics** — the carry-forward fix above is
      forward-only (it considers topics currently `published`), so the topics already lost needed
      a one-off pass: `pnpm topics:repair` (dry run) / `--apply`. Rebuilds each unlisted topic
      from its `signature_tags`, filtered to the live vocabulary through the same predicate the
      graph uses, measures membership against today's corpus, and republishes what clears the
      strict **entry** bar — a topic returning from the dead qualifies on the same terms as a new
      one. Dry-run on a Neon branch: 603 considered → **83 restored**, including
      `tv-and-streaming` (84 pubs, 81 authors) and The Open Social Web (403/361); 474 below the
      bar, 46 dropped as duplicates. Restoring also healed 77 redirect chains that had been
      pointing at unpublished rows.
      Three dedupe passes, all needed: tag containment vs live topics (23), vs each other (1),
      and **display name** vs both (22) — six same-named pairs overlapped just under the 0.75
      containment threshold (two "Books and Reading", three "Live Music and Festivals", two "TV
      and Streaming"), so the namer's own judgement is the tiebreak containment is too blunt to
      make. Verified after apply: zero duplicate names within the restored set or against live.
      Lossy by nature and deliberately so: only the 24-tag signature survives an unpublish, so a
      topic that had 65 members returns with 24, and `topic_tags.weight` is synthesised from
      signature rank. Both heal the next time the topic genuinely re-derives.
- [x] **Topics — reach can substitute for vocabulary breadth** — `MIN_CLUSTER_TAGS = 14`
      measures how broad a cluster's vocabulary is, which fails for subjects written about
      with one dominant tag. `photography` has 186 publishers but its strongest partner
      co-occurs on 13 of them, so its cluster is 12 tags and was rejected — despite 65
      publications and 64 authors, more reach than 116 of the 148 published topics. A
      photography blog with 649 tagged posts was therefore in Middle East Conflict (via
      `opinion`) but in no photography topic. Short clusters now qualify at
      `ABSOLUTE_MIN_CLUSTER_TAGS = 8` when they clear `REACH_WAIVER_AUTHORS = 30` — just
      above the median live topic's 26 authors. Concentration still applies, so "lots of
      authors" is not a loophole for a publication fleet.
      Swept over real clusters with `pnpm topics:analyze-tag-floor` (read-only). Verified
      on a Neon branch: published 148 → **164** from the sweep alone, +13 from the waiver,
      all real subjects (Books and the Writing Life 151 authors, Security and Privacy 99,
      Web Development 82, Street Photography 64, WordPress, Firefox, SQL, terminal
      tooling, fitness, linguistics). Street Photography now carries `photography`, and
      the reporting publication went from 0 to **650** articles in a topic feed. With the
      repair pass on top: **254** published, zero duplicate names.
- [ ] **Topics — keep `topic_tags` for unpublished rows** — would make the repair above
      unnecessary next time and let carry-forward reach back more than one sweep. Costs a few
      hundred thousand rows the read path never touches; the sweep currently truncates both
      membership tables every run, so this needs the delete to become per-slug.
- [x] **Topics — near-duplicate clusters + weak membership** — user report (userinput.app,
      bug): "a huge chunk of topic pages are essentially just duplicates of each other
      (especially AI) and often contain posts with questionable relevance". Measured on prod,
      Nov 2026: **830** published (up from 254 in August — carry-forward ratchets: the
      reshuffled cluster publishes beside the carried topic and nothing reconciled them; 523
      of the 830 were carried), 68 names used 2+ times (_Video Games_ ×20), 61 AI topics,
      694 topics with another topic holding ≥80% of their publications. Membership was any
      publication with one document carrying one topic tag: 49% of 62,817 memberships rested
      on a single document, one blog sat in 761 topics. Fix (`topic-dedupe.ts` +
      `recompute-topics.ts`): (1) membership needs ≥2 matching posts that are ≥10% of the
      publication's tagged output, or ≥50 posts; (2) every sweep collapses duplicates across
      fresh + carried topics by feed-document overlap (≥0.6 of the smaller feed, computed off
      the existing membership scan — no extra corpus query) or tag containment (≥0.5), with a
      1.5× reach advantage for already-published topics so survivors do not flap; absorbed
      topics redirect to their survivor; (3) same-name topics merge after naming; (4) only
      surviving published topics are sent to the naming model; (5) the `superseded_by` write is
      one statement instead of one per unpublished row (~3k round trips across the region
      gap); (6) redirects: a merged topic points at its survivor, a topic with no tag-similar
      successor falls back to the published topic holding most of its feed, a later sweep no
      longer nulls a pointer it has no opinion on, and every chain is resolved to its landing
      page at write time (breaks the 118 A↔B pointer cycles prod carried). Before → after, measured by running the
      sweep on a Neon branch of prod: **830 → 122** published (268 absorbed as duplicates,
      4 by name), and **122 → 122** on three further sweeps with no slug churn (later sweeps
      absorb ~37 re-derived duplicates each — the ratchet is closed); duplicate names 68 →
      **0**; AI-named topics 61 → **7**; topic pairs where one holds ≥80% of the other's
      publications 2,989 → **9**; largest feed overlap between any two surviving topics
      **0.58**; memberships 62,817 → 4,124 (single-document memberships 49% → 0); the
      most-shared publication sits in 62 topics instead of 761. Distinct articles reachable
      from some topic 91,123 → 71,465 (78% kept) — before, each sat on ~7 topic pages, after
      ~1.6; sampled losses are mostly misplacements (a Unison backup guide in _AI in
      Business_), and every article stays on `/tag/$tag`. Of the 830 old URLs, 636 now land
      on a published topic in one hop (the rest go to the index — never a 404); pointer
      cycles 118 → 0. Sweep wall clock on the branch: 420s first run, ~280s steady state.
- [ ] **Topics — generic tail tags still admit off-subject articles** — membership is
      fixed, but a cluster can still carry broad tags (_The War in Ukraine_ has `defence`,
      `land`, `safe`, `column`; _Canada US Trade War_ is really a Canada cluster), and the
      feed admits any member-publication post carrying any member tag — so UK Lords debates
      reach the Ukraine page and CFL scores reach the trade-war page. Options: prune
      tags whose in-cluster weight is low relative to their global degree before persisting,
      or precompute the feed (per-document match strength) instead of matching tags live.
- [ ] **Topics — let a fresh cluster inherit an absorbed topic's slug** — when a new cluster
      is clearly bigger than the established topic it duplicates, it currently wins under a
      new slug and the old URL redirects to it. Inheriting the slug instead would keep the
      established URL _and_ refresh its tag set (carried topics' tags are frozen at the sweep
      that last derived them). Needs the absorbed row dropped from the upsert so two rows do
      not claim one slug.
- [ ] **Topics — sidebar entry** — deliberately deferred: needs a new `SidebarNavId`, which is
      persisted in readers' `sidebarPref` records and must stay stable, so it wants its own change.
- [ ] **Topics — editorial overrides** — a `topic_overrides` table keyed by slug (rename,
      re-describe, hide, pin) for when a model-written name needs correcting. The schema is already
      shaped for it; not built because the generated names have held up.

---

## 8. Post-v1 — wire up (Tier 1)

Backend/API exists; UI or copy is missing.

- [x] **Paste handle in Add publication modal** — wired `searchApi.resolvePublicationByHandle`
      into [`add-publication-modal.tsx`](src/components/reader/add-publication-modal.tsx) via
      handle-like input detection in the unified search field (1.1A; no separate tabs).
- [x] **Publication profile — “Followed by …” social proof** — compact line under the header on
      [`_layout.p.$did.$rkey.tsx`](src/routes/_layout.p.$did.$rkey.tsx) via
      `publicationFollowedByCoReaders` + `publicationApi.getPublicationSocialProof` (Bluesky
      follows you follow who also subscribe/like; auth-only).
- [x] **About page** — replace placeholder in [`_layout.about.tsx`](src/routes/_layout.about.tsx)
      with product copy (what Standard Reader is, AT Proto ownership, link to standard.site docs,
      privacy/data model). OG metadata already in [`site-metadata.ts`](src/lib/site-metadata.ts).
- [x] **Privacy policy + site footer** — [`/_layout/privacy`](src/routes/_layout.privacy.tsx) with
      [`PrivacyView`](src/components/reader/privacy-view.tsx); minimal [`SiteFooter`](src/components/site-footer.tsx)
      on layout pages and legal links on [`/login`](src/routes/login.tsx).

## 9. Post-v1 — reader polish (Tier 2)

- [x] **Resume where you left off** — reopening an article restores the reader's position, and
      `/history` opens with a **Continue reading** shelf (six most-recent in-progress articles,
      each with a percent-read meter). Position is the one bit of personal state kept **off**
      the protocol: reads are public records, and how far you got is a different kind of fact.
      A private app-local table ([`reading-progress.ts`](src/db/schema/reading-progress.ts),
      `drizzle/0037_*`, keyed `(owner_did, document_uri)`, never touched by the ingester) plus a
      per-device `localStorage` mirror ([`reading-progress.ts`](src/lib/reading-progress.ts)).
      Local drives the restore because it can be read before first paint and works offline;
      the server copy carries position across devices and only wins when it is newer and the
      reader hasn't already scrolled. That correction is armed whether or not this device
      remembers anything — gating it on a local copy meant a device that had never seen the
      article, the one case cross-device sync exists for, was the one case it couldn't serve. Rows live only between 2% and 95%, so the table _is_ the
      shelf. All of it in [`use-reading-progress.ts`](src/components/reader/use-reading-progress.ts),
      which also owns the sticky-chrome progress bar it replaced.
      The settle window **corrects** scrolls it didn't ask for and never saves one, because the
      router's own `scrollRestoration` runs on `onRendered` from a layout effect mounted after
      the route's tree — so every in-app navigation scrolled a freshly-restored article back to
      the top a beat later, and the 0 that measured was written a second after that. Writes
      outside the band delete, so one clobbered restore erased the position from the device, the
      server and the shelf: the feature appeared to work exactly once. Covered by
      [`use-reading-progress.test.ts`](src/components/reader/use-reading-progress.test.ts).
      **The router is switched off for this route rather than raced** —
      [`routerOwnsScroll`](src/lib/router-scroll.ts), passed to `scrollRestoration` as a function.
      Correcting after the fact meant racing three separate actors (the `onRendered` handler, the
      inline `<script>` Start injects into the SSR'd HTML, and the `sessionStorage` cache they
      share), and the race was lost often enough to look random. The function form guards all
      three — including whether the inline script is emitted at all. A `#hash` keeps the router,
      since on a hard load that script is what scrolls the anchor into view and the article view
      declines to restore over one. Verified in a browser both ways: with restoration on, the
      router's `scrollTo({top:0})` lands right after ours and the position is deleted; with the
      opt-out, the only scroll calls on the page come from this hook.
      The in-hook settle window stays as a **backstop** for anything else that scrolls unasked.
      Input alone does not end it — inertial scrolling doesn't stop because the page changed, so
      momentum from the feed keeps arriving here. What ends it is a scroll a hand could plausibly
      have made; landing at the very top _without having passed through anywhere else_ is a
      teleport and gets corrected. Deliberately not a distance test: measured in the running app,
      a 1498px article on a 664px viewport restores to ~417px, so "was the jump taller than a
      screen" is dead code at the size articles actually are. The unmount flush is guarded the
      same way, so leaving fast can't write a reset on the way out. The rule throughout: losing
      the landing is a nuisance, losing the position is data loss, so ambiguity keeps the stored
      value.
      A `#hash` in the URL now opts out of the restore entirely — an anchor the reader asked for
      out loud outranks a position we remembered for them.
      Gated on "Track reading history"; clearing history clears positions too.
      **Before deploy:** run `pnpm db:migrate` (migration `0037`) — the shelf query 500s without
      the table.
      `/history` is in `OFFLINE_ROUTES` (see **Offline reading** below), so the list and the shelf
      both survive a dead connection.
      Known gap, deliberately deferred: an offline "Start from top" is a paused mutation, so killing
      the PWA before reconnect leaves the server row and the position comes back. It wants the
      durable write outbox the app doesn't have yet.

- [x] **Web push notifications (v1)** — a bell on a publication page
      ([`publication-actions.tsx`](src/components/reader/publication-actions.tsx)) and an author
      page ([`author-actions.tsx`](src/components/reader/author-actions.tsx)) that notifies you when
      that source publishes. Both heroes share one shape: a Follow/Subscribe split button whose
      chevron holds every other action, with the bell trailing it.
      Deliberately independent of subscribing: the bell doesn't touch your feed.
      Three tables ([`push.ts`](src/db/schema/push.ts), `drizzle/0034_*`), push listeners imported
      into the existing Workbox SW ([`push-sw.js`](public/push-sw.js) via `workbox.importScripts`),
      the tap worker's whole involvement is one `INSERT`
      ([`enqueue.ts`](src/server/push/enqueue.ts)), and a new `push-cron` service sends
      ([`run.ts`](src/server/push/run.ts)). Settings gets one section: enable on this device +
      turn off everywhere. On iOS the bell stays live and opens add-to-Home-Screen instructions
      ([`ios-install-prompt.tsx`](src/components/reader/ios-install-prompt.tsx)), since that's the
      one unsupported case a reader can fix.
      **Before deploy:** create the `push-cron` Railway service with its Config File Path set to
      `railway.push.json` (see the note in §0), generate a VAPID pair
      (`pnpm --filter standard-reader exec web-push generate-vapid-keys`), and set
      `VAPID_PUBLIC_KEY` on `web` plus all three VAPID vars and `PUBLIC_URL` on `push-cron`.
      Without the keys the cron exits cleanly having done nothing.

  - [ ] **Push follow-ups** — only if v1 gets used: a notifications inbox, per-source management
        in settings, digest-style batching for readers who follow many sources, and pruning
        `sent`/`failed` queue rows by age from the hourly recompute sweep.

- [x] **Mirrored websites hidden by default** — a reader who never touched "Bridged accounts" now
      gets "Hide mirrored" rather than "Show all" (`null` in `user.exclude_web_bridge`; an explicit
      choice stands). XRPC and MCP callers with a DID token get the setting saved on their account
      instead of an unconditional "show all".
- [x] **"Hide mirrored websites" setting** — an account-level toggle
      (`user.exclude_web_bridge`, originally default off; [`exclude-web-bridge.ts`](src/lib/exclude-web-bridge.ts),
      `drizzle/0033_*`) that drops Bridgy Fed's bulk `*.web.brid.gy` mirrors from every
      network-wide surface: Latest "All" + badge counts, home network/trending, Discover
      directory + rails + known-publication count, search, tag pages (feed, directory, counts,
      "follow all"), related articles, and the digest's network section. Never applied to the
      reader's own subscriptions, to a publication/article page they opened, or to a handle/URL
      they searched by name; never to `*.ap.brid.gy`. Two perf shapes were load-bearing, both
      measured against a prod-scale copy: the filtered Latest badge is a second precomputed
      `network_stats` scalar (a live filtered count is 26.5s), and the tag feed switches to a
      tag-first `MATERIALIZED` query (`selectTagArticleUris`) because the ordinary
      date-index walk discards ~200k rows to fill a page on mirror-dominated tags — 3.2s–19.2s
      before, 225ms–2.6s after. Everything else lands within ~35ms of unfiltered.
- [x] **Signed out shows no bridged accounts** — a request with no reader session now hides
      _every_ `*.brid.gy` repo (the opt-in `*.ap.brid.gy` bridge included) across the same
      network-wide surfaces the setting above covers. Signed in is untouched: the setting keeps
      its default (off) and its web-bridge-only meaning, so signing in adds the bridges back
      rather than taking anything away. The read-model's boolean became a three-state
      `BridgeExclusion` (`false` / `"web"` / `"all"`) in
      [`bridged-repo.ts`](src/lib/atproto/bridged-repo.ts); only the `ILIKE` suffix differs
      (`bridgeHandlePattern`), so every query shape and its measured cost is unchanged.
      `resolveReaderSessionPreferences` decides the scope once and reports `hasReaderSession`
      alongside it, so the XRPC AppView can keep the signed-in default for a DID-token caller
      whose cookie it cannot see (`effectiveBridgeExclusion`). Discover's rails and the digest
      keep their unconditional web-bridge floor via `curatedBridgeExclusion`, which never
      narrows `"all"`. Still reachable signed out, deliberately: a bridged page opened by link
      and a handle/URL searched by name. Topic pages are unchanged — `topic_publications` is a
      precomputed, reader-independent table, so `*.ap.brid.gy` members still appear there.
- [x] **"Bridged accounts: Hide all" for signed-in readers** — the "Hide mirrored websites"
      switch became a three-way segmented control (Show all / Hide mirrored / Hide all) backed
      by `BridgeExclusion`, so a signed-in reader can drop every `*.brid.gy` account, not just
      the web mirrors (userinput.app feedback: "filter out ALL brid.gy posts"). New nullable
      `user.exclude_all_bridges` column (`drizzle/0046_*`) wins over `exclude_web_bridge`; see
      [`exclude-web-bridge.ts`](src/lib/exclude-web-bridge.ts). The Latest "All" badge for
      "all" reuses the web-only `network_stats` scalar, like signed-out does — `*.ap.brid.gy`
      is a rounding error next to the mirrors.
- [x] **Post language tagging + the "Languages" feed filter** — the `document_languages` table
      (`lang` / `confidence` / `source` / `detected_at`, `drizzle/0048_*`), derived by
      [`src/server/lang/`](src/server/lang/detect.ts) from the indexed text, since
      `site.standard.document` has no language field. GlotLID (quantized, Git LFS in `models/`)
      over a cleaned prose sample, mapped onto the closed ~65-language vocabulary in
      [`content-language.ts`](src/lib/content-language.ts); languages outside it (Tatar, Pashto, …)
      stay untagged rather than filed under a neighbour. Detected in `upsertDocument` in the ingest
      worker (~0.3 ms); the web server never loads the model and leaves its on-demand writes to the
      hourly sweep, which also sends GlotLID's unsure ~1–2% to the Jev tiebreak
      ([`jev.ts`](src/server/lang/jev.ts), `JEV_API_KEY`). `pnpm backfill:languages` does the
      initial corpus. The reader preference (`user.feed_languages`, default empty = all) narrows
      exactly the surfaces "Hide mirrored websites" narrows, and nowhere else. **Untagged documents
      always pass** — the filter narrows on positive evidence only, so a detector miss shows you a
      post you didn't ask for rather than hiding one you did. The Latest badge needed per-language
      `network_stats` rows (one `GROUPING SETS` scan, summed at read time) for the same reason the
      web-bridge badge needed its own scalar.
- [x] **Benchmark the detector** — [`scripts/lang-bench/`](scripts/lang-bench/): franc vs GlotLID,
      OpenLID-v2, fastText lid.176, NLLB-LID, XLM-R and Jev on 1,049 labelled documents. Bad-tag
      rate: franc 15.7%, GlotLID 0.4%, Jev 1.7%. Picked GlotLID with a Jev tiebreak.
- [x] **After deploying language tagging** — ingest loads the model (logs
      `ingest.languageModel loaded: true`), `JEV_API_KEY` is set on the ingest service, and the
      corpus is backfilled (2026-10-23: 3.61M tagged by GlotLID, 14.5k settled by Jev, 561k with
      too little prose). The abandoned first-draft columns on `documents` are dropped.
- [ ] **Publication-level language** — Discover's publication rails and the directory currently
      ignore the language filter, because a publication has no single language and inferring one
      needs a derivation of its own (dominant `document_languages.lang` per publication, recomputed with
      `publication_stats`). Worth doing once there is evidence readers expect the filter to reach
      the rails; a wrong publication-level language is worse than none, since it would hide a
      whole source.
- [ ] **Re-examine low-confidence language tags** — once there is a tagged corpus, check whether
      GlotLID's 0.5 and Jev's 0.8 floors are in the right place against `confidence` /
      `source`, and whether a sweep should re-run detection after a document's body grows (a
      stub indexed before its content resolved keeps the language detected from its title).
- [x] **Reading typography preferences** — font size / measure (and optional sans body) on the
      article wrapper; cookie + optional `user` column (same pattern as [`open-links.ts`](src/lib/open-links.ts));
      menu item alongside [`OpenLinksMenuItem`](src/components/OpenLinksMenuItem.tsx)
      (`ReadingTypographySubMenu`, `useReadingTypography`, `drizzle/0012_*`).
- [x] **PWA install readiness** — Phase A: PNG icons (192/512), `apple-touch-icon`, expanded
      manifest + head tags in [`__root.tsx`](src/routes/__root.tsx).
      Regenerate via `pnpm icons:generate`. Phase B shipped as asset caching only; the
      "not offline articles" limit was lifted by **Offline reading** below.
- [x] **Themed PWA system bars** — the manifest is a server route
      ([`manifest[.]json.tsx`](src/routes/manifest[.]json.tsx) +
      [`pwa-manifest.ts`](src/lib/pwa-manifest.ts)), not a static file, so `theme_color` /
      `background_color` follow the reader's theme. Firefox on Android paints an installed
      PWA's status bar and navigation bar from `theme_color` and never reads the live
      `<meta name="theme-color">`, so the hardcoded light color framed a dark-mode reader's
      page in pale bands ([report](https://bsky.app/profile/chevindu.com/post/3mtl45ibur222)).
      The colors ride on `PWA_THEME_COOKIE`, written pre-paint by `RESOLVED_SCHEME_SCRIPT`
      (the client is the only side that can resolve `system` mode), and the `<link rel="manifest">`
      carries `crossorigin="use-credentials"` so the cookie is actually sent.
- [x] **Offline reading (installed app)** — the open decision above resolved in favour of full
      offline support. A `data` runtime-cache rule in [`vite.config.ts`](vite.config.ts) caches
      `/_serverFn` **GET**s (reads serialise their args into the query string, so each call has a
      stable URL; Workbox routes are GET-only so mutations are excluded), and
      `networkMode: "offlineFirst"` in
      [`query-client.ts`](src/integrations/tanstack-query/query-client.ts) is what lets those
      requests reach the service worker at all — the default `"online"` parked them at
      `fetchStatus: "paused"`, so an offline loader `ensureQueryData` hung forever instead of
      failing. [`offline-sync.ts`](src/pwa/offline-sync.ts) then walks the reader's whole unread
      set (`getUnreadDocumentUris`, keyset-paginated over `selectUnreadDocumentPage`) and pulls
      each body through the _same_ `getArticle` call the article loader makes, warming images via
      real `Image` elements (a `fetch` sets no `destination: "image"`, so the Workbox rule would
      miss it). Gated on the installed app + a device-scoped toggle; stops at 80% of storage
      quota; personal caches are dropped on sign-out.
      Every surface behind the avatar menu is warmed like the feeds rather than left to
      `preloadRoute`: `/history` (five pages, 100 rows) plus the **Continue reading** shelf,
      `/recommended` (five pages of likes), and the reader's own `/u/$did` — the one profile
      `warmFollowedUsers` misses, because nobody follows themselves. All re-walked every pass:
      their heads move whenever the reader opens or likes something, so they can't hide behind
      the daily surface timestamp.
      Only the shelf's six bodies are queued, and they go _ahead_ of the unread backlog — a
      half-read article is already marked read, so no unread walk would ever reach it, and it is
      the likeliest thing the reader opens next. History and likes rows are not queued: those
      bodies are already-read and unbounded, and the storage budget belongs to the backlog, so a
      row without a body dims instead.
      [`RouteError`](src/components/route-error.tsx) is the app-wide `defaultErrorComponent`.
- [x] **"Offline" is probed, never asserted** — a reader on a WebView browser (Via, Android 14)
      got the whole offline treatment on a working connection: wordmark reading "Offline Reader",
      Discover/Search/Collections gone from the nav, `/latest` bounced off its network-wide
      filters, pull-to-refresh disabled. Chromium's Android WebView returns
      `navigator.onLine === false` for the life of the page unless the embedding app holds
      `ACCESS_NETWORK_STATE`, and fires no `online` event to correct it.
      [`online-status.ts`](src/lib/online-status.ts) is now the single verdict and treats the flag
      as a hint: a claimed connection is believed immediately, a claimed _disconnection_ is
      checked with one uncached same-origin request (`/robots.txt`, which no service-worker route
      matches, so a cached answer can't fake reachability). Only a network-level failure counts as
      offline; while offline it re-probes on an interval, on foreground, and whenever a query
      fails. `useOnlineStatus`, `offlineAwareRetry` and `offline-sync` all read it — the last of
      those was refusing to sync at all on those browsers.
- [x] **Signed-out shell after sign-in** — readers (mostly Firefox, brand-new accounts) signed in,
      saw their subscriptions load, then the page looked logged out. The session stayed valid; the
      page itself was rendered as a guest, from a document that reached the server without the
      cookie or from the service worker's cached guest copy. `RecoverMissingSession`
      ([`src/components/recover-missing-session.tsx`](src/components/recover-missing-session.tsx))
      re-checks the session once per page load when the shell is signed out on a browser with a
      saved handle, then clears the guest's cached pages/data and re-runs the loaders. It logs
      `auth.session.recovered`. The navigation cache no longer has a 3s network timeout, so the
      cached page only stands in when the network fails.
- [x] **Content rendering gaps** — PCKT gallery renderer (`blog.pckt.block.gallery`); prod scan
      found 54 documents — implemented grid/list/carousel/masonry layouts via
      [`pckt-gallery.tsx`](src/components/reader/content/renderers/pckt-gallery.tsx).
- [x] **PCKT gallery lightbox** — `blog.pckt.block.gallery` images were the last rendered doc
      images without a lightbox. They now open the shared reader lightbox with prev/next across
      the whole gallery and a thumbnail → lightbox view transition, matching
      [`leaflet-image-gallery.tsx`](src/components/reader/content/renderers/leaflet-image-gallery.tsx).
      Magazine editions still defer to their own image lightbox binding.
- [x] **Leaflet image galleries + lightbox polish** — added `pub.leaflet.blocks.imageGallery`
      rendering with grid/carousel layouts, Leaflet-style shared lightbox for galleries + single
      images, CSS `grid-lanes` with plain CSS Grid fallback, and a shared-element open transition
      from thumbnail → lightbox in
      [`leaflet-image-gallery.tsx`](src/components/reader/content/renderers/leaflet-image-gallery.tsx)
      and [`src/design-system/lightbox/index.tsx`](src/design-system/lightbox/index.tsx).
- [x] **`pub.leaflet.blocks.html`** — Leaflet shipped an HTML block (author markup, optional
      `height` / `aspectRatio`) that read as an unsupported-block placeholder. It now parses in
      both `renderer-core` and the app's leaflet lib, maps onto a new `htmlEmbed` node distinct
      from markdown's raw-`html` node, and renders through
      [`html-embed.tsx`](src/components/reader/content/renderers/shared/html-embed.tsx) — a
      `srcdoc` iframe sandboxed to `allow-scripts` only, sharing the sizing frame with
      `iframe-embed.tsx`. The converter carries it natively to Leaflet and as a sandboxed
      `<iframe srcdoc>` to Markpub; Offprint and pckt have no block for it and report it dropped.
- [x] **Leaflet canvas posts + the rest of Leaflet's blocks** — a reader
      [reported](https://bsky.app/profile/debbieohi.com/post/3mx2a6ria4k23) a canvas post opening
      on "Unsupported block: pub.leaflet.blocks.postHeader" with a 146px decorative vine blown up
      to the full column. A 30-day prod scan found nine Leaflet types we did not know, all in real
      posts: `postHeader` (17 docs), `drawing` (13), `membersOnlyDelimiter` (12), `postsList`,
      `recommendedPubs`, `embeddedCanvas`, `questions`, `reply` — plus linear documents nested
      in canvas blocks. Render-time blocks are dropped, nested linear documents and embedded
      canvases are inlined, canvas widths cap images and drawings,
      [`leaflet-drawing.tsx`](src/components/reader/content/renderers/leaflet-drawing.tsx) draws
      ink as SVG, and
      [`leaflet-members-only.tsx`](src/components/reader/content/renderers/leaflet-members-only.tsx)
      ends a gated post with a notice. `renderer-core` carries the same parser and maps drawings
      to an SVG `data:` image and the delimiter to a `note` callout, so no framework renderer or
      converter target needed a new node.
- [x] **Leaflet canvas layout** — canvas posts now render as laid out rather than as one
      column ([`leaflet-canvas.tsx`](src/components/reader/content/renderers/leaflet-canvas.tsx)):
      the parser keeps each block's placement (x/y, width, rotation, Leaflet's stack order, the
      canvas's size/pattern/background/mobileView, and a parent chain for a canvas shown on a
      canvas) on the flat block list, and `LeafletBlockList` regroups runs of placed blocks into
      a CSS-grid overlay scaled with `zoom: calc(100cqw / 1272px)`. WebKit computes the
      `tan(atan2())` form Leaflet itself uses wrongly with `cqw`, hence the typed division plus a
      `ResizeObserver` fallback. Narrow screens reflow via a `leaflet-canvas` container query and
      offer the original layout in Leaflet's 520px mobile-view frame. Verified on Debbie Ridpath
      Ohi's "Celebration of Life", a character-sheet canvas, and an embedded 624×416 drawing, in
      Chromium and WebKit at 1440px and 390px.
- [ ] **Canvas `postHeader` in place** — the header block is still dropped, leaving the gap it
      occupied (the reader's own header sits above the canvas). Drawing a compact header card in
      its slot would match Leaflet but repeats the title right under ours.
- [x] **Article table of contents** (userinput.app feature request) — a **Contents** button in
      the article's sticky top bar opens a popover of the article's headings (3+ needed), marking
      the section being read. Derived from every content format's parsed blocks
      ([`heading-outline.ts`](src/lib/document/heading-outline.ts)) and linked to slug ids on the
      rendered headings ([`heading-anchors.tsx`](src/components/reader/content/heading-anchors.tsx)).
      `renderer-react`'s `HeadingProps` gained `plaintext` for it. Covered per renderer by
      [`heading-anchors.renderers.test.tsx`](src/components/reader/content/heading-anchors.renderers.test.tsx).
- [ ] **Leaflet publication theme fonts/colours on canvas posts** — positions were authored in
      the publication's font (e.g. JetBrains Mono at 18px); the reader's serif at 16px wraps a
      little differently, which can nudge text into a neighbour on dense canvases.
- [ ] **`page.cavu.blocks.*`** — a third-party app writes its own `screenplay`, `pageBreak` and
      `toc` blocks into `pub.leaflet.content` (3 docs in 30 days); they still show the
      unsupported placeholder.
- [x] **Alternate Bluesky client embeds** — links to `social-app` forks (Witchsky, Mu,
      deer.social, Blacksky) were only ever plain link cards, so an article citing
      `witchsky.app/profile/…/feed/…` showed a bare "Witchsky" card. The client host list moved
      into [`lib/atproto/bsky-clients.ts`](src/lib/atproto/bsky-clients.ts) — shared with the
      extension's [`manifest-hosts.ts`](../extension/src/lib/manifest-hosts.ts), which used to
      carry its own copy — behind `parseBskyClientUrl`, which maps a client URL onto the record
      it addresses (profile / post / feed / list / starter pack). `actorLinkIdent` and
      `parseInternalRoute` now accept every fork, so inline profile links become mention chips
      routed to `/u/$did`; link-card blocks upgrade through
      [`bsky-client-embed.tsx`](src/components/reader/content/renderers/shared/bsky-client-embed.tsx)
      — posts reuse the existing Bluesky post embed (now handle-addressable, not DID-only),
      everything else renders an entity card hydrated from the public AppView
      ([`bsky-entities.ts`](src/server/atproto/bsky-entities.ts)). Unresolvable records fall back
      to the original link card.
- [x] **Brand client embeds** — `BSKY_WEB_CLIENTS` carries each client's name plus its published
      `theme-color` / manifest `theme_color`, and the host list derives from that table so there
      is one place to add a fork. Entity cards show the client name beside the record kind and
      take an accent-tinted border; a post from a fork gets a "View on <client>" line, since
      `bsky-react-post` owns the post card's markup and links it back to bsky.app. The raw brand
      hex is never painted — it goes through `buildMagazinePalette`, the same Radix generator
      behind publication cards, for contrast-safe light + dark values.
- [x] **`at.markpub.markdown`** — full [Markpub.at](https://markpub.at/) support: dedicated
      renderer (`src/lib/markpub/*`, [`markpub-content.tsx`](src/components/reader/content/renderers/markpub-content.tsx)),
      flavor/extensions, facet/lens preprocessing, ingest-time `text.textBlob` fetch
      (`src/server/markpub/resolve.ts`).
- [x] **`site.mochott.article` in `renderer-core`** — [mochott](https://mochott.site) publishes each
      post twice: a `site.standard.document` with the card metadata, and a `site.mochott.article` at
      the **same rkey** carrying the body as a TipTap document. `renderer-core` parses that record
      ([`mochott.ts`](../../packages/renderer-core/src/document/structured-content/mochott.ts)) onto
      the shared block vocabulary — link cards → `website`, embeds → `iframe`, custom blocks →
      interpolated (escaped) `html`, `/api/image/{did}/{cid}` → the PDS blob, and the inline
      `footnote` nodes lifted into the document footnote channel.
- [x] **Ingest the mochott sibling record** — a mochott `site.standard.document` carries no `content`
      at all. Unlike Greengale (whose document carries a `#contentRef` uri, so `hasPendingFetch` has
      something to key on), nothing points at the sibling — it is found by convention: same did,
      same rkey. So it is wired as a **sidecar**, like `app.standard-reader.collection`:
      `site.mochott.article` joins `TAP_COLLECTION_FILTERS`, and `upsertMochottArticle` indexes the
      article record onto the document row as `contentFormat = site.mochott.article`, recomputing
      `text_content` / `has_renderable_body`. Either arrival order converges: a document that
      arrives without content reads the row first and falls back to fetching the article from the
      repo (`src/server/mochott/resolve.ts`) — which also covers repo enumeration, where only
      documents are listed — and never blanks a body the sidecar already stored. Deleting the
      article clears the document's content. Rendering goes through `renderer-react`
      ([`mochott-content.tsx`](src/components/reader/content/renderers/mochott-content.tsx)) so the
      inline footnotes reach the endnotes; search text, the renderable flag and the page reader
      share one parse ([`plaintext.ts`](src/lib/mochott/plaintext.ts)).
- [x] **Backfill existing mochott documents** — `pnpm backfill:mochott-articles` (with `--dry-run`,
      `--refresh`, or a list of DIDs) groups bodyless rows by repo and probes each repo once for
      `site.mochott.article`, so a repo with none costs a single `listRecords` call
      ([`backfill-mochott-articles.ts`](scripts/backfill-mochott-articles.ts)).
- [x] **Serial publications — comic reader + "Up next"** — `preferences.prevNextDirection = "ltr"`
      on a `site.standard.publication` is the publisher declaring that the publication reads
      forwards from its first post. Mirrored as `publications.prev_next_direction`
      (`drizzle/0026_pale_thanos.sql`, ingest handler) and paired with an app-derived
      `publications.serial_kind` — comic vs book — from `recomputeSerialKinds` in the hourly sweep
      ([`recompute.ts`](src/server/ingest/recompute.ts)): a publication whose recent posts are
      mostly **pages of art** is a comic. Both travel to the UI as
      `PublicationCard.serial` ([`serial.ts`](src/lib/publication/serial.ts)).
      A post reads as a page of art (`readsAsComicPage`, [`series.ts`](src/server/reader/series.ts))
      when its body renders an image, the prose beside it is a note rather than a chapter, **and
      the art is at least `COMIC_PAGE_MIN_ART_SHARE` of the blocks the body renders**. Without that
      last test an illustrated newsletter is indistinguishable from a comic — atmosphereconf.org
      classified as one and opened on a shelf of sponsor logos — because "has an image, isn't very
      long" is true of both. The block count comes free from the same walk that lists the images
      (`documentBody`, [`images.ts`](src/lib/document/images.ts)), and separates them with room to
      spare: a comic page scores 0.5–1.0, an announcement 0.05–0.17.
      Serial publication pages list their archive **newest-first** like every other publication —
      an archive answers "what's new here?" far more often than "where does this start?" — with a
      per-publication cookie override for a reader who wants to start at the beginning, resolved
      server-side in `getPublicationDocuments`
      ([`archive-order.ts`](src/lib/publication/archive-order.ts)) so the client needn't know the
      order to page it.
      **Comics** open in a new page-flip reader at `/comic/$did/$rkey`
      ([`comic-reader.tsx`](src/components/comic/comic-reader.tsx)) — a fixed dark theater over the
      **whole publication**: every issue's images, in publication order, as one continuous run of
      pages under a single absolute page number, so opening the cover walks the entire comic rather
      than stopping at the end of each issue. Pages are the images each body renders
      ([`images.ts`](src/lib/document/images.ts)); keyboard / tap-zone / swipe paging, the page in
      the URL, each issue marked read as the reader enters it. The **chrome floats over the art and
      auto-hides**: the bars show themselves on entry and stay until the reader turns their first
      page — a comic nobody has paged through yet is still being introduced, and a countdown under
      that introduction takes it from anyone reading at their own pace — then step aside after an
      idle beat and come back on a middle-zone tap, a mouse move, or Tab. They also stay put for the
      loading, empty and back-cover states, and pin open under pointer or focus. The top bar ends with a **full-screen toggle**
      (`f`, or the button) that puts the theater element full screen so the browser's own chrome
      leaves the art alone ([`use-fullscreen.ts`](src/components/comic/use-fullscreen.ts)) —
      drawn only where the browser says it will do it (`fullscreenEnabled`, either spelling) — which
      on iPhone is never, since iOS reserves full screen for `<video>` and WebKit bug 206854 has
      been open since 2020, so an inert button there would read as a broken reader rather than a
      platform limit (the iPhone answer is the home-screen install the app already supports). Falls
      back to the WebKit-prefixed spelling (iPadOS below 16.4) and is driven off `fullscreenchange`
      so Escape, F11 and the OS keep the icon honest. Beside it, a **note button** lays the writing a
      page published with over the art
      ([`comic-page-note.tsx`](src/components/comic/comic-page-note.tsx)) — a translucent scrim,
      the prose in the theater's own type, and a "Read the full post" escape — so a caption no
      longer costs a navigation to the reading view. The note rides on `ComicPage` from the chunk
      query that already opens each body, and is the body plaintext minus the pages' own alt text
      ([`page-note.ts`](src/lib/comic/page-note.ts)), since the extractors narrate images by their
      alt. It is a React Aria modal portalled into the theater rather than `document.body`, which
      is what keeps it on screen in full screen. The stage keeps `touch-action: pan-y pinch-zoom`
      so a dense page can be pinched into, and **flips to `manipulation` while zoomed** — reserving
      horizontal drags for the swipe is what makes paging work at rest, but it pins a zoomed reader
      to a single vertical track, and swipe stands down at that scale anyway (as it does while a
      second finger is down). Loaded in two tiers
      ([`comic.ts`](src/server/reader/comic.ts)): a **spine** of every issue's title and length (no
      bodies — this is what makes absolute page numbers possible and the counter honest immediately,
      via `documents.body_image_count` derived at ingest and backfilled on demand), plus **chunks**
      of image URLs for a window of issues, held one chunk either side of the reader
      ([`use-comic-pages.ts`](src/components/comic/use-comic-pages.ts)). The article route redirects
      a comic issue there unless `?view=reader`, which is also the reader's way back to the notes.
      **Books** get an "Up next" section under the article
      ([`series-up-next.tsx`](src/components/reader/series-up-next.tsx)) driven by
      `getSeriesContext` ([`series.ts`](src/server/reader/series.ts)) — position, the following
      issue, or a caught-up note.
      Serial metadata fills in **on demand** as well as on the sweep: the tap only writes
      `prev_next_direction` on a record create/update, so `ensurePublicationSerial` treats a NULL
      as "never mirrored" (the ingest handler stores the lexicon default `"rtl"` for a record that
      states nothing, keeping the two apart), reads the record from the PDS once, and derives the
      kind on the spot for a serial — the `backfillXFromRepo` pattern. Without it a publication
      indexed before the column existed stayed an ordinary blog until its author edited the record
      or the 50-repos-an-hour reconcile round-robin reached it, which never completes in a preview
      environment. `pnpm backfill:serial`
      ([`backfill-serial-publications.ts`](scripts/backfill-serial-publications.ts)) warms them all
      up front so no reader pays the first record read. It only visits publications that could
      answer — Leaflet ones (the field is Leaflet's) still holding a NULL, 2.4k rather than 9.3k —
      reads their records from Slingshot 16 at a time instead of resolving and paging each of 6.2k
      publisher repos' PDSes one by one, and writes the result as one bulk `UPDATE` per direction
      rather than a full `upsertPublication` per row. ~40s where the per-repo shape measured
      ~46 min of PDS reads alone.
      A comic publication's page shows a **shelf of covers** instead of its archive list
      ([`comic-shelf.tsx`](src/components/comic/comic-shelf.tsx)) — always, because a comic's
      archive is art and a list of `Pg01`, `Pg02` shows none of it. What one cover stands for is
      `ComicShelf.mode`, decided by `planComicShelf`: when at least 70% of the titles carry an
      issue number ([`issue-title.ts`](src/lib/comic/issue-title.ts)) consecutive pages collapse
      into one cover per issue (`"issues"`, so a reader browses `#1` / `#2` rather than scrolling
      `#1 Cover`, `#1, Pg. 1`, `#1, Pg. 2`); when they don't there is no structure to collapse and
      every post keeps its own cover (`"pages"`, a grid of page thumbnails). One body is opened per
      shelf entry for its art, so a page-per-card comic costs a row per post. Only over the full
      archive — the read/unread filters stay a list, since a shelf can't express "half of issue 3".
      Awaited in the route loader for comics so the shelf is part of first paint.
      **Unread works by the issue**: an issue is unread while any of its pages is, so the shelf is
      reader-scoped — `selectComicShelf` hands each issue the reader's unread pages
      (`selectUnreadDocumentUris`, the same query the archive filter and "mark all as read" use),
      the cover wears the ordinary unread dot, and clicking it opens the reader on the first page
      that reader hasn't seen rather than back at the cover
      ([`shelf-progress.ts`](src/lib/comic/shelf-progress.ts)). `read` records mirror in through
      the firehose, so the server's answer is corrected client-side from the same read caches the
      feeds' unread dots use — walking a comic and stepping back out leaves no stale dots behind.
- [ ] **Reader preference for the comic reader** — comics currently always open in the theater (with
      "Read the notes" as the escape). The magazine has an `open_collections_in_magazine` toggle;
      the comic reader deserves the same opt-out, plus a per-publication override for a serial the
      derivation calls a comic and the reader would rather read as an article.
- [ ] **Syntax highlighting for mochott (and Markpub) code blocks** — `codeBlocksFromContent` in
      [`article-detail-build.ts`](src/server/reader/article-detail-build.ts) only collects code for
      leaflet / pckt / offprint / standard-markdown, so third-party formats render code unhighlighted.
      Mochott bodies do carry `codeBlock` nodes; wiring them means routing the format's blocks
      through the same collector.
- [x] **Discover — “Not following” filter** — toggle on [`_layout.discover.tsx`](src/routes/_layout.discover.tsx)
      All publications section to hide effective follow set ([`saved-lists.ts`](src/server/reader/saved-lists.ts)).

## 10. Post-v1 — save-for-later (Tier 3)

**Decision:** `app.standard-reader.bookmark` lexicon in the reader’s repo (not likes, not app-DB-only,
not offline body cache). Route slug **`/saved`**.

- [x] **Lexicon** — [`lexicons/app/standard-reader/bookmark.json`](lexicons/app/standard-reader/bookmark.json)
      (`subject` document at-uri + `createdAt`; deterministic rkey via `subjectRkey`). Publish via
      `pnpm lex:lint` + `pnpm atproto:publish-lexicons`.
- [x] **Write path** — `COLLECTION.bookmark`, `putBookmarkRecord` / `deleteBookmarkRecord` in
      [`repo-records.ts`](src/server/atproto/repo-records.ts); OAuth scope in
      [`scope.ts`](src/integrations/auth/scope.ts) (re-login required); `readerApi` save/unsave/list/status
      in [`api-reader.functions.ts`](src/integrations/tanstack-query/api-reader.functions.ts) with
      optimistic updates.
- [x] **Read-model + ingest** — `bookmarks` table (mirror [`reads`](src/db/schema/personal.ts)); tap
      collection filter + ingest handler + delete; `reader` track-reason on first write.
- [x] **UI** — `/saved` queue (separate from `/likes`); distinct save toggle on article
      bar + feed cards; user-menu link; empty state copy; infinite scroll (20 per page). Update [`APP_VISION.md`](APP_VISION.md) §5
      when landing.
- [x] **Saved queue sort** — `?sort=` on `/saved` (date saved / published date / publication /
      title); `savedOrderBy` in
      [`api-reader.functions.ts`](src/integrations/tanstack-query/api-reader.functions.ts), sort
      included in the infinite-query key so paging never mixes sort orders.
- [x] **Saved queue sort direction** — `?dir=asc|desc` beside `?sort=`. Absent from the URL until
      the reader flips it, so each field keeps its natural direction (dates newest-first, names
      A–Z) via `defaultSavedSortDirection`; an explicit choice carries across a change of field.
      NULLS stay LAST in both directions so a bookmark whose document is gone never floats to the
      top. Field and order share **one icon menu at every viewport** (two sections in a sheet that
      stays open between picks) — the desktop Select + flip-button pair was dropped, so the
      trigger's tooltip / accessible name now states the current order.
- [x] **Saved queue search + filters** ([userinput.app feature request](https://userinput.app/d/did:plc:fip3nyk6tjo3senpq4ei2cxw/3mrqbtf4pk22o))
      — search and multi-select publication / author / tag filters on `/saved`, in a toolbar above
      the list (the sort control moved out of the masthead's trailing slot to join it, and
      `Masthead`'s now-unused `metaAction` prop was removed). All state lives in the URL
      (`?q=` `?pubs=` `?authors=` `?tags=`) and all filtering is server-side in `getSaved`, so
      paging and counts stay correct across pages. Values within a facet OR, facets AND; tags match
      through `immutable_normalized_tags`. Options come from `reader.getSavedFacets` →
      `selectSavedFacets` (one `UNION ALL` round trip, fetched on idle or first popover open).
      Real queues run to ~90 publications / ~185 tags, so the popover is a react-aria
      `Autocomplete` type-ahead over all three facets at once rather than a plain menu; applied
      filters render as removable chips, and over-filtering gets its own empty state distinct from
      an empty queue.
- [x] **Reading history** — `/history` queue backed by existing
      `app.standard-reader.read` / `reads` table (no new lexicon); `readerApi.getReadingHistory` + user-menu link + empty state; infinite scroll (20 per page). Update [`APP_VISION.md`](APP_VISION.md) when landing.
- [x] **Track reading history setting** — user-menu toggle (cookie + `user.track_reading_history`);
      when off: no `markRead` writes, zero unread counts/dots, hidden Unread tab + Reading history link.
- [x] **Manual read/unread toggle** — reader-facing control to flip an article back to unread
      (deletes its `app.standard-reader.read` record via the existing `markUnread` path). Article-view
      top-bar toggle ([`article-view.tsx`](src/components/reader/article-view.tsx) +
      [`use-article-read-toggle.ts`](src/components/reader/use-article-read-toggle.ts)) and a per-row
      "Mark as unread" button on `/history` ([`cards.tsx`](src/components/reader/cards.tsx) `MarkUnreadButton`).
      `applyMarkUnreadOptimisticUpdate` mirrors the mark-read cache flip in reverse (re-adds unread
      dots/counters, drops the row from Reading history).

## 11. Post-v1 — bigger bets (Tier 4)

After Tier 1–3, as appetite allows:

- [x] **Author view** — `/u/$did` lists all publications from one DID (identity in
      [`profiles`](src/db/schema/profiles.ts)); linked from publication profiles, lists, and article bylines.
      Sifa Resume chip when `id.sifa.profile.self` exists on the author's PDS.
- [x] **Related articles** — “Related reading” rail on article footer (`relatedArticles` in
      `getArticleExtras`: tag overlap + co-read blend, excludes same publication).
- [x] **Share publication / list** — `ShareMenu` on `/p/` and `/l/` (copy link + compose-to-bsky).
- [x] **Subscribe embed** — `ShareMenu` embed option on `/p/`; `/embed/subscribe/$did/$rkey`
      iframe card + `/subscribe/$did/$rkey` flow (subscription-only OAuth scope, auto-follow,
      themed success screen).
- [x] **Themed subscribe login** — `/login/subscribe/$did/$rkey` renders a publication-branded
      login card (publication theme colors + avatar + "Subscribe to NAME", no Standard Reader
      chrome, no saved handles). `subscribe.$did.$rkey` `beforeLoad` redirects signed-out
      readers here; `subscribeLoginPageUrl` in `publication-embed.ts` builds the URL.
- [x] **Follow embed (authors)** — the author counterpart to the subscribe embed. `Embed follow`
      in the `/u/$did` hero menu; `/embed/follow/$did` iframe card + `/follow/$did` flow
      (follow-only OAuth scope, auto-follow, themed success) + `/follow-login/$did` author-branded
      login. Snippet builders in `author-embed.ts`; the iframe wrapper and resize protocol are
      shared with the subscribe embed in `embed-snippet.ts`, and the card itself in
      `components/reader/embed-card.tsx`.
- [x] **Embed buttons guide page** — `/guide/embeds`, its own page rather than a section under
      Publishing: both cards, the three layouts, what the card takes from a brand, what the click
      actually writes, and why it has to leave your page to write it. `/guide/publishing` keeps a
      pointer under its original `#subscribe-embed` anchor so shared links still land.

## 12. Browser extension (WXT)

Full-featured MV3 extension in [`apps/extension/`](../extension/) — popup, page overlay, context menu,
Bluesky badges (bsky.app + `social-app` forks Witchsky, Mu), options page. Backend routes under
[`src/routes/api/extension/`](src/routes/api/extension/).

- [x] **Workspace scaffold** — `pnpm-workspace.yaml`, WXT + React + StyleX + hip-ui aliases,
      root scripts (`extension:dev`, `extension:build`, `extension:zip`), CI build step.
- [x] **Shared link normalization** — [`src/lib/link-target-variants.ts`](src/lib/link-target-variants.ts).
- [x] **Resolve server** — [`src/server/extension/resolve-page-url.server.ts`](src/server/extension/resolve-page-url.server.ts)
      (SR links, `at://`, canonical URL, publication homepage).
- [x] **API routes** — `/api/extension/{session,resolve,bookmark,follow,recommend}`.
- [x] **Connected landing** — [`/extension/connected`](src/routes/extension.connected.tsx) after OAuth.
- [x] **Extension client** — background message router, hip-ui popup, unified content script
      (page overlay + Bluesky badges on bsky.app and its forks Witchsky, Mu), context menus,
      toolbar badge, options page.
- [x] **Extension privacy URL** — [`/privacy/extension`](src/routes/_layout.privacy.extension.tsx) with
      [`ExtensionPrivacyView`](src/components/reader/extension-privacy-view.tsx); cross-linked from site privacy policy.
- [x] **Subscribe from the overlay** — the page chip on an article carries its publication's
      subscribe toggle (same `follow` message → `/api/extension/follow` path as the popup), and for
      articles that only render on their own site "Open" goes to the publication's Standard Reader
      page instead of `/a/…`, which would just redirect back to the tab the reader is on. The popup's
      "View in Reader" falls back the same way (shared rule: `src/lib/extension-open-target.ts`).
      For readers who open links on the original site, resolve adds `?view=reader` to article
      URLs (`src/server/extension/reader-view.ts`), and the article route now lets an explicit
      `view=reader` skip that bounce — so the extension's Open reaches the reader for them too.
- [ ] **Manual QA** — run checklist in [`apps/extension/README.md`](../extension/README.md) (dev + prod).
- [ ] **Chrome Web Store publish** — follow [`apps/extension/store/DEPLOY.md`](../extension/store/DEPLOY.md) (prod API, privacy URL, QA, screenshots, upload).

## 13. AppView XRPC (public API)

Shipped catalog of `app.standard-reader.*` query/procedure lexicons on `/xrpc`, backed by the
Neon read-model. Auth follows AT Proto standard (DPoP + `getSession`, PDS proxy JWT) — no session
cookies on `/xrpc`. Live developer docs at [`/docs/api`](/docs/api).

- [x] **Lexicon defs + query/procedure schemas** — `lexicons/app/standard-reader/` (46 files);
      `pnpm lex:lint` passes (warnings only on unlimited-string).
- [x] **XRPC router** — `/xrpc/$` catch-all, handler registry, AT Proto error responses, CORS.
- [x] **Standard AT Proto auth** — `src/server/xrpc/auth.ts` (service JWT + access token getSession).
- [x] **Shared handlers** — `src/server/xrpc/handlers/`; publication header + mark-read extracted
      to `src/server/reader/publication-header.ts` and `mark-documents-read.ts`.
- [x] **Service DID** — `/.well-known/did.json` with `#standard_reader_appview`; OAuth protected
      resource metadata.
- [x] **Tier 1 queries** — resolve, search, publication/document/directory views.
- [x] **Tier 2 feeds** — latest/trending/tag/author/list/document-context with cursor pagination.
- [x] **Tier 3–4** — personalized reads + write procedures with scope enforcement.
- [x] **API docs page** — `/docs/api` catalog, in-process live examples, footer link.
- [x] **Lexicon docs page** — `/docs/lexicons` reference for all `app.standard-reader.*` schemas.
- [x] **Reader guide (`/guide`)** — the non-technical counterpart to `/docs/*`: eight
      task-shaped pages (welcome, getting started, reading, finding, keeping track,
      personalizing, beyond the app, your data) on their own route tree and topbar, structure
      declared once in `src/lib/guide/navigation.ts`. Linked from the footer, the account menu,
      About, and the developer docs topbar; every page ends at `/feedback`.
- [x] **Comic authoring guide (`/guide/comics`)** — the comic view from the cartoonist's side:
      the `prevNextDirection` setting, the comic/book classifier's thresholds (60% of the 40
      newest posts, ~700 words of prose), the `Series #2, Pg. 7` title convention and its 70%
      match share, cover selection and the 2:3 crop, page notes, alt text, per-page read state,
      and a troubleshooting list for a comic still reading as a blog.
- [x] **Automated guide screenshots** — `pnpm guide:shots` drives Playwright through the shot
      manifest in `src/lib/guide/screenshots.ts` and writes `public/guide/*.png`, so refreshing
      every picture after a UI change is one command. Signed-in shots reuse the perf suite's
      session bootstrap; captures wait on the same `aria-busy` ready signal.
- [ ] **Run the first capture pass** — `public/guide/` is empty until someone runs
      `pnpm guide:shots` against a dev server with `PERF_TEST_*` credentials and fixtures set.
      `<GuideFigure>` degrades to its caption until then, so the pages read fine meanwhile.
      Two things have to be true, and neither held in the agent sandbox where the pages were
      written: (1) the account's app password must be in the **dev server's** `.env` too, or
      every auth-gated route bounces to `/login` (the capture now fails loudly instead of
      saving the sign-in form); (2) the browser must reach the image CDN, or the shots come
      out with broken-image icons where every avatar and cover image should be — see
      `GUIDE_SHOTS_PROXY` in `screenshots/README.md`. Check one shot by eye after the run.
- [ ] **Search across the guide** — Debbie's write-up calls for search once the content grows;
      the guide currently relies on the sidebar and the per-page rails.
- [x] **XRPC test suite** — unit tests for registry, params, dispatch, and handlers
      (`src/server/xrpc/*.test.ts`); optional DB integration via
      `XRPC_INTEGRATION_TEST=1 pnpm test`.
- [x] **Rate limiting** — every `/xrpc` request is charged against a coarse per-IP guard before
      any work (protecting the `getSession` round trip authentication makes), then against a
      per-caller budget keyed on the authenticated DID where there is one, with writes an order of
      magnitude tighter than reads. Responses carry `RateLimit-*`; 429s carry `Retry-After`.
      Budgets in `src/server/rate-limit-policy.ts`, covered by `dispatch.test.ts`.
- [ ] **Shared rate-limit counters** — the limiter is in-memory, so each web replica enforces its
      own copy and the effective ceiling is N× the configured budget. Fine as abuse control; move
      to a shared store if the API ever needs real quotas.
- [ ] **Publish lexicons to network** — `pnpm atproto:publish-lexicons` when `_lexicon.*` DNS ready.
- [ ] **Production smoke test** — curl Tier 1 endpoints on `standard-reader.app` after deploy.
- [x] **`/.well-known/*` routes were never served** — the router plugin skips dot-prefixed
      directories, so `src/routes/.well-known/` produced no routes at all and
      `/.well-known/did.json` + `/.well-known/oauth-protected-resource.json` 404'd in production
      (the service DID document the API docs advertise). Renamed to `src/routes/[.]well-known/`,
      the same escaping the files inside already used.
- [x] **Token auth actually usable by third parties** — `verifyAccessToken` built its PDS client
      with a handler that passed atcute's _pathname_ straight to `fetch()`, so every write on a
      token-authenticated request threw on a relative URL; and `getSession`'s absent `scopes`
      field (app-password sessions, which grant unrestricted repo access) was coerced to `[]`,
      403-ing every scoped write. `scopes` is now `Array<string> | null`, where `null` means "no
      scope restriction to enforce". Covered by `src/server/xrpc/auth.test.ts`.
- [x] **The PDS-proxy path was unusable for everyone** — reported by `mihaizaurus.at` on
      [userinput.app](https://userinput.app/d/did:plc:7qubw2z53qzfturlblaozz4a/3msqg3okp3kc7),
      two independent bugs on the same path. (1) `appviewDid()` percent-swapped the host's dots
      for colons, publishing `did:web:standard-reader:app` — which per the did:web spec names the
      host `standard-reader` with a path segment `app`. A spec-compliant PDS either failed to
      fetch that location or, given the corrected dot-form, fetched the real document and
      rejected it on the self-consistency check, since its `id` still said the colon form. Both
      show up as a 500 from the caller's own PDS, before the request ever reaches us. (2) With
      the DID fixed, `verifyServiceJwt` would still have rejected every proxied call with
      `BadJwtAudience`: it required `did#fragment` as the JWT audience, but `pipethrough` signs
      with the **bare DID** and keeps the fragment form only for matching OAuth `rpc:` scopes.
      Both forms are now accepted, and nothing else. Covered by `config.test.ts` +
      `auth.test.ts`; the docs page now also states the proxy path serves reads, not writes.
- [x] **did:web path segments resolved to the wrong URL everywhere** — the same class of bug in
      all four DID-document resolvers: colons were mapped to `.` (`xrpc/auth.ts`) or to `/` but
      with `/.well-known/` still appended (`atproto/identity.ts`, `labeler/verify.server.ts`,
      `packages/cli`). A path-bearing `did:web:example.com:user:alice` resolves to
      `https://example.com/user/alice/did.json` — no `/.well-known/`. Extracted to
      `src/lib/atproto/did-web.ts` (`didWebDocumentUrl`) with tests; the CLI keeps its own copy
      since it cannot import `#/`.

### Remote MCP server (`/mcp`)

`standard-reader.app/mcp` served straight from the web service — paste the URL into any MCP
client, authorize it, and a model can search/read the network and act for the reader. Tools call
the same `XRPC_REGISTRY` handlers in-process (`src/server/mcp/`), so there is no second
implementation of anything.

- [x] **`/mcp` endpoint** — `src/routes/mcp/index.tsx` on the SDK's
      `WebStandardStreamableHTTPServerTransport` (stateless, buffered JSON, server + transport
      built per request). GET/DELETE answer 405 with an explanation; OPTIONS does CORS.
- [x] **15 tools grouped by intent** — `search`, `resolve`, `get_article`, `get_publication`,
      `get_author`, `get_feed`, `get_lists`, `get_library`, `get_status`, `bookmark`, `like`,
      `mark_read`, `follow`, `manage_list`, `whoami`. Labeler endpoints intentionally excluded
      (asserted by `src/server/mcp/methods.test.ts`).
- [x] **In-process XRPC invocation** — `src/server/mcp/xrpc.ts` resolves the method in
      `XRPC_REGISTRY` and calls its handler with a context built from the reader's restored AT
      Proto OAuth session (`via: "internal"`). Writes hit the reader's own repo with their own
      grant, so the PDS stays the authority.
- [x] **OAuth 2.1 authorization server** — `src/server/mcp/oauth/`: RFC 9728 protected-resource + RFC 8414 AS metadata, RFC 7591 dynamic registration, PKCE-`S256`-only authorization code,
      refresh with rotation, RFC 7009 revocation, RFC 8707 `resource` audience binding. Secrets
      stored SHA-256 only; codes deleted as they are read.
- [x] **Consent screen** — `/mcp/authorize`, reusing the app's existing sign-in. Plain-language
      scope copy, approve/deny, and re-validation of every parameter server-side rather than
      trusting the form post.
- [x] **Schema + migration** — `mcp_client`, `mcp_auth_code`, `mcp_token`
      (`drizzle/0024_ambitious_gargoyle.sql`).
- [x] **Tests** — `src/server/mcp/*.test.ts` + `src/server/mcp/oauth/oauth.test.ts`: tool surface,
      auth gating, argument validation, PKCE, scope narrowing, audience binding, discovery
      documents, error shapes.
- [x] **Settings → Connected apps** — `/settings` lists every live grant (client name, whether it
      can write, last used) with a Disconnect button per row; revoking kills the grant and every
      token descended from it. `mcpApi.listConnectionsQueryOptions` /
      `revokeConnectionMutationOptions`.
- [ ] **End-to-end connector test** — walk a real client (Claude connector) through discovery →
      registration → consent → tool call against a deploy. Discovery, the 401 challenge, and the
      tool surface are verified locally; the full round trip needs a deployed origin and a real
      reader session.
- [x] **Rate limiting** — `/mcp` is guarded per-IP before the token lookup and per-grant after
      it; the token/revocation endpoints per IP; dynamic registration on the tightest budget of
      all (unauthenticated by design, and each call writes a row). Budgets live in
      `src/server/rate-limit-policy.ts`.
- [ ] **Prune job** — `pruneExpired()` runs opportunistically from the token endpoint. If MCP
      traffic is bursty, move it to the recompute cron instead.

## 14. Labelers (moderation)

Standard AT Proto labels: subscribe to labelers, see/blur/hide their labels while reading.

- [x] **Lexicons** — vendored `com.atproto.label.{defs,queryLabels,subscribeLabels}`; app-owned
      `app.standard-reader.labeler.{service,defs,getServices}`, `labelerSubscription`,
      `getLabelers`, `getLabeler`, `getLabels`.
- [x] **Subscriptions** — `app.standard-reader.labelerSubscription` repo record (deterministic
      rkey, per-label visibility prefs), read-model mirror (`labeler_subscriptions`), tap filter,
      subscribe/unsubscribe procedures.
- [ ] **V2 NSID rollout** — `app.standard-reader.labeler.subscription` (nested under the `labeler`
      NSID group) is the successor to the flat `labelerSubscription`. New writes target V2; reads
      accept both; lazy per-reader migration on subscribe/unsubscribe rewrites old records. Phase 1
      (publish V2 alongside legacy, dual-read, lazy migration) is landed; Phase 2 (deprecate legacy
      NSID + scope once no reader has old records) is pending. Requires the
      `_lexicon.labeler.standard-reader.app` DNS TXT record to publish the `labeler.*` group.
- [x] **Discovery** — two registration paths into `labeler_services`, both read from the DB
      afterwards. (a) Our labelers publish an `app.standard-reader.labeler.service` record, indexed
      by tap. (b) Any AT Protocol labeler is resolved from its own declaration — DID doc
      `#atproto_labeler` for the endpoint, `app.bsky.labeler.service` for the label-value
      definitions — on first lookup, then backfilled (`source = 'atproto'`). Handle resolution goes
      through the AppView resolver, so DNS-only handles work. Nothing hardcoded.
- [x] **Account-scoped labels** — labels whose subject is a DID rather than a document. Network
      labelers label accounts almost exclusively (pub-search's `bulk-generated`), so cards resolve
      against both their URI and their author's DID, author/publication headers show account label
      pills, and the labeler detail page has an Accounts tab beside Documents.
- [x] **Directory lists every labeler** — no relevance filter. Readers bring their moderation setup
      with them from Bluesky, so a labeler that has never touched a standard.site document is still
      theirs to see and manage. (An earlier curation rule — list only labelers registered with us or
      demonstrably labeling our corpus — was removed as a deviation.)
      `KNOWN_STANDARD_SITE_LABELERS` survives as a **seed** list only: a network-declared labeler has
      no row until something resolves it, so those DIDs are resolved eagerly when the directory
      loads (`ensureKnownLabelersResolved`). Being absent from it hides nothing — it just means the
      labeler has to reach us some other way (handle lookup, or a reader's ported subscriptions).
- [x] **Discover every labeler on the network** — `discover.server.ts`. A labeler declares itself
      with one `app.bsky.labeler.service` record, so the full set is every repo holding one, which
      relays answer via `com.atproto.sync.listReposByCollection` (~537 repos; ~460 still resolve to
      a live service, the rest are abandoned declarations). `startLabelerDiscovery` scans every 6h
      in the ingest worker and resolves only DIDs we have no usable row for; `pnpm sync-labelers`
      runs it by hand. **The relay index is not authoritative** — five labelers among one test
      reader's real Bluesky subscriptions are absent from it — so discovery is additive and the
      on-demand backfill still matters. Rows missing a handle are re-resolved (capped per run,
      did:web excluded) so the directory heals itself rather than showing a bare DID forever.
- [x] **Don't poll every labeler in the directory** — `syncAllLabels` now covers labelers with a live
      subscription plus our own (`source: "record"`), not every row. The sync runs every 2 minutes,
      so listing the network without this scoping would have meant hundreds of requests per minute to
      other operators' label servers — and `document_labels` filling with labels nobody asked for.
- [x] **Server-side search + pagination for the directory** — hundreds of labelers declare ~15k label
      values between them (>3 MB of definition JSON), so the client can no longer hold the table.
      `getKnownLabelers` takes `{query, limit, offset}`, orders subscribed-first in SQL (a
      client-side sort would only reorder the page it holds), and sends each card just the couple of
      label names it renders plus a total (`labelNames`/`labelCount`). Search matches name, handle,
      description, DID and declared label identifiers; debounced 250ms client-side. ~13 kB/page.
- [x] **Show handles, not DIDs** — `labeler_services.handle` (migration `0027`), resolved from the
      DID document's `alsoKnownAs`. did:web labelers declare none, but for them the DID _is_ the
      host, so it's derived at render (`labelerHandle`). DID remains the fallback.
- [x] **Never block sign-in on the labeler port** — each ported labeler costs a DID-document fetch,
      two repo reads and a PDS write, and running that inline in the OAuth callback added tens of
      seconds to login. `scheduleBskyLabelerImport` is fire-and-forget with in-process guards and a
      scope/stamp check, kicked off by the callback and re-triggered by the signed-in shell read (so
      it covers readers whose session predates the preferences scope, without a second login).
      Resolves are concurrent; the repo writes stay sequential since they all commit to one repo.
- [x] **Port Bluesky labeler subscriptions** — on a reader's first sign-in we read
      `app.bsky.actor.getPreferences` (scope `rpc:app.bsky.actor.getPreferences`), and for each
      `labelersPref` entry create the matching subscription, carrying over `contentLabelPref`
      visibility (Bluesky's `show` maps to our `ignore`; a labeler-scoped pref beats a global one).
      Their moderation setup is in place with no action from them. **Read-only** — we never call
      `putPreferences`, so nothing here can rewrite someone's Bluesky settings. One-shot, stamped by
      `user.bskyLabelersImportedAt`: importing is additive, so re-running would resurrect labelers
      the reader has since unsubscribed from here.
- [x] **Subscribe / unsubscribe from the directory** — each card on `/labelers` carries the control,
      and subscribed labelers sort to the top so a reader lands on their own setup.
- [x] **Mute a labeler without unsubscribing** — `enabled` on
      `app.standard-reader.labeler.subscription` (absent = enabled; only an explicit `false` mutes,
      so existing records are unaffected). For a labeler a reader keeps on Bluesky but doesn't want
      acting here. The subscription and its per-label prefs are untouched; only label _resolution_
      skips it (`readerSubscriptionsImpl`), so muting stops badges, warnings, and hiding everywhere
      at once, and unmuting restores exactly what they had. `setLabelerPref` carries `enabled`
      through, since `putRecord` replaces the whole record and would otherwise un-mute on any pref
      change. Rendered as a **switch** labelled "Muted" (state, not action) on both the directory
      card and the labeler page — on means muted, the inverse of `enabled`.
- [x] **Subscribing writes an explicit pref for every label**, defaulting to `warn`
      (`subscriptionLabelPrefs`). Previously a new subscription stored no prefs and the toggles
      showed a render-time fallback that was never written anywhere, so the UI disagreed with the
      repo — and a labeler editing its own `defaultSetting` later would silently change how an
      existing subscription behaved. `warn` rather than the labeler's declared default because
      `hide` makes documents vanish unexplained and `ignore` makes the subscription look broken.
      The Bluesky import follows the same rule, so a ported labeler and a hand-subscribed one are
      indistinguishable apart from the choices Bluesky actually recorded.
- [x] **Label toggles apply optimistically** — each change is a PDS write, and waiting on it before
      moving the control (then refetching the labeler and every `["labels"]` query on top) froze the
      page for about a second per click. The control moves immediately; the write returns the
      authoritative prefs so nothing is refetched, and only `["labels"]` is invalidated since a
      visibility pref changes document treatment, not the labeler or its directory placement.
      Muting is optimistic the same way. Also fixed: `["reader", "labelers"]` is not a prefix of
      `["reader", "knownLabelers"]`, so the card you just acted on kept its stale state.
- [ ] **Give our labelers real did:plc accounts** — `claudeslop` and `botlabeler` are `did:web`, and
      a `did:web` has no repo, so they cannot publish the standard `app.bsky.labeler.service`
      record. That is the only reason the custom `app.standard-reader.labeler.{service,defs}` +
      `getServices` descriptor path still exists. Migrating them to `did:plc` accounts with repos
      lets us delete those lexicons entirely and leaves no deviation. Requires creating accounts and
      re-signing under new DIDs; labels already emitted keep the old `src` until re-emitted.
- [ ] **Retire `app.standard-reader.labeler.subscription`** — blocked on the above and on a local
      write target. Bluesky preferences are read-only to us, so a reader's own subscribes /
      unsubscribes need somewhere to live; today that is this record in their repo. Retiring it
      means either moving that state into our DB (giving up repo ownership of it) or writing
      Bluesky preferences (rejected: `putPreferences` is read-modify-write over the whole blob).
- [x] **Settings → Labelers** — `/settings/labelers` (add by handle/DID, list subscriptions) +
      `/settings/labelers/$did` (info, subscribe, per-label hide/blur toggles, labeled documents).
- [x] **Reader display** — badge + content warning on labeled documents per the reader's prefs.
- [x] **claudeslop** — standalone reference labeler (`services/claudeslop/`): Jetstream → heuristic
      AI-writing detector → signed labels (SQLite) → `queryLabels` + `subscribeLabels`.
- [x] **Feed-level hiding** — `hide`-labeled rows are filtered out of the home and latest feeds,
      by a label on the document or on its author's account.
- [x] **Signature verification** — the label sync verifies every label's `sig` against the
      labeler's `#atproto_label` key (resolved from its DID document, cached, re-resolved once on
      mismatch to absorb key rotation) before mirroring it. Unsigned or unverifiable labels are
      dropped and counted in the sync log. See `src/server/labeler/verify.server.ts`.
      **`neg` must be included whenever the labeler serialized it, `false` included.** Labelers
      disagree on how to encode a non-negated label — some omit `neg`, others write `neg: false` —
      and the signature covers whichever form that labeler produced. Dropping a present `neg: false`
      invalidated every active label from the second group while their `neg: true` retractions still
      verified. Measured across the labelers a real reader subscribes to, rejections went
      **23,923 → 1**: stechlab 0 → 2000 labels, us-gov-funding 0 → 816, github-labeler 0 → 384.
      An earlier note here blamed those labelers' signing; that was wrong, and the giveaway was that
      _some_ of github-labeler's labels verified with the same key and the same code — which rules out
      both a bad key and bad canonicalization. The test suite could not catch it because its own
      `producerSigningBytes` helper reproduced the same assumption, so producer and verifier agreed on
      the same mistake; tests now sign each convention explicitly. Note also that some label servers
      add a non-lexicon `id` to responses, so signing over "everything except `sig`" is _not_ the fix —
      the field allowlist is deliberate. Separately, seven of twenty polled endpoints refuse
      connections; dropping those is correct, and it is no longer silent (below).
- [x] **Surface a labeler that can't be verified or reached** — `label_sync_state` now records
      `stored_count` / `rejected_count` / `last_error` per labeler (migration `0028`), and the Labels
      tab says which of the three it is. A reader could otherwise subscribe, see a full list of
      toggles, and receive nothing forever with only a server-side `console.warn`. Seven of twenty
      polled labelers refuse connections; they now say so instead of looking empty.
- [x] **Page a labeler's declared labels** — ATlas (a place labeler) declares **4,995** label values,
      717 kB of JSON. The detail page read that row whole (~1s) and then rendered 4,995 segmented
      controls. Definitions are now sliced in SQL (`jsonb_array_elements … with ordinality`) so the
      blob never crosses the wire, 50 at a time, loading more on scroll via the same
      `useInfiniteScrollSentinel` the Documents and Accounts tabs use. Paged queries measure
      70–90ms. **Not** react-aria's `Virtualizer`: it wants a collection component (ListBox/GridList)
      whose row semantics conflict with the interactive `SegmentedControl` each row owns.
      Two consequences handled: the header stat shows the declared total rather than the loaded page,
      and `getLabeler` additionally returns definitions for the values a labeler has actually
      _emitted_ (`readLabelDefinitionsFor`) so a label pill anywhere in the app can still resolve its
      display name when that value sits past the first page.
- [x] **Label pills are neutral, and carry the labeler's avatar** — they were `warning`-yellow, which
      implied a severity the labeler never claimed; most labels state something unalarming ("Bot", a
      place, a GitHub repo). Severity is the reader's own per-label choice (off / warn / hide), not a
      property of the label. The avatar names who is speaking instead.
- [x] **Don't crash the sync on a real labeler's history** — inserts chunk at 1000 rows (Postgres
      caps a bind at 65535 parameters and this binds four per row; Blacksky's ~22.5k labels overflowed
      the int16 count, Skywatch's ~55k exhausted drizzle's stack), and negations delete 500 per
      statement instead of one round trip each.
- [x] **Shrink the page size when a label server fails mid-walk** — `queryLabels` was hard-coded to
      `limit=250`, and the Account Activity Labeler answers HTTP 500 for that limit at one cursor
      _every_ time while serving `limit=100` from the same cursor. Because the cursor is persisted,
      every later run stalled on the identical page: that labeler was pinned at 2000 of its labels
      forever. Page size now steps 250 → 100 → 25 on failure and the run reports
      "sync is incomplete" instead of looking healthy (the old comment claimed a mid-walk break was
      "a successful partial sync that the cursor resumes", which only holds for a _transient_
      failure). Got that labeler from 2000 to 2175.
      A version that grew the page size back after a few clean pages was **measurably worse** — 0 new
      labels per run vs 175 — because the same server also answers some offsets with a bogus empty
      page (HTTP 200, no labels, no cursor) at limits ≥ 5, which is indistinguishable from a real end
      of stream; growing back walked into one and ended the run early. Kept monotonic, documented why.
- [ ] **Account Activity Labeler (`did:plc:oubsyca6hhgqhmbbk27lvs7c`) cannot be fully synced.** Its
      `queryLabels` is broken three ways: deterministic 500s at large limits, bogus empty pages at
      limits ≥ 5 for some offsets, and `uriPatterns` filtering that returns 0 labels even for accounts
      it demonstrably labeled (verified against a known-labeled subject). Only `limit=1` advances past
      cursor 7286515, and 1 request per label is not a viable steady state — so we hold 2175 of its
      labels and stop, with the incomplete state surfaced on its page. Nothing to fix on our side
      short of a crawler that would hammer them; revisit if they fix pagination.
- [x] **Fix unsubscribe, which silently did nothing** — it deleted the **V2** record from the PDS but
      built the read-model delete URI with the **legacy** NSID. Since every subscription written today
      is V2 (including every labeler ported from Bluesky), the mirror row survived — and the DB is the
      read path, so the labeler stayed subscribed and its labels kept applying. It now deletes both
      NSIDs on both sides; a reader can also hold a legacy record with no V2 twin, and
      `subscribedLabelerDids` reads both, so leaving either behind resurrects the subscription.
      Note this is _not_ a Bluesky limitation: unsubscribing here is local by design (we never write
      Bluesky preferences) and the one-shot import means it is never resurrected on the next login, so
      there is nothing to redirect a reader to Bluesky for.
- [x] **Directory cards are links only** — subscribe and mute are gone from `/labelers`. The whole card
      opens the labeler's page, which is the only place that shows what a labeler declares and what it
      has labeled; deciding to trust a moderation service from a two-line card was the wrong shape.
      State is still shown passively (a Subscribed/Muted mark, and muted cards dimmed), and each card
      no longer carries three mutations plus its own cache invalidation.
- [x] **Directory no longer front-loads the caller's own labelers** — it ranks by subscriber count then
      alphabetically, the same for everyone. Subscribed-first made the page a mirror of the reader's
      existing setup rather than somewhere to find something new. (This also removes the conditional
      ORDER BY term that caused the `non-integer constant in ORDER BY` failure.)
- [x] **Remove our own labelers entirely** — `services/claudeslop`, `services/botlabeler`,
      `scripts/register-labelers.ts`, the `known-labelers` seed, the
      `app.standard-reader.labeler.service` lexicon, `upsertLabelerService` + its consumer/delete
      cases, the `TAP_LABELER_API_URL` channel, and `labeler_services.source` (migration `0029`).
      Any labeler can label any content, so a first-party one bought nothing the network doesn't
      provide, and the custom descriptor record was a deviation that existed _only_ because a
      `did:web` has no repo to publish the standard declaration from. `syncAllLabels` is now purely
      subscription-driven — the exception that polled our own labelers whether or not anyone
      subscribed is gone. `labeler.defs` is kept: it holds `labelerView`/`labelerPolicies` for the
      `getLabeler`/`getLabelers` public API, which still describes the directory.
      Data: dropped the two `did:web` rows and their 1,645 labels; Skywatch re-resolved through the
      standard path (it is in the relay's index, so registering it by record was never necessary).
      460 labelers remain, all handle-resolved. Document labels are now 0 — nothing on the network
      labels `site.standard.document` URIs.
- [x] **Bot mark from the profile's own self-label** — `profiles.is_bot` (migration `0029`), set in the
      profile ingest from `declaresBot()` (`src/lib/self-labels.ts`, a `bot` entry in the record's
      `com.atproto.label.defs#selfLabels`). Rendered next to the name on `/u/$did` and, via
      `ArticleCard.authorIsBot`, on every feed row for that account — a publication owned by a bot
      counts as a bot, and `documents.did` is the publication owner for publication-bound documents,
      so one field covers both. Replaces the entire bot labeler: the signal was the account's own
      statement in a record we already index, so no labeler, no signature check, no round trip.
      Also read from the AppView (`viewDeclaresBot`, matching `labels` entries whose `src` is the
      account's own DID) so accounts whose profile record hasn't come past on the firehose still get
      it, plus `pnpm backfill:bot-flags` to reconcile every already-indexed profile in both
      directions (an account can retract the self-label). Backfill found 61 bots across 14,173
      profiles, covering 2,981 documents.
      Shown on all three surfaces a bot's work appears: the profile (`/u/$did`), feed rows
      (`ArticleCard.authorIsBot`), and the article-page byline
      (`ArticleDetail.publicationOwnerIsBot` / `ArticleContributor.isBot`, following the same
      lead-contributor-else-publication-owner fallback as the rest of that byline — a publication
      owned by a bot marks its articles even with no contributor listed, which is the common case).
- [x] **Labeler docs point at the protocol** — the "declare your label values" step now describes the
      standard `app.bsky.labeler.service` + `#atproto_labeler` declaration and links
      atproto.com/specs/label and /specs/moderation, and the reference-implementation section (which
      pointed at `services/claudeslop`) is now "Further reading". Nothing Standard Reader specific is
      required to be a labeler here.
- [x] **Surface labelers aimed at standard.site** — the directory leads with them and each card says
      "Labels articles here". Almost every labeler on the network targets Bluesky posts and accounts;
      one aimed here is worth finding, and would otherwise sit behind hundreds of them.
      **Not derivable from `document_labels`**: that only holds labels for labelers somebody already
      subscribes to, and a directory exists to surface the ones you haven't. So each labeler is asked
      directly — `probeStandardSiteLabelers` samples one page of its labels on the discovery timer,
      60 per run with a 7-day TTL, and stores the verdict on `labeler_services.labels_standard_site`
      (migration `0027`).
      **The subject is usually an account, not a document.** pub-search labels _publisher accounts_
      (`bulk-mirror` on the DIDs behind drivepatents.com, crownnote.com, …) and never a document URI,
      so a document-only test missed it entirely — which is what the first attempt did.
      **It has to be a share, not an any-match.** With 250 subjects sampled, nearly every
      general-purpose labeler eventually tags somebody who also publishes here: any-match flagged 21,
      including Pride Labeller, Warhammer Labeler and NFLair. The measured distribution separates
      cleanly — pub-search 94% ours, GitHub Contributor Labeler 32% (labels GitHub users, some of whom
      publish here; correctly excluded), everything else 0–6% — so the bar is a 50% share over at
      least 10 sampled subjects. The 10-subject floor matters too: at 5, two incidental matches
      cleared 50% and flagged two five-label labelers. Final result: 2 of 460, pub-search among them.
- [x] **Account labels on the article page** — the reading view showed none, so a label on the byline
      account was visible on the profile and in feeds but vanished on the article itself. Rendered
      under the byline via the viewer-scoped `AccountLabelsForDid`, same placement rule as the profile
      and publication headers.
- [x] **Hide unreachable labelers from the directory** — **272 of 460 declared labelers are dead**:
      domains that no longer resolve, hosts refusing connections, 502/530s, certificates that stopped
      matching their own name. Spot-checked six at random and all six were genuinely broken, so this
      is the real shape of the network, not a probe artifact. They can never label anything, so
      listing them is worse than useless.
      The probe already contacted every labeler and _discarded_ the outcome — it now records
      `labeler_services.reachable` (migration `0028`). The directory filters on it, **except for
      labelers the caller subscribes to**, which stay visible with a "Not responding" warning: quietly
      dropping something out of someone's own list is the more confusing failure, and it is the only
      place they can unsubscribe from it. Guest sees 188; a reader with six dead subscriptions sees 194.
      Recovery is built in: verdicts carry a TTL, so a labeler that comes back is re-enabled
      automatically. The TTLs are **split** — a healthy labeler's classification barely changes so it
      is left a week, while an unreachable one is _hidden_, making staleness costlier, so it is
      re-checked every other day (~136 requests/day). Verified end to end by marking pub-search dead
      and watching one probe restore it.
      Also fixed: the stale query had **no `ORDER BY`**, so with 460 labelers and a batch of 60 the
      planner could return the same rows every run and starve the rest indefinitely. Now oldest-first.
      No cron needed — the ingest worker's discovery timer already owns this; a second scheduler would
      duplicate it and need its own service and auth.
- [x] **Mirror every _active_ labeler, hourly** — the sync covered only labelers somebody subscribed
      to (17 of 460). It now covers every labeler whose server answers (`reachable = true`), plus
      subscribed ones regardless in case that verdict is stale.
      **The interval was the cost, not the count.** At the old 2-minute cadence that is 720 runs/day,
      so ~190 labelers would have meant **135k requests/day** to other operators. Hourly is ~4.5k for
      the same coverage, and labels are not time-critical the way a feed is.
      **62% of what we stored was never read.** Every read path resolves exactly two subject kinds —
      a `site.standard.document` URI and an account DID — but the sync mirrored everything a labeler
      emitted, and most of them spend themselves on Bluesky posts. 207k of 331k rows were dead
      weight. `isRenderableLabelSubject` filters at sync time; purging the existing rows took
      `document_labels` from 156 MB to 35 MB. Mirroring the whole active directory then landed at
      **221k rows / 70 MB** — against the 1–3 GB it would have been unfiltered.
      The per-labeler loop was sequential, which at a 4s timeout each is >12 minutes of mostly
      waiting; it runs 8 at a time via `mapWithConcurrency`, with errors swallowed per labeler so one
      bad endpoint can't abort the run. A catch-up run measured 194 labelers in 379s; steady-state
      runs are incremental and far shorter, so hourly leaves the worker idle ~90% of the time.
- [ ] **subscribeLabels ingestion** — consume the labeler firehose into the read-model instead of
      live `queryLabels` per page, for lower latency.
- [ ] **Deploy claudeslop** — Railway service + persistent SQLite volume; publish its did:web.

### Blocks & block lists

A reader's Bluesky blocks apply here, in both directions, with no setup. See
[`APP_VISION.md` §"Blocks & block lists"](./APP_VISION.md#blocks--block-lists).

- [x] **Honour `app.bsky.graph.block` rather than inventing our own lexicon** — a block is already a
      portable repo record every AT Protocol app reads, so blocking here writes that record and
      blocking elsewhere is honoured here. An `app.standard-reader.block` would have been a block
      that only worked in one app.
- [x] **Read-model mirror** (migration `0031`) — `blocks`, `block_lists`, `block_list_items`,
      `block_list_sync_state`, `block_sync_state`. One `blocks` row per record covers both
      directions (`blocker_did` / `subject_did`), so the four block sources collapse to a four-branch
      union.
- [x] **Per-reader sync, not the firehose tap** — a block against one of our readers can be written
      by any repo on the network, and the tap only tracks repos we index. `syncReaderBlocks` pulls
      the reader's own records from their PDS (unauthenticated `listRecords`), incoming blocks from
      Constellation backlinks (`app.bsky.graph.block:.subject`), and mod-list membership from the
      public AppView. Scheduled from the OAuth callback and the signed-in shell read, TTL-guarded
      (15 min), forced inline after a block/unblock write.
- [x] **Outgoing replaces; incoming replaces only on a complete sweep** — the reader's own records
      are authoritative so a sweep can soft-delete what's gone. Incoming rows come from a
      best-effort index, so their delete is gated on `BacklinkSweep.complete`: a truncated or failed
      sweep adds but never removes, and must never read as "nobody blocks you any more".
- [x] **Blocked-by-list** — Bluesky's `blockedByList`: lists the reader is _on_ (Constellation on
      `app.bsky.graph.listitem:.subject`) crossed with who blocks those lists. Bounded to
      `MAX_INCOMING_LISTS`, since being on a list is common and each one costs a record fetch plus a
      Constellation query.
- [x] **Enforcement** — SQL `NOT EXISTS` (`notBlockedByViewer`) on everything paginated (home,
      latest, trending, tag, search, discover directory, publication archives, list feeds, XRPC
      feeds); JS post-filter on rails, profile tabs, friend surfaces and third-party discussion
      (Bluesky / Margin / Semble / pckt / Leaflet). Always bounded by the DIDs a page renders, never
      by the reader's block set — a 40k-member blocklist has to stay an index probe.
- [x] **Author _and_ publication owner** — `ArticleCard.publicationOwnerDid` carries the owner, and
      both the SQL predicate and the JS filter check it. A guest post in a blocked owner's
      publication puts that owner in the byline; before this the field existed and was unit-tested
      but no production card actually carried it, so the whole owner branch was dead.
- [x] **`blockFilterDid` gates the SQL predicate** — three correlated `NOT EXISTS` per candidate row
      inside the follow feed's per-source laterals is the exact shape of the 1651ms corpus-walk
      regression. The predicate is now added only for readers who actually block somebody, answered
      from an in-process cache (60s TTL, invalidated on every write). `queries.explain.test.ts`
      covers the filtered plan.
- [x] **Detail routes don't serialize a block hop** — `getArticle`, `getPublicationProfile`,
      `getAuthorProfile` and the per-tab loaders warm the guard concurrently with the read they were
      making anyway, instead of awaiting a block probe ahead of it.
- [x] **Digest, push and per-reader RSS** — all filtered. These arrive uninvited (inbox, lock
      screen, RSS client), so an opt-in made before the block does not survive it.
- [x] **Friend surfaces filter before ranking** — `resolveFriendPublications` applies blocks up
      front so the headline counts, the Discover avatar stack (`previewAuthors`) and `nextOffset`
      all describe the same set as the rendered rows.
- [x] **Blocked pages explain themselves** — profile, publication and article render the block and
      which direction it runs, with Unblock only when it's the reader's own. The article body is
      withheld outright and the reason is a separate opt-in read, so nothing about a blocked
      document crosses the wire.
- [x] **No frame of the blocked page first** — block state rides on the query that fetches the
      content it withholds (`getPublicationHeader`, `getAuthorSummary`), not a second client query
      that resolves after paint. Mention hovercards read the same queries, so an inline chip can't
      summarise an account the profile page withholds.
- [x] **Blocking is confirmed and failure is reported** — the overflow-menu item opens an
      `AlertDialog` before writing a public record, and every block mutation has an `onError` toast.
- [x] **Hidden replies are explained** — the Discussion badge stays the cached unfiltered count, so
      the section says how many replies the reader's blocks removed rather than showing "No
      discussion yet" under a non-zero badge.
- [x] **Writing needs consent, reading doesn't** — `listRecords` is public, so existing blocks are
      enforced whatever scope was granted. `upgradeToBlocking` requests the write scope on the first
      Block press, persisted via `user.blockingEnabled` (migration `0032`).
- [x] **Settings → Blocked accounts** (`/settings/blocks`) — the reader's own blocks, paged, plus
      their subscribed block lists with each list's mirrored size, a Partial badge past the cap and
      a sentence saying what Partial means. Refresh starts a background sweep and says so rather
      than holding the request open for hundreds of round trips.
- [x] **Let readers turn block enforcement off** (migration `0047`) — Settings → Moderation → "Hide
      blocked accounts" writes `user.respect_blocks = false`; `readerHasBlocks` folds it into its
      existing cached query, so every feed predicate, post-filter, blocked-page notice and the
      digest drop out at once. Push fan-out checks the column itself. Covers all four directions;
      the records themselves are untouched and `/settings/blocks` says they aren't enforced.
- [x] **Block allowlist** (migration `0051`, table `block_allowlist`) — per-account exemptions from
      block enforcement, all four directions, while the block stays on Bluesky. "Show here anyway"
      on blocked-page notices; Settings → Blocked accounts → "Shown despite blocks" adds by handle
      or DID and lists each entry with the block it overrides; "Hide again" replaces Block in a
      shown-despite-block profile's menu. Folded into `blockEdgeSql` + `notBlockedByViewer`; push
      fan-out subtracts exempt (recipient, subject) pairs. App-local, not a lexicon (see
      APP_VISION). Gated real-Postgres test: `src/server/blocks/allowlist.db.test.ts`, run with
      `BLOCKS_DB_TEST_URL` set to a scratch database.
- [ ] **Re-run `pnpm perf:explain` against prod data after the allowlist ships** — the
      `notBlockedByViewer` predicate gained an `or exists(block_allowlist)` tail; it should only be
      probed for blocked rows, but the per-source laterals are the shape that regressed before.
- [ ] **Mutes** — `app.bsky.graph.muteActor` / mute lists are a separate, softer signal (hide from
      feeds but keep the profile reachable) and are not mirrored yet.
- [ ] **Full mirror for large blocklists** — lists past `MAX_LIST_PAGES` are stored truncated and
      flagged. Fine for the common case; a list with six-figure membership is under-enforced until
      the mirror is paged in the background rather than inline in a reader's sweep.
- [ ] **Translate the blocks UI** — the strings are extracted into all ten catalogs
      (`pnpm i18n:extract`) but ship untranslated; they render in English outside `en` until a
      translation pass runs.
- [ ] **Rate-limit the sweep beyond the in-process guard** — `syncReaderBlocks` dedupes per reader
      within one process, which is enough for the single web service today. A second instance can
      still sweep the same reader concurrently; an advisory lock would make the guard cluster-wide.

### Muting

The lighter-weight moderation control: hide a publication or user from feeds + discovery without
unfollowing, blocking, or telling anyone. See [`APP_VISION.md` §"Muting"](./APP_VISION.md#muting).

- [x] **`app.standard-reader.graph.mute` lexicon** — one record for both subject kinds (user DID or
      `site.standard.publication` at-uri in a format-less `subject`), deterministic `subjectRkey`,
      added to the `authBasicFeatures` permission set. ⚠️ Publish the new lexicon **and** the
      updated permission set (`pnpm atproto:publish-lexicons`) before deploying.
- [x] **Read-model mirror** (migration `0039`) — `mutes` table with discriminated
      `subject_did`/`subject_uri` columns + muter/edge indexes; firehose ingest (`upsertMute` +
      delete case), repo-sync repair registration, tap collection filters (a no-op once the
      Jetstream `app.standard-reader.*` wildcard lands). ⚠️ Pre-Jetstream deploys must also update
      the live `TAP_COLLECTION_FILTERS` env override on Railway.
- [x] **Write path** — `putMuteRecord`/`deleteMuteRecords` + `mutesApi`
      (`api-mutes.functions.ts`): eager DB mirror on write, `needs-mute-scope` → `upgradeToMuting`
      re-auth for pre-republish sessions (PDS 401/403 on the write is the fallback detector).
- [x] **Enforcement** — SQL `notMutedByViewer` (author + publication-owner + publication-URI
      branches) behind the `muteFilterDid` has-any gate on home, latest, trending, tag, search,
      topics, discover directory + XRPC feeds; JS `filterMutedCards` on rails; muted DIDs/URIs
      dropped from follow-feed source sets (kills recommend-sourced entries + keeps counts honest).
      Deliberately **not** applied to direct navigation (publication/author/article pages) or
      subscriptions. Gated EXPLAIN coverage in `queries.explain.test.ts`. List feeds now apply
      mutes too (see Muted words below).
- [x] **UI** — Mute/Unmute in author + publication overflow menus (sibling-dialog pattern; mute
      confirms, unmute is immediate), Settings → Muted management page (`/settings/muted`), Muted
      row in settings index.
- [x] **Muted pill on profile headers** — labeler-label-style "Muted" badge (`MutedPill`) on the
      author and publication heroes next to `AccountLabels`, with a hover card explaining scope +
      Unmute action; the only visible trace of a mute on pages muting leaves readable.
- [ ] **Scrub "Recommended by X" bylines** — a card that survives via a non-muted source can still
      credit a muted recommender in its byline; the entries themselves are filtered, the
      attribution string is not.
- [ ] **Translate the mutes UI** — strings need `pnpm i18n:extract` + a translation pass; they
      render in English outside `en` until then.
- [ ] **Digest / push / RSS parity** — blocks filter the weekly digest, push notifications and
      per-reader RSS; mutes should too (same "arrives uninvited" argument).

#### Muted words (keyword filters)

From the userinput.app request "keyword or semantic filters". See
[`APP_VISION.md` §"Muted words"](./APP_VISION.md#muted-words).

- [x] **Matching rules** — `lib/muted-words.ts`: NFKC + lowercase normalization, whole-word,
      phrases across whitespace, trailing `*` prefix match, substring fallback for unspaced
      scripts; one token source compiled to both a Postgres ARE and a JS `RegExp` (parity checked
      against Postgres on prod).
- [x] **Private storage** — `muted_words` table (migration `0052`), app-private (not a repo
      record), 50-word cap. ⚠️ Migration must run before the code serves: the cached mute-state
      lookup reads `muted_words` for **every signed-in reader**, so without the table every
      signed-in feed 500s while guests look healthy (Railway's `preDeployCommand` runs it on
      merge — don't deploy this branch to an environment that skips migrations).
- [x] **Enforcement** — word branch in `notMutedByViewer` (documents: title + description;
      publications: name + description) via a once-per-query InitPlan; `muteFilterDid` /
      `filterMutedCards` gate on words too; `mutedSubjectsAmong` stays gated on subject mutes only
      so word-only readers pay no subject round trip. List feeds now pass `muterDid`.
- [x] **Settings UI** — Muted words section on `/settings/muted` (add, chip-remove), counts in the
      settings-row badge; no scope upgrade needed.
- [x] **EXPLAIN guard** — `follow-feed muted-word filter` case in `queries.explain.test.ts` (temp
      `muted_words` in a rolled-back transaction, 20 words; asserts no documents seq scan, the
      per-source index scans, and a non-looping pattern lookup).
- [ ] **Translate the muted-words strings** — extracted, untranslated outside `en`.
- [ ] **Cheaper matcher if lists grow** — cost is ~0.5µs/row/word; if readers want hundreds of
      words, precompute a normalized `title_description_words text[]` (GIN) at ingest and match by
      array overlap instead of regex.
- [ ] **XRPC / MCP management** — `getMutedWords` / `muteWord` / `unmuteWord` for third-party
      clients (feeds already honour words for authenticated XRPC callers).
- [ ] **Digest / push / RSS parity** — same gap as subject mutes.
- [ ] **Semantic filtering, phase 1: topic mutes** — mute an auto-derived topic; hide documents
      whose normalized tags are in its `topic_tags` cluster (GIN-served overlap).
- [ ] **Semantic filtering, phase 2: title + description embeddings** — side table, MiniLM at
      ingest, ~30-day backfill only.
- [ ] **Semantic filtering, phase 3: muted-phrase vectors** — per-reader thresholded cosine filter
      with a "N hidden — show" affordance.

---

## 15. Format conversion (`@standard-reader/converter` + CLI)

Re-emit a document's content into another format by running the renderer's normalized
`DocumentTree` backwards. See [`APP_VISION.md` §8](./APP_VISION.md#format-conversion-standard-readerconverter--the-standard-reader-cli).

- [x] **Render-tree fidelity** — `renderer-core` carries the record-level facts a re-emit needs but
      a renderer does not: `ImageSource` (blob ref, external src, raw aspect-ratio dims) on image
      and collection nodes, plus the strongRef CIDs on Bluesky embeds and Leaflet polls. All
      optional, so no renderer changes.
- [x] **`@standard-reader/converter`** — `convertDocumentContent()` over the four targets
      (`pub.leaflet.content`, `app.offprint.content`, `blog.pckt.content`, `at.markpub.markdown`).
      Sources are anything `renderer-core` parses, so markdown / ProseMirror / BlockNote /
      Gutenberg documents convert in for free.
- [x] **Capability matrix** — `BLOCK_SUPPORT` grades every block type per target as
      native / degraded / unsupported, with the note and fallback shown to the user.
      `support.test.ts` runs all 4 × 29 combinations and asserts the emitters agree with it.
- [x] **Facet dialect remapping** — inline formatting converts by rewriting feature `$type`s, so
      byte offsets and plaintext are untouched; features a target's dialect lacks are dropped and
      reported once per kind per block. Markpub instead renders inline formatting to markdown.
- [x] **`@standard-reader/cli`** — the `standard-reader` binary: `formats`, `list [--to]`,
      `convert --to`. App-password auth, blob-backed body resolution, `--dry-run` / `--out` /
      `--json` / `--from` / `--rkey` / `--limit`.
- [x] **OAuth sign-in** — `standard-reader login` runs the browser flow as a loopback public client
      (`@atcute/oauth-node-client`), storing a DPoP-bound session in
      `$XDG_CONFIG_HOME/standard-reader/credentials.json` at `0600`. Scoped to
      `repo?collection=site.standard.document&action=update` and nothing else. The redirect URI is
      persisted with the session because the loopback `client_id` embeds it, and a refresh must
      present the identical string. App passwords remain for CI and take precedence when passed.
- [ ] **Verify the full OAuth round trip against a live consent screen** — discovery, PAR and the
      DPoP proof are exercised against a real PDS in `oauth.test.ts` and by hand, but the redirect,
      code exchange and a later refresh need a human at a browser. Worth doing before publishing.
- [x] **Safe writes** — per-record prompt for anything lossy (with `a` / `s` / `q` / `d`),
      skip-by-default without a TTY, `--force` to override, originals backed up before overwrite,
      `swapRecord` pinned to the converted-from CID, documents already in the target format
      untouched.
- [ ] **Verify the Offprint fragment names** — `…#listItem`, `…#taskItem`, `…#gridImage` and the
      Offprint facet feature set are inferred from published records (its lexicons are not vendored
      here). Confirm against the real lexicons and correct the constants in
      `packages/converter/src/targets/offprint.ts` / `src/facets.ts`.
- [x] **Round-trip invariants** — `roundtrip.test.ts` converts a richly-structured document to each
      target and feeds the result straight back through `buildRenderTree`, asserting the blocks,
      inline marks, links and blob CIDs survive. This is what catches an emitter writing a record
      no parser can read — the failure that would otherwise write cleanly and render blank.
- [x] **Read without signing in** — `list` and `convert --dry-run` touch only public endpoints, so
      they take `--repo <handle-or-did>` and need no credentials; a read-only session refuses the
      write path outright. Requiring an app password to answer "what would this cost?" was asking
      for a credential to do arithmetic.
- [x] **Nested lists in the markdown parser** — `renderer-core`'s `markdown.ts` dropped nested list
      branches outright (`listItemText`), losing whole passages between parse and render. The
      structured vocabulary now has `StructuredListItem` with `children`, the markdown parser
      builds them, and `build.ts` maps them recursively into the render tree's existing nested
      `ListItem`.
- [ ] **Re-upload images for Markpub → block-format conversions** — going back from markdown,
      an `https://` image cannot become a Leaflet/Offprint blob without uploading it. Currently
      reported as unsupported; could offer `--upload-images` to fetch and `uploadBlob` them.
- [x] **Stop using react-markdown for document markdown** — every markdown-bodied format
      (`site.standard.content.markdown`, the thirteen markdown-in-record lexicons, and Markpub)
      now renders through `@standard-reader/renderer-react`, so one parser backs every format the
      reader shows. Getting there meant teaching `renderer-core`'s markdown parser everything the
      app already displayed: nested lists, raw HTML (a new `html` block node that renders as
      nothing by default, so sanitization stays the host's job), display math
      (`micromark-extension-math`), inline images, callouts (`kind` / `title` / `fold`, with the
      GFM + Obsidian aliases normalized in `callouts.ts`), and GFM footnotes (via
      `structuredFormatDocument`, numbered by first reference).
      react-markdown remains for HTML-in-record documents, which need an HTML pipeline rather
      than a markdown one, and for small in-app strings such as a collection colophon.
- [ ] **Inline math and inline HTML in the render tree** — `$…$` keeps its source and `<mark>x</mark>`
      keeps its text, since `InlineNode` has no math or raw-HTML variant. Neither loses content;
      neither renders as rich as react-markdown did. Adding inline nodes would touch all six
      renderers, so it waits for a document that needs it.
- [x] **One structured block vocabulary** — the app carried its own copy of `StructuredRenderableBlock`
      and of every parser that produces it (blocknote, fables, oxa, prosemirror, item-blocks,
      offprint, the image/text-run helpers). The copies drifted: core grew nested list items, image
      captions, raw-HTML blocks, callout metadata and `postCid`, none of which reached the app — so
      a format core parsed could not be handed to an app consumer at all (which is what blocked
      routing mochott through the app's structured path). The app's types and parsers are now
      re-exports of `@standard-reader/renderer-core`; `structuredFormatBlocks` delegates to core's
      dispatch, and the app's consumers (block view, plaintext walker, quote-highlight offsets,
      pckt→structured mapping) handle the fuller vocabulary. `ImageFigureView` gained a real
      `caption` (it only ever showed alt text), so a format that captions images separately —
      mochott does — finally displays it.
- [x] **Nested lists in the ProseMirror and BlockNote parsers** — the earlier nested-list work
      taught `markdown.ts` and gave `StructuredListItem` its `children`, but the other two block
      parsers kept flattening, each for its own reason: ProseMirror nests a sub-list _inside_ the
      parent `listItem` and only the item's paragraphs were read, while BlockNote hangs its subtree
      off the block's `children` array — which the parser never looked at, so _every_ indented
      block was dropped, not just lists. Both now recurse
      ([`structured-lists.test.ts`](../../packages/renderer-core/src/__tests__/structured-lists.test.ts)).
      A subtree under a BlockNote _checklist_ item follows the list rather than nesting in it,
      because the vocabulary's `taskList` items have no `children` (markdown has the same gap).
- [ ] **Nesting for task-list items** — `taskList` items are `{checked, text}` in both the structured
      vocabulary and the render tree's `TaskItem`, so a checklist item with an indented sub-list
      cannot hold it. Adding `children` there means touching `build.ts` and all six renderers, so it
      waits for a document that needs it.
- [ ] **Route the structured formats through `renderer-react` too** — `StructuredFormatContentRenderer`
      and `StructuredBlockView` are now the only in-app renderer that walks blocks itself; markdown,
      Markpub and mochott all go through `StandardDocumentRenderer`. Collapsing the last one would
      delete the app's second render path (and give the structured formats footnotes), but it means
      re-checking the visual output of every third-party format, so it is its own change.
- [ ] **Decide Gutenberg's route** — `renderer-core` has a native SkyPress Gutenberg block parser;
      the app still serializes those documents to HTML and renders them through the HTML pipeline.
      The structured path would give real blocks (and a sanitizer-free render), but it changes what
      those documents look like, so the app deliberately excludes the format from its structured set
      for now.
- [ ] **Drop the app's duplicate callout table** — `src/lib/markdown/callouts.ts` still owns a copy
      of the type→kind mapping that `renderer-core` now exports. The HTML-in-record path is the
      last caller; once that moves, delete it in favour of `calloutKindForType`.
- [ ] **Convert a single record from the app** — the reading client stays read-first, but an
      author viewing their own document could be offered the same conversion inline. Depends on
      write scopes for `site.standard.document`.

## 16. E-readers — OPDS catalog, EPUB/CBZ downloads, KOReader sync

Standard Reader as a library an e-reading app can browse. See
[`APP_VISION.md` §5](./APP_VISION.md#opds-catalog-downloads--koreader-sync).

- [x] **Deterministic ZIP writer** (`src/server/books/zip.ts`) — hand-rolled, like the RSS
      serializer, because EPUB needs `mimetype` first and STORED, and because byte-stable output
      is what makes `ETag`s work across replicas and kosync hashes precomputable. Fixed DOS-epoch
      timestamps; nothing reads the clock.
- [x] **EPUB 3.2 packager** (`epub.ts`) — nav document _and_ NCX, `cover-image` property _and_
      the legacy `<meta name="cover">`, endnote `epub:type` semantics, one small stylesheet that
      leaves typography to the device.
- [x] **Bodies through `renderer-react`** (`render.tsx`) — server-rendered with
      `renderToStaticMarkup`, so every block vocabulary the app displays a book can carry. Raw
      HTML blocks are sanitized against the article schema and re-serialized as XHTML;
      HTML-family formats the block renderer does not know (WordPress/Gutenberg, micro.blog) fall
      back to `documentContentHtml`.
- [x] **Image embedding** (`assets.ts`) — two-pass render (discover → fetch → rewrite) with
      per-image, whole-book and concurrency caps; a failed fetch keeps its remote URL.
- [x] **CBZ for comics** (`cbz.ts`) — page images in filename order plus a `ComicInfo.xml`
      sidecar, from the same page list the comic reader flips through.
- [x] **Download routes** — `/book/a/:did/:rkey.epub` and `.cbz`, plus publication, collection,
      list, tag, saved and unread anthologies. Strong `ETag` + `304`.
- [x] **OPDS 1.2 + 2.0** (`src/lib/opds/`) — one neutral feed model, two serializers, content
      negotiation on `Accept` with a sticky `?format=json`.
- [x] **Catalog routes** — public (`/opds`, latest, trending, publications with sort facets,
      topics, tags, collections, OpenSearch search) and personal (`/opds/u/:did` + unread, saved,
      subscriptions, publications, and each list), paged, block-filtered.
- [x] **Only what can be downloaded** — `renderableOnly` on `selectArticleCards` /
      `selectPublicationArticleCards`, so a catalog never shows an entry whose download button
      would 404.
- [x] **kosync** (`/kosync/*`) — `users/auth`, `syncs/progress` GET/PUT, healthcheck, and a
      `users/create` that refuses with a message pointing at Settings. Credentials are derived
      (`HMAC(KOSYNC_SECRET, did)`), so there is no credential table to keep.
- [x] **Device hash → AT-URI** — `koreaderPartialMd5` reproduces KOReader's twelve-sample walk
      (including the LuaJIT shift overflow that puts the first sample at offset 0); every
      single-article download records both digests in `kosync_documents`.
- [x] **Position mirrors into the app** — a device's percentage lands in `reading_progress`, so
      an article read half-way on a Kobo shows half-read here.
- [x] **In-app surfacing** — `Download EPUB` / `Download CBZ` in an article's share menu,
      `Send to e-reader…` on a publication, and a Settings → E-readers section with the catalog
      URL, sync server, username and key.
- [x] **Reader docs** — [`/guide/e-readers`](/guide/e-readers).
- [ ] **Rotate a single reader's sync key** — the key is derived, so today the only revocation is
      rotating `KOSYNC_SECRET` for everyone. A per-reader salt column would make it individual;
      worth doing the first time someone loses a device.
- [ ] **Anthology progress** — a shelf of forty pieces is one file to a device, so its position
      syncs between devices but cannot mirror onto any single article. Splitting a kosync position
      back onto a chapter would need the spine offsets, which we do not keep.
- [ ] **`hasRenderableBody` for `blog.micro.content`** — those records carry `html` the catalog
      could package, but the app rates them non-renderable and links out instead. Changing that is
      an app-wide call, not an e-reader one.
- [ ] **Cache generated books** — every download re-renders and re-fetches images. The `ETag` saves
      the transfer, not the work. An object-store cache keyed by the deterministic bytes would, and
      the determinism is already there for it.
- [ ] **Kindle** — Amazon dropped personal-document EPUB conversion into Send-to-Kindle, which
      takes EPUB directly now; a "send to Kindle" button would need an email path and their
      allow-list, so it is its own piece of work.
