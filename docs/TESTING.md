# Sortium Testing Guide

Sortium maintains a zero-dependency automated test suite covering both the Lua backend and the TypeScript frontend. Syntax and type checks (`pnpm run build`, `luac -p`) alone do not catch runtime state-machine or React Fiber regressions — run `pnpm test` before committing any behavioral change.

## Running Tests

```bash
pnpm test                # Run both offline backend and frontend test suites
pnpm run test:backend    # Lua syntax check (luac -p) + tests/backend.lua
pnpm run test:frontend   # Node built-in test runner on tests/frontend.test.mjs
pnpm run test:hltb-live  # Live network smoke check against Augmented Steam & HowLongToBeat
```

## Suite Layout

- [`tests/backend.lua`](../tests/backend.lua) — Runs directly with `lua` using isolated temp directories and mocked `http`/`millennium` modules. Covers:
  - Stream registry metadata serialization (`native`, `supportsNonSteam`).
  - Settings defaults, user-setting preservation, and atomic disk persistence.
  - External stream parsing (`hltb.lua`, `sh.lua`) and `http.lua` `429` + `Retry-After` handling.
  - Chunked cache persistence and stream-agnostic non-destructive merging (`cache.lua`).
  - Full `backend/main.lua` IPC surface (`GetAvailableStreams`, `GetSettings`, `SaveSettings`, `FetchStreamData`, `AppendToCache`, `GetCacheBatch`, `ClearCache`).
- [`tests/hltb_live.lua`](../tests/hltb_live.lua) — Live network smoke check (also run weekly by `.github/workflows/hltb-monitor.yml`) exercising `backend/streams/hltb.lua` against Augmented Steam and direct `howlongtobeat.com` discovery/search.
- [`tests/frontend.test.mjs`](../tests/frontend.test.mjs) — Compiles the real `frontend/` TypeScript modules into a temporary directory and runs behavioral tests via Node's built-in `node:test`. Covers:
  - Pure sorting, filtering, tie-breaking, and formatting (`sorting.ts`).
  - Settings pub/sub and concurrent rollback protection (`settings.ts`).
  - Non-Steam shortcut skipping, zero idle `notify()` re-render loops, non-destructive cache merging, and dismount flush (`queue.ts`).
  - Library Home showcase & Collection View fiber syncing, React 18 double-buffered `W0` memo busting, live-fiber fallback priority, Asc/Desc toggling, capsule badges, and `Settings -> Storage` exclusion (`injectors.tsx`).

## When to Add Tests

- **Every bug fix:** Add a regression test that would have failed before the fix.
- **Every new feature or stream:** Test routing rules, parsing edge cases, and failure/rate-limit behavior before testing manually in Steam.
