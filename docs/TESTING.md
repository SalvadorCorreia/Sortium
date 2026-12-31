# Sortium Testing Guide

Sortium maintains a zero-dependency automated test suite covering both the Lua backend and the TypeScript frontend. Syntax and type checks (`pnpm run build`, `luac -p`) alone do not catch runtime state-machine or React Fiber regressions — run `pnpm test` before committing any behavioral change.

## Running Tests

```bash
pnpm test                # Run both offline backend and frontend test suites
pnpm run test:backend    # Lua syntax check (luac -p) + tests/backend.lua
pnpm run test:frontend   # Node built-in test runner on tests/frontend.test.mjs
pnpm run test:hltb-live  # Live network smoke check against Augmented Steam & HowLongToBeat
pnpm run verify:live     # Strict CDP live-Steam smoke check (pass --reload to test latest build)
```

## Suite Layout

- [`tests/backend.lua`](../tests/backend.lua) — Runs directly with `lua` using isolated temp directories and mocked `http`/`millennium` modules. Covers:
  - Lifecycle hooks (`on_load`/`on_frontend_loaded`) and stream registry metadata serialization (`native`, `derived`, `defaultEnabled`, `supportsNonSteam`, `detailsLabel`, `quota`, `sourceStream`).
  - Settings defaults (including opt-in streams disabled by default), user-setting preservation, and atomic disk persistence.
  - Persistent token-bucket quota pacing (`quota.lua`), restart persistence, background burst preservation, `ClearCache` isolation, and external `429` synchronization.
  - External stream parsing (`hltb.lua`, `sh.lua`), Hybrid HLTB title matching/routing (`hltb/match.lua`, `hltb/direct.lua`), direct HLTB `all_styles` plain-average alignment, honest User-Agent + bot-challenge discovery cooldown, and `http.lua` `429` + `Retry-After` handling.
  - Chunked cache persistence and stream-agnostic non-destructive merging (`cache.lua`).
  - Full `backend/main.lua` IPC surface (`GetAvailableStreams`, `GetSettings`, `SaveSettings`, `FetchStreamData`, `AppendToCache`, `GetCacheBatch`, `ClearCache`).
- [`tests/hltb_live.lua`](../tests/hltb_live.lua) — Live network smoke check (also run weekly by `.github/workflows/hltb-monitor.yml`) exercising `backend/streams/hltb.lua` against Augmented Steam and direct `howlongtobeat.com` discovery/search.
- [`tests/frontend.test.mjs`](../tests/frontend.test.mjs) — Compiles the real `frontend/` TypeScript modules into a temporary directory and runs behavioral tests via Node's built-in `node:test`. Covers:
  - Pure sorting ($O(N)$ precomputed sort keys), filtering, tie-breaking, badge/section formatting, steady-pacing / quota-pause progress text, and achievement-aware Arithmetic calculations (`sorting.ts`).
  - Settings pub/sub, concurrent `initSettings()` deduplication, and rollback protection (`settings.ts`).
  - Non-Steam shortcut skipping (`sh`) vs. `display_name` forwarding (`hltb`), backend deferred pacing without error/rate-limit tripping, `status: 0` network outage backoff without 24h `ERROR_CACHE` poisoning (vs. `non_network` 3-strike failures), background `Force Sync` playable-game filtering (`isPlayableGameApp`) and low-priority queuing with active-view promotion, soft-expired `CACHED` display preservation and non-promotion of soft refreshes/retries, `clearMemoryCache()` in-flight discard and worker restart on immediate re-enqueue, `mount()`/`dismount()` symmetry, zero idle `notify()` re-render loops, non-destructive cache merging, and dismount flush (`queue.ts`).
  - Library Home showcase & Collection View fiber syncing, React 18 double-buffered showcase header memo busting, live-fiber fallback priority, Asc/Desc toggling, `LibraryItemSortMetric` capsule badges (including multi-memo ESM chunk isolation), `Settings -> Storage` exclusion, failed `SaveSettings` rollback-loop guard, and Per-Collection Sort isolation with click-time collection ID resolution (`injectors.tsx`).
  - Pure dynamic collection filtering utilities: rule normalization/deduplication, direct & transitive cycle detection, topological ordering, empty-include handling, metric operator unit conversion, `no_data` resolved-entry checks, and filterable metric listing (`filtering.ts`).
  - `FilterEngine` lifecycle & MobX-safe `m_filter` wrapping: `ObservableMap` readiness, zero-flicker `MergeFromStorageFormat` re-wrap, `FreezeToStatic` snapshot preservation, `DeleteCollection` pruning, pending sidebar search rule transfer on `SaveCollection`, `ResetSearch` cleanup, native-filter / playable-game / enabled-stream scoping when queuing metrics, `no_data` resolved-entry matching, and toggle/teardown restoration (`filterEngine.ts`).
  - Collection View sidebar search sync (including dynamic-only editor pause and showcase isolation), dynamic collection subheader `FilterTag` chips, and `bL` Filter Editor injection vs. GamepadUI modal exclusion (`injectors.tsx`).

## When to Add Tests

- **Every bug fix:** Add a regression test that would have failed before the fix.
- **Every new feature or stream:** Test routing rules, parsing edge cases, and failure/rate-limit behavior before testing manually in Steam.
- **Paired negative boundary tests:** Whenever a rule states *"promote / clear / trigger X when condition A holds"*, add a paired test proving X does **not** fire for lookalike condition B (e.g., Force Sync items promote on active view, while soft-expired refreshes and transient retries in `lowPriority` do not; `ClearCache` discards in-flight results instead of persisting them).
- **Steam mock fidelity:** Mirror real Steam runtime constraints in `tests/frontend.test.mjs` — getter-only `@bind` prototype descriptors (`defineSteamBoundMethod`), pre-boot locked non-configurable own properties, MobX `ObservableMap` (not `instanceof Map`), and both `Matches` and `MatchesScored`. Never replace a real Steam descriptor constraint with a plain writable ES6 method in mocks.
- **Strict live verification (`dev/verify_live.mjs`):** Before shipping changes that touch Steam prototypes, MobX stores, or injected UI, run `pnpm run verify:live` against a running Steam client. It fails immediately on any `Runtime.exceptionThrown` or CDP `exceptionDetails`, verifies `MILLENNIUM_SIDEBAR_NAVIGATION_PANELS.sortium` registration, exercises live interactive callbacks (not just VDOM rendering), and checks rendered inputs for horizontal overflow.
