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

    Note over Q, LFetch: 2. WORKER LOOP (Throttled)
    loop Every delayMs (e.g., 2000ms for HLTB, 500ms for SH)
        Q->>Q: Pop 1 AppID (LIFO)
        Q->>IPC: FetchStreamData(streamId, appId, displayName)
        IPC->>LFetch: HTTP Request (Augmented Steam / Direct HLTB / Steam Hunters)

        alt 200 OK
            LFetch-->>Q: Success Data
            Q->>Q: Update MemCache (State: CACHED)
            Q->>Q: Add to pendingSaves batch
        else 429 / 503 Rate Limited
            LFetch-->>Q: Rate Limit + optional Retry-After
            Q->>Q: Push ID back to LIFO. Trigger Recovery Loop (Retry-After or 300s).
        else 404 / 500 (Fail Count >= 3)
            LFetch-->>Q: Error Status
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

* **Hybrid HLTB Fallback (`hltb.lua`, `hltb_direct.lua`, `hltb_match.lua`):** Steam AppIDs query Augmented Steam (`api.augmentedsteam.com`) first. Non-Steam shortcuts (`supportsNonSteam = true`) and Steam titles missing from Augmented Steam automatically fall back to direct HowLongToBeat search with title sanitization and strict match validation; `429`/`503` responses never bypass rate-limit recovery.
* **Non-Steam Shortcut Filtering:** Streams without `supportsNonSteam` (such as `sh.lua`, which keys on Steam AppID) mark non-Steam shortcuts (`appId >= 2^31`) as in-memory `ERROR_CACHE` without disk writes or network calls.
* **Derived Streams (`calc.lua`):** Streams marked `derived = true` perform no network requests or cache writes of their own. Each metric declares a `sourceStream` (e.g., `hltb` or `sh`) so the frontend automatically loads/queues the underlying stream and computes metrics from Steam playtime, `window.appAchievementProgressCache`, and cached source data.

## 3. Queue & Worker Pipeline

The worker loop manages external API limits without breaking the UX.

* **LIFO/FIFO Split:**
  * *Missing data* goes into a High Priority LIFO array (Last-In, First-Out). As the user scrolls down their library, the *newest* visible games are fetched immediately.
  * *Soft-expired data* goes into a Low Priority FIFO array (First-In, First-Out). These update silently in the background.
* **Dynamic Throttling:** Streams define their own `delay` (e.g., HLTB uses `2000ms`, Steam Hunters uses `500ms`).
* **Rate-Limit Recovery:** If an API returns `429` or `503`, `http.lua` forwards any numeric `Retry-After` header. The worker halts, pushes the AppID back to the front of the queue, sleeps for `Retry-After` (defaulting to `300s` when absent), and probes a single ID before resuming.
* **Zombie Killers:** Every `await` checks `if (this.isDismounted) break;`. If the plugin dismounts during a rate-limit sleep, the worker safely exits and flushes pending saves instead of mutating dead React states.
