# Sortium Engineering Playbook

This document defines the architecture, invariants, and workflow for **Sortium**, a Steam Millennium plugin that adds external completion/achievement sorting metrics directly into Steam's native library collections.

## 1. Repository Map & Reference Docs
The `docs/` directory is the authoritative specification for Sortium. **Always read and follow the relevant `docs/` files before designing or editing code:**
- [`docs/millennium-imports.md`](docs/millennium-imports.md) — **Read first before building UI or hooks.** Complete index of `@steambrew/client` and `millennium` Lua APIs so you never reinvent framework primitives.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — Two-tier cache, chunk hashing (`AppID % 100`), LIFO/FIFO queue worker, and rate-limit recovery pipeline.
- [`docs/ARCHITECTURE_NATIVE.md`](docs/ARCHITECTURE_NATIVE.md) — Empirically verified Steam Webpack/React/MobX hooking architecture (`SortingDropDown`, collection `childSections`, Library Home showcase `childElements`, capsule badges).
- [`docs/STYLEGUIDE.md`](docs/STYLEGUIDE.md) — Concise 1–3 sentence docstrings, "why, not what" comments, coding anti-patterns, and Millennium Store review compliance. **Follow every rule here strictly.**
- [`docs/TESTING.md`](docs/TESTING.md) — Zero-dependency backend (`lua`) and frontend (`node:test`) regression suites and test-first workflow.
- [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) — Conventional Commits (`feat|fix|docs|refactor|test|ci|chore` with scope `frontend|backend|infra`).
- [`dev/frontend_helper.md`](dev/frontend_helper.md) — Console scanners (`FindSteamHash`, `FindSteamClass`, `OptimizeModuleQueries`, `FindSteamMethods`) for inspecting Steam Webpack modules.

## 2. Frontend/Backend Split & Two-Tier Caching Architecture
Sortium enforces a strict boundary between data fetching (Backend) and presentation (Frontend), backed by a two-tier cache so the Steam client remains responsive and API rate limits are respected:
- **Tier 1 — Lua Backend (`backend/*.lua`):** Persistent source of truth. Owns all external HTTP requests (`streams/http.lua`, `hltb.lua`, `sh.lua`), stream registration (`streams/registry.lua`), settings persistence (`settings.lua`), and chunked (`AppID % 100`) disk + in-memory caching (`cache.lua`).
  - **Atomic Disk Writes & Memory Sync:** Always write JSON via `.tmp` + `os.rename` and keep in-memory caches (`cache.lua`, `settings.lua`) synchronized with disk state.
  - **Decoupled Data Storage:** Never couple how data is fetched, parsed, or cached to logging or debug settings (`enableLogging`).
- **Tier 2 — Frontend Memory Cache & Queue (`frontend/`):** Runs inside the Steam client UI, reads user settings and native `appStore` state, and injects into Steam's native collection components (`utils/injectors.tsx`).
  - **Instant UI Resolution & Negative Caching (`services/queue.ts`):** UI components read synchronously from `queueService` memory cache. Missing data is batch-loaded from Lua or queued for background fetching; transient failures/404s use fallback/negative caching (`ERROR_CACHE`) to prevent hammering endpoints.
  - **IPC Pagination & Throttling:** Batch IPC reads/writes in chunks of 100 AppIDs (`GetCacheBatch`, `AppendToCache`). Respect stream `delay` and HTTP `429`/`503` `Retry-After` headers.

## 3. Steam UI & `@steambrew/client` Rules
Work *with* Steam Millennium and Steam's native React tree, never against them:
- **Use `@steambrew/client` Patchers:** Always use `beforePatch`, `afterPatch`, or `replacePatch` and store `Patch` handles for `.unpatch()` on dismount. Never monkey-patch JavaScript built-ins (e.g., `Array.prototype`) or global data models (`AppOverview.prototype`).
- **Cache `findModule*` Lookups Once:** Resolve Webpack modules and CSS class hashes once at module scope (`resolveSteamModules`). Never call `findModule` or `findModuleExport` inside React components or render loops.
- **Mutate VDOM In Place Over `cloneElement`:** Steam runs production React where VDOM `props` and `children` arrays are mutable. Inside `replacePatch`/`afterPatch`, mutate props/children in place instead of calling `React.cloneElement`.
- **Respect Webpack, MobX, and React 18 Fiber Invariants:**
  - Webpack 5 module export getters are non-configurable; only patch class `.prototype` methods or `React.memo.type`.
  - MobX `@observer` lazily defines a non-configurable `this.render` on first render; intercept that initial `Object.defineProperty` when patching `@observer` class prototypes.
  - React 18 double-buffers Fibers (`current` vs `alternate`); inspect both when walking `_reactInternals` during render.

## 4. Separation of Concerns, Code Hygiene & Anti-Patterns
Follow [`docs/STYLEGUIDE.md`](docs/STYLEGUIDE.md) strictly — avoid classic defensive/agentic bloat:
- **Controllers vs. Dumb UI:** Keep prototype/Fiber interception in `frontend/utils/injectors.tsx` and pure data/formatting logic in `frontend/utils/sorting.ts`. Components in `frontend/ui/` (`SortiumDirectionToggle`, `SortiumStreamStatus`) must remain purely presentational and accept resolved props (including cached CSS classes).
- **Keep Infrastructure Stream-Agnostic:** `cache.lua`, `queue.ts`, `settings.ts`, and `injectors.tsx` must **never** hardcode stream-specific fields (`story`, `all_styles`, etc.). Keep stream logic in `backend/streams/<id>.lua` or declarative maps in `frontend/utils/sorting.ts`.
- **One Root Mechanism (No Defense-in-Depth Stacking):** Never stack two competing flags or workarounds for the same invariant. Fix the single root cause and cover it with a test.
- **Trust Documented Invariants & Types:** Do not add speculative `Object.isExtensible`, redundant `Number.isFinite` on typed numbers, silent `try {} catch {}` around optional-chained reads, or speculative `export`s with no external consumer.
- **Clean, Declarative Code:** Prefer lookup tables, early returns, and named intermediate variables over deep `if/else` or nested ternary chains. Generalize existing functions (`sortApps`, `formatMetricValue`) in place rather than duplicating helpers, and remove dead code/imports immediately.
- **Lifecycle & Store Compliance:** Clean up every timer, interval, patch, and subscription on unmount/dismount, and keep `settings.json`, `plugin.json`, and `callable` IPC schemas backwards-compatible.

## 5. Verification & Git Workflow
- **Automated Behavioral Tests:** Run `pnpm test` (`tests/backend.lua` + `tests/frontend.test.mjs`) before declaring any change done. Add/update regression tests for every bug fix or new feature ([`docs/TESTING.md`](docs/TESTING.md)).
- **Build & Typecheck (Frontend):** Run `pnpm run build` (`millennium-ttc --build prod`) and ensure zero TypeScript/build errors.
- **Syntax Check (Backend):** Run `luac -p backend/*.lua backend/streams/*.lua` (included in `pnpm run test:backend`).
- **Live Runtime Verification:** When Steam is running with DevTools enabled, inspect `SharedJSContext` via Chrome DevTools Protocol (`http://localhost:8080/json`).
- **Branch Strategy:** Develop on `main` using Conventional Commits and merge into `prod` for releases.
