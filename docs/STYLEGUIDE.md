# Sortium Documentation & Style Guide

To maintain a highly readable and maintainable codebase, Sortium follows a "Clean Code" approach to documentation. We believe that tests and well-named variables are the primary source of documentation.

When writing code for this repository, please adhere to the following rules:

## 1. Public API Documentation (`/ ... */` or `--`)

Every exported module, type, class, and function must have a documentation comment (TSDoc for TypeScript, standard comments for Lua), but it must be strictly concise, using 1-3 sentences.

* Do not write essays.


* State exactly what the function consumes, what it returns, and its primary side effect.



## 2. Inline Comments Explain "Why", Not "What"

Assume the reader knows how to read TypeScript and Lua. Do not use inline comments to explain what the code is doing.

* **BAD:** `// Read the local cache file to get completion times.`
* **GOOD:** `// Edge case: Steam rate limits aggressive API polling, so we must read from the local cache first.`

## 3. Tests as Executable Documentation

Instead of writing a massive block comment explaining how a function handles edge cases, write a well-named unit test that demonstrates it. If a developer wants to know how a function behaves in a specific scenario, there should be a test that proves it.

## 4. Actionable TODOs

If you must leave a `TODO`, it must contain context. Explain why the current implementation is temporary and what is required to fix it properly.

## 5. Anti-Patterns & Coding Philosophy

Avoid defensive boilerplate and speculative abstractions. Every line should pull its weight:

* **Keep infrastructure stream-agnostic:** `backend/cache.lua`, `backend/streams/quota.lua`, `frontend/services/queue.ts`, `frontend/services/settings.ts`, and `frontend/utils/injectors.tsx` must never reference stream-specific field names (e.g., `story`, `all_styles`). Keep stream knowledge inside `backend/streams/<id>.lua` (or `backend/streams/<id>/`) and declarative maps in `frontend/utils/sorting.ts`.
* **One root mechanism — no "defense-in-depth" stacking:** Do not keep two competing workarounds or magic flags for the same invariant (e.g., stamping two different memo-bust properties). Fix the single root cause and verify it with a test.
* **Trust documented invariants and TypeScript types:** Do not pad code with speculative `Object.isExtensible` checks on VDOM props (production Steam React props are mutable), redundant `Number.isFinite` checks on already-typed numbers, or silent `try {} catch {}` wrappers around optional-chained reads.
* **No speculative exports or premature helpers:** Keep helpers module-private until a second file actually imports them. Extract helpers to remove real duplication or flatten nesting, not for one-off one-liners.
* **No nested ternaries:** Flatten conditional logic into named intermediate variables, early returns, or lookup maps.

## 6. Millennium Plugin Review Compliance

Before preparing a release PR for `SteamClientHomebrew/PluginDatabase`, verify:

* **Full lifecycle cleanup:** Every `setTimeout`, `setInterval`, `Patch`, and pub/sub subscription has matching teardown in `useEffect` cleanup, `cleanupInjectors()`, or `onDismount()`.
* **Native UI components:** Use `@steambrew/client` components (`Field`, `Toggle`, `TextField`, `DialogButton`, `Focusable`) rather than raw HTML inputs or custom style hacks where Steam equivalents exist.
* **Backwards-compatible schemas:** Never rename or drop persisted `settings.json` keys, `plugin.json` fields, or `callable` RPC signatures without a migration path.
