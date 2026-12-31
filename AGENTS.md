# Sortium Engineering Playbook

This document defines the architecture, invariants, and workflow for **Sortium**, a Steam Millennium plugin that adds external completion/achievement sorting metrics directly into Steam's native library collections.

## 1. Repository Map & Reference Docs
The `docs/` directory is the authoritative specification for Sortium. **Always read and follow the relevant `docs/` files before designing or editing code:**
- [`docs/millennium-imports.md`](docs/millennium-imports.md) — **Read first before building UI or hooks.** Complete index of `@steambrew/client` and `millennium` Lua APIs so you never reinvent framework primitives.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — Two-tier cache, chunk hashing (`AppID % 100`), LIFO/FIFO queue worker, and rate-limit recovery pipeline.
- [`docs/ARCHITECTURE_NATIVE.md`](docs/ARCHITECTURE_NATIVE.md) — Empirically verified Steam ESM/React/MobX hooking architecture (`SortingDropDown`, collection `childSections`, Library Home showcase `childElements`, `LibraryItemSortMetric` capsule badges, Collection View sidebar sync, and Dynamic Collection `FilterEngine` / Filter Editor).
- [`docs/STYLEGUIDE.md`](docs/STYLEGUIDE.md) — Concise 1–3 sentence docstrings, "why, not what" comments, coding anti-patterns, and Millennium Store review compliance. **Follow every rule here strictly.**
- [`docs/TESTING.md`](docs/TESTING.md) — Zero-dependency backend (`lua`) and frontend (`node:test`) regression suites and test-first workflow.
- [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) — Conventional Commits (`feat|fix|docs|refactor|test|ci|chore` with scope `frontend|backend|infra`).
- [`dev/frontend_helper.md`](dev/frontend_helper.md) — Console scanners (`FindSteamHash`, `FindSteamClass`, `OptimizeModuleQueries`, `FindSteamMethods`, `ListMillenniumInternals`, `InspectSteamDescriptors`, `InspectNativeStyleChain`) for inspecting Steam ESM chunks, property descriptors, and CSS style chains via `window.MILLENNIUM_API`.

## 2. Frontend/Backend Split & Two-Tier Caching Architecture
Sortium enforces a strict boundary between data fetching (Backend) and presentation (Frontend), backed by a two-tier cache so the Steam client remains responsive and API rate limits are respected:
- **Tier 1 — Lua Backend (`backend/*.lua`):** Persistent source of truth. Owns all external HTTP requests (`streams/http.lua`, `streams/quota.lua`, `hltb.lua`, `hltb/direct.lua`, `hltb/match.lua`, `sh.lua`), stream registration including derived streams (`streams/registry.lua`, `streams/calc.lua`), settings persistence (`settings.lua`), and chunked (`AppID % 100`) disk + in-memory caching (`cache.lua`).
  - **Atomic Disk Writes & Memory Sync:** Always write JSON via `.tmp` + `fs.rename` (with `fs.remove` + `fs.rename` fallback on Windows) and keep in-memory caches (`cache.lua`, `settings.lua`, `quota.lua`) synchronized with disk state.
  - **Decoupled Data Storage:** Never couple how data is fetched, parsed, or cached to logging or debug settings (`enableLogging`).
- **Tier 2 — Frontend Memory Cache, Queue & Filter Engine (`frontend/`):** Runs inside the Steam client UI, reads user settings and native Steam stores (`appStore`, `appAchievementProgressCache`, `collectionStore`, `uiStore`), manages dynamic collection filtering (`services/filterEngine.ts`), and injects into Steam's native library components (`utils/injectors.tsx`).
  - **Instant UI Resolution & Negative Caching (`services/queue.ts`):** UI components read synchronously from `queueService` memory cache. Missing data is batch-loaded from Lua or queued for background fetching; transient failures/404s use fallback/negative caching (`ERROR_CACHE`) to prevent hammering endpoints.
  - **IPC Pagination & Throttling:** Batch IPC reads/writes in chunks of 100 AppIDs (`GetCacheBatch`, `AppendToCache`). Respect stream `delay` and HTTP `429`/`503` `Retry-After` headers.

## 3. Steam UI & `@steambrew/client` Rules
Work *with* Steam Millennium and Steam's native React tree, never against them:
- **Use `@steambrew/client` Patchers:** Always use `beforePatch`, `afterPatch`, or `replacePatch` and store `Patch` handles for `.unpatch()` on dismount. Never monkey-patch JavaScript built-ins (e.g., `Array.prototype`) or global data models (`AppOverview.prototype`).
- **Cache `findModule*` Lookups Once:** Resolve Steam ESM modules, `__millennium_internal_*` hooks, and CSS class hashes once at module scope (`resolveSteamModules`). Never call `findModule` or `findModuleExport` inside React components or render loops.
- **Mutate VDOM In Place Over `cloneElement`:** Steam runs production React where VDOM `props` and `children` arrays are mutable. Inside `replacePatch`/`afterPatch`, mutate props/children in place instead of calling `React.cloneElement`.
- **Respect ESM Bundle, MobX, and React 18 Fiber Invariants:**
  - ESM module namespace exports are read-only/non-configurable getters; only patch class `.prototype` methods or `React.memo.type`.
  - Steam's ESM bundle merges the Library UI into one large chunk (10,000+ exports, hundreds of `React.memo` components). Never locate a target by grabbing the first export matching a generic shape (e.g., `typeof v.type === 'function'`); use unique predicates or Millennium's `__millennium_internal_*` hooks (such as `__millennium_internal_LibraryItemSortMetric`).
  - MobX `@observer` lazily defines a non-configurable `this.render` on first render; intercept that initial `Object.defineProperty` when patching `@observer` class prototypes.
  - Steam's `@bind` decorator defines **getter-only** (`{ get, set: undefined, configurable: true }`) descriptors on prototypes and locks non-configurable own properties onto instances on first access. Always inspect `Object.getOwnPropertyDescriptor` on both prototype and live instance before patching or wrapping (never assign directly to a prototype-inherited `@bind` property or call `afterPatch` on a getter-only descriptor).
  - Before writing injected Steam UI, inspect a native sibling element's ancestor DOM class chain and computed styles (`InspectNativeStyleChain` in [`dev/frontend_helper.md`](dev/frontend_helper.md)); Steam styles inputs/dropdowns via ancestor wrapper classes (`FilterBucket`, `DropDownContainer`, `SearchFilterInput`), not standalone leaves.
  - React 18 double-buffers Fibers (`current` vs `alternate`); inspect both when walking `_reactInternals` during render.

## 4. Separation of Concerns & Code Hygiene
Follow [`docs/STYLEGUIDE.md`](docs/STYLEGUIDE.md) strictly (especially §5 Anti-Patterns, §6 State/Concurrency/Scaling Invariants, and §7 Millennium Store Compliance):
- **Controllers vs. Dumb UI:** Keep prototype/Fiber interception in `frontend/utils/injectors.tsx` and `frontend/services/filterEngine.ts`, and pure data/formatting/filtering logic in `frontend/utils/sorting.ts` and `frontend/utils/filtering.ts`. Components in `frontend/ui/` (`SortiumDirectionToggle`, `SortiumStreamStatus`, `SortiumFilterControls`) must remain purely presentational and accept resolved props (including cached CSS classes).
- **Stream-Agnostic Infrastructure:** Keep stream-specific logic inside `backend/streams/<id>.lua` (and optional private helpers under `backend/streams/<id>/`) or declarative maps in `frontend/utils/sorting.ts` — never inside `cache.lua`, `quota.lua`, `queue.ts`, `settings.ts`, `filterEngine.ts`, `filtering.ts`, or `injectors.tsx`.
- **Lean, Single-Mechanism Code:** Avoid defense-in-depth stacking, nested ternaries, speculative exports/helpers, and over-defensive padding on documented invariants. Clean up every timer, patch, and subscription on unmount/dismount.

## 5. Verification & Git Workflow
- **Automated Behavioral Tests:** Run `pnpm test` (`tests/backend.lua` + `tests/frontend.test.mjs`) before declaring any change done. Add/update regression tests for every bug fix or new feature ([`docs/TESTING.md`](docs/TESTING.md)).
- **Build & Typecheck (Frontend):** Run `pnpm run build` (`millennium-ttc --build prod`) and ensure zero TypeScript/build errors.
- **Syntax Check (Backend):** Run `luac -p backend/*.lua backend/streams/*.lua backend/streams/*/*.lua` (included in `pnpm run test:backend`).
- **Live Runtime Verification:** When Steam is running with DevTools enabled (`http://localhost:8080/json`), run `pnpm run verify:live` (or `node dev/verify_live.mjs --reload`) to verify plugin registration, zero uncaught exceptions, Steam runtime seams, interactive callbacks, and rendered layout containment.
- **Branch Strategy:** Develop on `main` using Conventional Commits and merge into `prod` for releases.
