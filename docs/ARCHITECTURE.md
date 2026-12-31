# Sortium Architecture: Two-Tier Cache, Queues & Token-Bucket Pacing

This document explains the architecture driving Sortium's data fetching, queuing, rate-limiting, and caching layers. It is written as a practical learning resource for managing large datasets, unreliable third-party APIs, and strict rate limits inside the Steam Millennium framework.

## The Millennium Challenge
Millennium bridges a React frontend with a Lua backend via Inter-Process Communication (IPC). This creates unique bottlenecks:
1. **IPC Payload Choke:** Sending massive JSON strings (e.g., 5,000 games) across the IPC bridge crashes the client.
2. **File Lock Races:** Lua lacks robust asynchronous file locking. Concurrent writes corrupt JSON caches.
3. **UI Thread Blocking:** Rapid React re-renders or unoptimized while-loops lock up the Steam client UI.
4. **Shared IP Rate Limits:** Third-party APIs throttle by IP address, not per plugin — aggressive syncing can lock out a user's browser extensions or trigger scary errors on large libraries.

## Full System Diagram

```mermaid
sequenceDiagram
    participant UI as React UI (Capsule/Grid)
    participant Q as QueueService (Frontend MemCache)
    participant IPC as Millennium IPC Bridge
    participant LCache as Lua Cache (Disk)
    participant LFetch as Lua Fetch (Quota + Network)

    Note over UI, LFetch: 1. BATCHED CACHE LOAD
    UI->>Q: enqueue([1000 AppIDs])
    Q->>Q: Drop duplicates (State Lock - QUEUED)
    Q->>IPC: GetCacheBatch (Sliced chunks of 100)
    IPC->>LCache: Read chunk_XX.json files
    LCache-->>Q: Return cached entries
    Q->>Q: Populate MemCache and sort missing into Priority Queues

    Note over Q, LFetch: 2. WORKER LOOP (Token-Bucket Paced)
    loop Every pacing interval from backend
        Q->>Q: Pop 1 AppID (LIFO highPriority or FIFO lowPriority)
        Q->>IPC: FetchStreamData(streamId, appId, displayName, background)
        IPC->>LFetch: Check persistent quota.json then send HTTP request

        alt Deferred (no token ready yet)
            LFetch-->>Q: Deferred wait time (no HTTP sent)
            Q->>Q: Re-queue AppID and sleep until next token refills
        else 200 OK
            LFetch-->>Q: Success data and next pacing interval
            Q->>Q: Update MemCache (State - CACHED)
            Q->>Q: Add to pendingSaves batch
        else 429 or 503 Rate Limited
            LFetch-->>Q: Rate limit status and optional Retry-After
            Q->>Q: Push ID back to queue and run Recovery Loop
        else Status 0 Network Outage
            LFetch-->>Q: Offline/transport failure (non_network unset)
            Q->>Q: Re-queue at front and sleep with exponential backoff
        else 404 or 500 (Fail Count >= 3)
            LFetch-->>Q: Error status and next pacing interval
            Q->>Q: Update MemCache (State - ERROR_CACHE)
            Q->>Q: Add error marker to pendingSaves (Negative Cache)
        end
    end

    Note over Q, LCache: 3. BATCHED DISK WRITE
    Q->>Q: pendingSaves hits 100 items (or 1s idle)
    Q->>IPC: AppendToCache (Batch of 100)
    IPC->>LCache: Group batch by Chunk Hash (AppID % 100)
    LCache->>LCache: Read chunk, non-destructive merge, atomic rename (.tmp to .json)
    LCache-->>Q: Success
```

## 1. Two-Tier Cache System

Sortium uses a split caching model to ensure instant UI rendering while protecting disk longevity.

### Tier 1: Backend Disk Cache (`backend/cache.lua`)
A hashed, chunked JSON storage system that acts as the persistent source of truth.
* **Chunk Hashing:** Instead of rewriting one massive 10 MB JSON file on every update, AppIDs are hashed (`AppID % 100`). Data is split across `chunk_00.json` to `chunk_99.json`, mirrored in Lua memory.
* **Non-Destructive Merging:** `cache.merge_entry` merges partial refreshes and error markers without overwriting valid metrics already cached by prior successful fetches.
* **Atomic Writes:** Lua writes to `chunk_XX.json.tmp` and renames via Millennium's `fs.rename` (falling back to `fs.remove` + `fs.rename` on Windows). This prevents corrupted JSON if Steam closes mid-write.
* **Paginated IPC:** The frontend never asks Lua to save or load more than 100 games at a time, keeping the IPC bridge responsive.

### Tier 2: Frontend Memory Cache (`frontend/services/queue.ts`)
A strict state machine (`MISSING`, `BATCHING`, `QUEUED`, `FETCHING`, `CACHED`, `ERROR_CACHE`).
* **Instant Resolution:** UI components read synchronously from this in-memory dictionary during Steam's render pass.
* **Soft vs. Hard Expiration, Offline Backoff & Negative Caching:** Successful entries (`CACHED`) refresh silently in the background after `softCacheDays` and expire after `hardCacheDays`. Persistent HTTP errors (`404`/`500`) and `non_network` failures are stored as `ERROR_CACHE` for 24 hours after 3 attempts, while `status: 0` network/transport outages requeue at the front with exponential backoff so transient disconnects never poison the cache.
* **State Locks & Safe Restarts:** Prevents "React Spam." If a user rapidly scrolls or toggles filters, items already in `QUEUED`, `BATCHING`, or `FETCHING` drop duplicate requests immediately. When a worker or recovery loop unwinds after `clearMemoryCache()`, it automatically restarts if fresh items were enqueued before the aborted fetch returned.

## 2. The Rate-Limit Paradox & Token-Bucket Pacing

External APIs often enforce hourly per-IP quotas (for example, 200 requests/hour). Solving this with a single fixed delay creates an ugly trade-off:
* **Too fast (e.g., 2 seconds/game):** A small 50-game folder finishes quickly, but a 1,000-game library burns all 200 requests in under 7 minutes, hits a 53-minute HTTP `429` brick wall, and locks out any other app or browser extension sharing the user's IP.
* **Too slow (e.g., 20 seconds/game):** Large libraries never hit a `429`, but a new user sorting a 50-game folder waits nearly 17 minutes.

Sortium resolves this tension with a **per-stream, persisted Token Bucket** (`backend/streams/quota.lua`) paired with a **two-priority queue** (`frontend/services/queue.ts`). Whether a stream uses token-bucket pacing is decided by the stream author in Lua: streams that declare `M.quota` get dual-gear pacing automatically, while streams that omit `M.quota` bypass `quota.lua` completely and run at `M.delay`.

### The Bucket-and-Tap Intuition & Math Guarantee
Picture a **bucket** that holds up to $B$ tokens (`burst`), sitting under a **tap** that drips **+1 token every `steadyInterval` seconds**. Every HTTP request scoops out **1 token** from the bucket.

Given a stream's maximum request budget $R_{\max}$ (`requests`), window length $W$ (`windowSeconds`), and burst capacity $B$ (`burst`, defaulting to $\lfloor R_{\max}/3 \rfloor$):

$$\text{steadyInterval} = \left\lceil \frac{W}{R_{\max} - B} \right\rceil$$

Notice why `steadyInterval` divides by $R_{\max} - B$ instead of $R_{\max}$: the tap intentionally drips slower than the raw hourly limit so $B$ slots are **always reserved** in case a burst happens at any point during the hour.

In **any** sliding window of length $W$, the absolute most tokens you can ever scoop out is:
1. Whatever was already sitting in the bucket at the start of the window ($\le B$), plus
2. Whatever the tap drips in during that window ($\le \lfloor W / \text{steadyInterval} \rfloor \le R_{\max} - B$).

$$B + \left\lfloor \frac{W}{\text{steadyInterval}} \right\rfloor \le B + (R_{\max} - B) = R_{\max}$$

For example, even if a background sync runs steadily for half an hour, you suddenly burst all $B$ tokens on an active collection, and then continue steadily for the rest of the hour, total requests across that entire hour still cannot exceed $R_{\max}$. And because the proof holds over *every* sliding window (not just one aligned to plugin startup), it stays safe even if the remote server's fixed window started earlier from a browser extension or if Steam restarts mid-sync (state `{ tokens, updated_at, blocked_until }` is atomically persisted in `quota.json` and survives `ClearCache`).

### Priority Queues & The Zero-Drain Background Trick
`QueueService` decides *which* queue a game enters based on why it is being fetched:

* **High Priority (`highPriority`, LIFO, `background = false`):** Used **only** when you actively view a collection or Library Home shelf and a game has no usable cached value (first install, after Clear Cache, past `hardCacheDays`, or past 24h `ERROR_CACHE`). Opening a view also promotes any matching games that met those same conditions when queued by a background **Force Sync** — soft-expired refreshes and transient retries stay in `lowPriority` so they never burn burst tokens.
  * While tokens remain in the bucket (`tokens >= 1`), active views scoop rapidly at `M.delay`, draining the bucket down toward `0` for immediate visual feedback (even on a large collection, the first $B$ games load quickly).
  * Once the bucket hits `0`, the worker cannot scoop faster than the tap drips, so it smoothly settles into `steadyInterval` — continuous progress with zero 50-minute freezes. Idle time quietly refills the bucket back up to $B$.
* **Low Priority (`lowPriority`, FIFO, `background = true`):** Used for **Force Sync** in Settings, **Dynamic Collection metric filters** (`FilterEngine`), **soft-expired refreshes** (games between `softCacheDays` and `hardCacheDays` where valid data is already displayed), and automatic retries after transient errors. Both Force Sync and dynamic rule queuing skip non-game entries (tools, soundtracks, videos, DLC) via `isPlayableGameApp`, and dynamic rules further scope queuing to enabled streams and the collection's native `AppFilter`.
  * Each background request scoops **1 token** and immediately sleeps for one full `steadyInterval` — matching the tap's drip speed so **+1 token drips right back in** before the next background request.
  * Because background work matches the drip rate instead of outrunning it, it fetches steadily in the background while keeping the **$B$-token bucket full**. The moment you open a collection that needs missing data, `QueueService` promotes those games into `highPriority`, interrupts the background sleep immediately, and spends the full burst reserve at `M.delay` before resuming background sync.

### How the Token Bucket Runs (Generic Flow)

```mermaid
sequenceDiagram
    participant Q as QueueService (Frontend)
    participant H as streams/http.lua
    participant B as streams/quota.lua
    participant API as External API

    Note over Q, API: 1. ACTIVE COLLECTION (highPriority - fast burst then steady tail)
    Q->>H: FetchStreamData (background = false)
    H->>B: Reserve 1 token before HTTP
    B->>B: Refill tokens and save quota.json
    B-->>H: Allowed (wait M.delay while tokens remain, else steadyInterval)
    H->>API: GET game data
    API-->>H: Response (200, 404, or error)
    H-->>Q: Result and next pacing delay
    Q->>Q: Sleep pacing delay

    Note over Q, API: 2. BACKGROUND SYNC (lowPriority - zero burst drain)
    Q->>H: FetchStreamData (background = true)
    H->>B: Reserve 1 token before HTTP
    B->>B: Spend 1 token and save quota.json
    B-->>H: Allowed (always wait steadyInterval)
    H->>API: GET game data
    API-->>H: Response
    H-->>Q: Result and steady pacing delay
    Q->>Q: Sleep steadyInterval (token refills during sleep, wakes early on active view)

    Note over Q, API: 3. GUARDRAILS (Restarts and Shared-IP 429 Safety Net)
    alt Steam restarted while bucket is empty
        H->>B: Reserve 1 token
        B-->>H: Deferred wait time (no HTTP request sent)
        H-->>Q: Deferred response
        Q->>Q: Re-queue cleanly without errors and sleep until refill
    else External 429 or 503 from provider
        API-->>H: HTTP 429 or 503 with optional Retry-After
        H->>B: Empty bucket and lock until Retry-After expires
        H-->>Q: Rate limit pause
        Q->>Q: Pause stream, then probe 1 game when Retry-After expires
    end
```

### Built-in Streams in Practice

| Stream | `M.delay` | `M.quota` | Derived `steadyInterval` | Why these numbers? |
| :--- | :--- | :--- | :--- | :--- |
| **`hltb`** (`api.augmentedsteam.com`) | `2000ms` | `{ requests = 180, windowSeconds = 3600, burst = 60 }` | `ceil(3600 / 120) = 30s` | Augmented Steam caps each IP at 200 req/hr (shared with its browser extension). Targeting 180/hr leaves 20 req/hr of headroom, 60 burst clears typical collections in ~2 min, and 30s steady syncs large libraries continuously (`60 + 120 = 180`). Non-Steam shortcuts skip Augmented Steam and spend zero tokens. |
| **`sh`** (`steamhunters.com`) | `500ms` | *(omitted — uncapped)* | N/A | Uses simple `500ms` pacing with standard `429`/`503` `Retry-After` recovery. |

* **Single Clock Source of Truth:** The frontend never runs its own duplicate quota clock. Lua calculates every wait duration (`next_delay_ms`, `is_paced`, `steady_seconds`), eliminating clock-drift bugs.
* **Counting Every Hit:** Tokens are spent *before* sending HTTP, so `404`s, empty responses, and transient errors are always counted accurately against the provider's budget.
* **Zombie Killers & Timer Cleanup:** Every `await` checks `if (this.isDismounted) break;`, and `dismount()` cancels all active worker, recovery, and save timers (`activeSleeps`, `saveTimers`) and flushes pending saves cleanly.

## 3. Streams, Fallbacks & Derived Metrics

Sortium keeps its caching, queuing, and UI completely **stream-agnostic**. All provider-specific logic lives under `backend/streams/`:

* **Directory Convention:**
  * **Shared plumbing:** `registry.lua`, `http.lua`, `quota.lua`.
  * **Simple streams:** One entry file `backend/streams/<id>.lua` (e.g., `steam.lua`, `sh.lua`, `calc.lua`).
  * **Complex streams:** One entry file `backend/streams/<id>.lua` plus private helpers under `backend/streams/<id>/` (e.g., `hltb.lua` with `hltb/direct.lua` and `hltb/match.lua`). The frontend only ever sees the single entry registered in `registry.lua`.
* **Hybrid HLTB Fallback (`hltb.lua`, `hltb/direct.lua`, `hltb/match.lua`):** Steam AppIDs query Augmented Steam first. Non-Steam shortcuts (`supportsNonSteam = true`) skip Augmented Steam entirely, while Steam titles returning `404` or empty `hltb` data fall back to direct HowLongToBeat search using an honest `Sortium-Plugin` `User-Agent`, title sanitization, and fuzzy match validation. Both sources compute `all_styles` as the plain average of `{ story, extras, complete }` (falling back to HLTB's `comp_all` only if all three are missing) so metrics sort on the same scale. `429`/`503` responses never spill onto HLTB search, and bot-challenge or discovery failures return `non_network = true` and trip an isolated 30-minute discovery cooldown without interrupting Augmented Steam lookups or triggering offline backoff.
* **Non-Steam Shortcut Filtering:** Streams without `supportsNonSteam` (like `sh.lua`) mark non-Steam shortcuts (`appId >= 2^31`) as in-memory `ERROR_CACHE` without disk writes or network calls.
* **Derived Streams (`calc.lua`):** Streams marked `derived = true` perform no network requests or cache writes. Each metric declares a `sourceStream` (e.g., `hltb` or `sh`) so the frontend automatically loads the backing stream and computes values locally from Steam playtime, `window.appAchievementProgressCache`, and cached source data.

## 4. Adding Your Own Stream (Authoring Template)

To add a new data source, create `backend/streams/<id>.lua` and add it to the list in `backend/streams/registry.lua`. Settings toggles, dropdown entries, collapsible details panels, and token-bucket pacing are wired automatically via `GetAvailableStreams`.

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
		description = "Optional explanation shown in Settings.",
		sourceStream = nil,                       -- Required only when M.derived = true
	},
}

-- Optional fields
M.tag = "EX"                                      -- Short dropdown prefix ([EX] ...)
M.delay = 1000                                    -- Minimum ms between fetches (default: 500)
M.quota = { requests = 120, windowSeconds = 3600, burst = 40 } -- Omit if the API has no strict window quota
M.description = "Optional overview shown in the collapsible Settings details panel."
M.detailsLabel = "Show sync & source details"     -- Optional toggle button label (default: "Show details")
M.native = false                                  -- True only for Steam's built-in sorts
M.derived = false                                 -- True for frontend-only computed metrics (no M.fetch)
M.defaultEnabled = true                           -- Set false for opt-in/experimental streams
M.supportsNonSteam = false                        -- True if M.fetch resolves non-Steam titles via context.display_name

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

**Tuning tips for a new quota-limited stream:**
* Set `requests` slightly below the API's true limit to leave room for shared IP traffic.
* Pick `burst` for a comfortable single-collection size; check your resulting `steadyInterval = ceil(windowSeconds / (requests - burst))`.
* If your stream has complex helper logic (matching, scraping, fallbacks), keep `backend/streams/<id>.lua` slim and place private helpers under `backend/streams/<id>/`.
