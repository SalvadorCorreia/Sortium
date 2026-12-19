# Sortium Architecture: Two-Tier Cache & Queue Pipeline

This document explains the architecture driving Sortium's data fetching, queuing, and caching layers. It is designed as a learning resource for managing massive datasets within the Steam Millennium framework.

## The Millennium Challenge
Millennium bridges a React frontend with a Lua backend via Inter-Process Communication (IPC). This creates unique bottlenecks:
1. **IPC Payload Choke:** Sending massive JSON strings (e.g., 5,000 games) across the IPC bridge crashes the client.
2. **File Lock Races:** Lua lacks robust asynchronous file locking. Concurrent writes corrupt JSON caches.
3. **UI Thread Blocking:** Rapid React re-renders or unoptimized while-loops lock up the Steam client UI.

## Full System Diagram

```mermaid
sequenceDiagram
    participant UI as React UI (Capsule/Grid)
    participant Q as QueueService (Frontend MemCache)
    participant IPC as Millennium IPC Bridge
    participant LCache as Lua Cache (Disk)
    participant LFetch as Lua Fetch (Network)

    Note over UI, LFetch: 1. BATCHED CACHE LOAD
    UI->>Q: enqueue([1000 AppIDs])
    Q->>Q: Drop duplicates (State Lock: QUEUED)
    Q->>IPC: GetCacheBatch (Sliced chunks of 100)
    IPC->>LCache: Read chunk_XX.json files
    LCache-->>Q: Return cached entries
    Q->>Q: Populate MemCache. Sort missing to Priority Arrays.

    Note over Q, LFetch: 2. WORKER LOOP (Token-Bucket Paced)
    loop Every max(delayMs, next_delay_ms)
        Q->>Q: Pop 1 AppID (LIFO highPriority or FIFO lowPriority)
        Q->>IPC: FetchStreamData(streamId, appId, displayName, background)
        IPC->>LFetch: Check quota.json -> HTTP Request (Augmented Steam / Direct HLTB / Steam Hunters)

        alt Deferred (Tokens < 1)
            LFetch-->>Q: deferred=true + next_delay_ms (no HTTP)
            Q->>Q: Re-queue AppID & sleep until next token refills
        else 200 OK
            LFetch-->>Q: Success Data + pacing (next_delay_ms, is_paced)
            Q->>Q: Update MemCache (State: CACHED)
            Q->>Q: Add to pendingSaves batch
        else 429 / 503 Rate Limited
            LFetch-->>Q: Rate Limit + optional Retry-After (synced to quota.json)
            Q->>Q: Push ID back to queue. Trigger Recovery Loop (Retry-After or 300s).
        else 404 / 500 (Fail Count >= 3)
            LFetch-->>Q: Error Status + pacing
            Q->>Q: Update MemCache (State: ERROR_CACHE)
            Q->>Q: Add error marker to pendingSaves (Negative Cache)
        end
    end

    Note over Q, LCache: 3. BATCHED DISK WRITE
    Q->>Q: pendingSaves hits 100 items (or 1s idle)
    Q->>IPC: AppendToCache(Batch of 100)
    IPC->>LCache: Group batch by Chunk Hash (AppID % 100)
    LCache->>LCache: Read chunk, Non-destructive merge, Atomic Rename (.tmp -> .json)
    LCache-->>Q: Success
```

## 1. Two-Tier Cache System

Sortium uses a split caching model to ensure instant UI rendering while protecting disk longevity.

### Tier 1: Backend Disk Cache (`backend/cache.lua`)
A hashed, chunked JSON storage system that acts as the persistent source of truth.
* **Chunk Hashing:** Instead of one massive 10MB JSON file, AppIDs are hashed (`AppID % 100`). Data is split across `chunk_00.json` to `chunk_99.json`, mirrored in Lua memory.
* **Non-Destructive Merging:** `cache.merge_entry` merges partial refreshes and error markers without overwriting valid metrics already cached by other streams or prior successful fetches.
* **Atomic Writes:** Lua writes to `chunk_XX.json.tmp`, then executes `os.rename`. This prevents data corruption if Steam closes mid-write.
* **Paginated IPC:** The frontend never asks Lua to save or load more than 100 games at a time. This keeps the IPC pipe clean and prevents memory crashes.

### Tier 2: Frontend Memory Cache (`frontend/services/queue.ts`)
A strict state machine (`MISSING`, `QUEUED`, `BATCHING`, `FETCHING`, `CACHED`, `ERROR_CACHE`).
* **Instant Resolution:** UI components read synchronously from this memory dictionary.
* **Cache Expiration & Negative Caching:** Successful entries (`CACHED`) refresh silently in the background after `softCacheDays` and expire after `hardCacheDays`. Persistent API failures (404s / repeated errors) are stored as `ERROR_CACHE` with a 24-hour expiration so the queue does not hammer broken endpoints.
* **State Locks:** Prevents "React Spam." If a user rapidly scrolls or toggles filters, the `QUEUED` state instantly drops duplicate fetch requests.

## 2. Streams, Routing & Derived Metrics

* **Stream Layout Convention (`backend/streams/`):**
  * **Shared infrastructure:** `registry.lua`, `http.lua`, `quota.lua`.
  * **Simple streams:** One entry file `backend/streams/<id>.lua` (e.g., `steam.lua`, `sh.lua`, `calc.lua`).
  * **Complex streams:** One entry file `backend/streams/<id>.lua` plus private helpers under `backend/streams/<id>/` (e.g., `hltb.lua` with `hltb/direct.lua` and `hltb/match.lua`). The frontend only ever talks to the single stream entry exposed by `registry.lua`.
* **Hybrid HLTB Fallback (`hltb.lua`, `hltb/direct.lua`, `hltb/match.lua`):** Steam AppIDs query Augmented Steam (`api.augmentedsteam.com`) first. Non-Steam shortcuts (`supportsNonSteam = true`) skip Augmented Steam (and its hourly quota), while Steam titles returning `404` or empty `hltb` data fall back to direct HowLongToBeat search using an honest `Sortium-Plugin` `User-Agent`, title sanitization, and strict match validation. `429`/`503` responses never spill onto HLTB search, and bot-challenge / discovery failures trigger an isolated 30-minute discovery cooldown without interrupting Augmented Steam lookups.
* **Non-Steam Shortcut Filtering:** Streams without `supportsNonSteam` (such as `sh.lua`, which keys on Steam AppID) mark non-Steam shortcuts (`appId >= 2^31`) as in-memory `ERROR_CACHE` without disk writes or network calls.
* **Derived Streams (`calc.lua`):** Streams marked `derived = true` perform no network requests or cache writes of their own. Each metric declares a `sourceStream` (e.g., `hltb` or `sh`) so the frontend automatically loads/queues the underlying stream and computes metrics from Steam playtime, `window.appAchievementProgressCache`, and cached source data.

### Stream Authoring Template

Adding a new stream requires creating `backend/streams/<id>.lua` and registering it in `backend/streams/registry.lua`. The frontend discovers all metadata automatically via `GetAvailableStreams`.

```lua
local stream_http = require("streams.http")

local M = {}

-- Mandatory fields
M.id = "example"                                  -- Unique lowercase stream key
M.name = "Example Provider"                       -- Display name in Settings
M.metrics = {                                     -- At least one sortable metric
	{
		id = "example_score",                     -- Prefixed with <stream_id>_
		name = "Example Score",
		type = "score",                           -- time | time_remaining | progress | rating | score | count | rate | rate_count | native
		defaultDir = "desc",                      -- asc | desc
		-- Optional metric fields:
		description = "Optional tooltip/details explanation.",
		sourceStream = nil,                       -- Required only when M.derived = true
	},
}

-- Optional fields
M.tag = "EX"                                      -- Short dropdown prefix ([EX] ...)
M.delay = 1000                                    -- Minimum ms between burst/normal fetches (default: 500)
M.quota = { requests = 180, windowSeconds = 3600, burst = 60 } -- Optional persistent token-bucket cap
M.description = "Optional provider summary shown in the collapsible Settings details panel."
M.detailsLabel = "Show sync & source details"     -- Optional toggle button label (default: "Show details")
M.native = false                                  -- True only for Steam's built-in sorts
M.derived = false                                 -- True for pure frontend computed metrics (no M.fetch)
M.defaultEnabled = true                           -- Set false for opt-in streams
M.supportsNonSteam = false                        -- True if M.fetch can resolve non-Steam shortcuts via context.display_name

function M.fetch(app_id, context)
	local body, err_res, pacing = stream_http.fetch_json(M.tag, app_id, function(id)
		return "https://api.example.com/apps/" .. tostring(id)
	end, {
		stream_id = M.id,
		quota = M.quota,
		delay_ms = M.delay,
		background = type(context) == "table" and context.background == true,
	})
	if err_res then
		return err_res
	end
	return stream_http.attach_pacing({ data = { score = body.score }, error = false, status = 200 }, pacing)
end

return M
```

## 3. Queue, Token-Bucket Pacing & Worker Pipeline

The worker loop manages external API limits without breaking the UX.

* **LIFO/FIFO Split & Active Promotion:**
  * *Interactive collection views* push missing data into a High Priority LIFO array (Last-In, First-Out), promoting any items already queued in `lowPriority` so the visible collection resolves first.
  * *Background `Force Sync` and soft-expired refreshes* go into a Low Priority FIFO array (`background = true`).
* **Persistent Token-Bucket Pacing (`backend/streams/quota.lua`):**
  * Streams with strict hourly provider limits (such as Augmented Steam's 200 req/hr per IP) declare `M.quota = { requests = 180, windowSeconds = 3600, burst = 60 }`, leaving headroom for browser extensions sharing the same IP.
  * Lua persists `{ tokens, updated_at, blocked_until }` atomically to `quota.json` (never cleared by `ClearCache` or Steam restarts) and computes the steady refill interval: `ceil(windowSeconds / (requests - burst))` (`30s` for HLTB).
  * Because `burst + floor(windowSeconds / steadyInterval) <= requests` (`60 + 120 = 180`), Sortium cannot exceed 180 requests in *any* sliding 3,600-second window regardless of server window alignment.
  * Lua is the single source of truth for pacing: every `FetchStreamData` call returns `next_delay_ms`, `is_paced`, and `steady_seconds` (or a non-error `deferred = true` wait if restarted mid-cooldown), so the frontend never drifts on a separate clock.

```mermaid
flowchart TD
    Req["Queue pops AppID"] --> Pri{"Source Queue?"}
    Pri -->|"highPriority (active view)"| Consume["Lua quota.consume() before HTTP"]
    Pri -->|"lowPriority (Force Sync / soft refresh)"| ConsumeBG["Lua quota.consume(background=true) before HTTP"]

    Consume --> HasTok{"tokens >= 1?"}
    ConsumeBG --> HasTok

    HasTok -->|"No (e.g. post-restart)"| Defer["Return deferred=true + wait ms (no HTTP, no error)"]
    Defer --> Requeue["Re-queue AppID & sleep until next token"]

    HasTok -->|"Yes: spend 1 token & persist quota.json"| Http["Send HTTP Request"]
    Http --> Resp{"HTTP Status?"}
    Resp -->|"429 / 503 (external IP limit)"| RL["quota.record_rate_limit(Retry-After)"]
    RL --> Recover["Pause stream & probe after Retry-After"]

    Resp -->|"200 / 404 / other"| Gear{"Background or tokens < 1?"}
    Gear -->|"Interactive & tokens >= 1"| Fast["Fast burst gear (M.delay = 2s, is_paced=false)"]
    Gear -->|"Background OR burst drained"| Steady["Steady gear (30s refill interval, is_paced=true)"]
    Steady --> Note["Background waits 30s → spent token refills → 60-token burst stays charged"]
```

* **Rate-Limit Recovery Safety Net:** If an external `429` or `503` still arrives (for example, heavy Augmented Steam browser extension traffic on the same IP), `http.lua` records the server `Retry-After` into `quota.lua`, and the worker halts, pushes the AppID back to the front of the queue, sleeps for `Retry-After` (defaulting to `300s` when absent), and probes a single ID before resuming.
* **Zombie Killers:** Every `await` checks `if (this.isDismounted) break;`. If the plugin dismounts during a sleep, the worker safely exits and flushes pending saves instead of mutating dead React states.
