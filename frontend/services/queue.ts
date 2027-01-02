import { callable } from '@steambrew/client';
import { getSettings, getAvailableStreams } from './settings';
import { logger } from './logger';

const getCacheBatch = callable<[{ args_json: string }], string>('GetCacheBatch');
const appendToCache = callable<[{ args_json: string }], string>('AppendToCache');
const fetchStreamData = callable<[{ args_json: string }], string>('FetchStreamData');

const GAME_APP_TYPE = 0x1; // Steam k_EAppType_Game
const SHORTCUT_APP_TYPE = 0x40000000; // Steam k_EAppType_Shortcut (1073741824)
const PLAYABLE_APP_TYPE_MASK = GAME_APP_TYPE | SHORTCUT_APP_TYPE;
const SHORTCUT_APP_ID_MIN = 0x80000000; // Non-Steam shortcuts use crc32 | 0x80000000

function getAppOverview(appId: number): any {
	if (typeof appStore === 'undefined') return null;
	return appStore.GetAppOverviewByAppID?.(appId) ?? appStore.m_mapApps?.get?.(appId) ?? null;
}

/**
 * Returns whether an AppID represents a playable game or non-Steam shortcut, skipping tools, soundtracks, videos, and DLC.
 */
export function isPlayableGameApp(appId: number, overview?: any): boolean {
	if (appId >= SHORTCUT_APP_ID_MIN) return true;
	const ov = overview ?? getAppOverview(appId);
	if (typeof ov?.app_type !== 'number') return true;
	return (ov.app_type & PLAYABLE_APP_TYPE_MASK) !== 0;
}

function isNonSteamApp(appId: number): boolean {
	if (appId <= 0 || appId >= SHORTCUT_APP_ID_MIN) return true;
	const overview = getAppOverview(appId);
	return typeof overview?.app_type === 'number' && (overview.app_type & SHORTCUT_APP_TYPE) !== 0;
}

function buildFetchPayload(streamId: string, appId: string, isBackground = false): Record<string, any> {
	const numericId = Number(appId);
	const overview = getAppOverview(numericId);
	const payload: Record<string, any> = {
		stream_id: streamId,
		app_id: appId,
		is_non_steam: isNonSteamApp(numericId),
	};
	if (isBackground) {
		payload.background = true;
	}
	if (typeof overview?.display_name === 'string' && overview.display_name.length > 0) {
		payload.display_name = overview.display_name;
	}
	return payload;
}

function hasValidMetricData(data: any): boolean {
	if (!data || typeof data !== 'object') return false;
	return Object.values(data).some((v) => typeof v === 'number' && v > 0);
}

function mergeMetricData(existingData: any, incomingData: any): any {
	if (!hasValidMetricData(existingData)) return incomingData;
	if (!incomingData || typeof incomingData !== 'object') return existingData;

	const merged: Record<string, any> = { ...incomingData };
	for (const [key, oldVal] of Object.entries(existingData)) {
		const newVal = merged[key];
		if (typeof oldVal === 'number' && oldVal > 0 && (typeof newVal !== 'number' || newVal <= 0)) {
			merged[key] = oldVal;
		}
	}
	return merged;
}

/**
 * Represents the current lifecycle state of a game's metric data within the memory cache.
 */
export type AppState = 'MISSING' | 'BATCHING' | 'QUEUED' | 'FETCHING' | 'CACHED' | 'ERROR_CACHE';

/**
 * An individual memory cache record for a specific game and data stream.
 * Tracks the data payload, staleness, and failure counts.
 */
export interface CacheEntry {
	state: AppState;
	data: any;
	fetchedAt: number;
	failCount: number;
}

/**
 * Summary of a full library sync operation across one or more data streams.
 */
export interface LibrarySyncReport {
	totalGames: number;
	totalQueued: number;
	totalPending: number;
	streamResults: Record<string, { queued: number; pending: number }>;
}

/**
 * Real-time progress snapshot of active queue processing across streams.
 */
export interface SyncProgressReport {
	isRunning: boolean;
	isRateLimited: boolean;
	isPaced?: boolean;
	steadySeconds?: number;
	retryAfterSeconds?: number;
	totalPending: number;
	totalInitial: number;
	streamProgress: Record<
		string,
		{
			pending: number;
			initial: number;
			isRateLimited: boolean;
			isPaced?: boolean;
			steadySeconds?: number;
			retryAfterSeconds?: number;
		}
	>;
}

class QueueService {
	private cache: Record<string, Record<string, CacheEntry>> = {};

	private highPriority: Record<string, string[]> = {};
	private lowPriority: Record<string, string[]> = {};
	private promotableLow: Record<string, Set<string>> = {};
	private softRefreshing: Record<string, Set<string>> = {};

	private isRateLimited: Record<string, boolean> = {};
	private rateLimitUntil: Record<string, number> = {};
	private isPaced: Record<string, boolean> = {};
	private steadySeconds: Record<string, number> = {};
	private processingStreams: Set<string> = new Set();
	private recoveringStreams: Set<string> = new Set();

	private pendingSaves: Record<string, Record<string, any>> = {};
	private saveTimers: Record<string, any> = {};
	private activeSleeps: Record<string, { timer: any; wake: () => void; wakeOnHighPriority: boolean }> = {};

	private listeners: Set<() => void> = new Set();
	private revision = 0;
	private cacheGeneration = 0;
	private isDismounted = false;

	private isFetchableStream(streamId: string): boolean {
		const stream = getAvailableStreams().find((s) => s.id === streamId);
		return !stream?.native && !stream?.derived;
	}

	private supportsNonSteam(streamId: string): boolean {
		const stream = getAvailableStreams().find((s) => s.id === streamId);
		return Boolean(stream?.supportsNonSteam);
	}

	private getDelay(streamId: string): number {
		const stream = getAvailableStreams().find((s) => s.id === streamId);
		return stream?.delay || 2000;
	}

	/**
	 * Returns a monotonically increasing revision counter incremented whenever cache or queue state changes.
	 */
	public getRevision(): number {
		return this.revision;
	}

	/**
	 * Subscribes a listener callback invoked whenever cache or queue state changes.
	 * Consumes a zero-argument callback and returns an unsubscribe function.
	 */
	public subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	private notify() {
		this.revision += 1;
		this.listeners.forEach((fn) => fn());
	}

	private sleepStream(streamId: string, ms: number, wakeOnHighPriority = false): Promise<void> {
		this.cancelSleep(streamId);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				delete this.activeSleeps[streamId];
				resolve();
			}, ms);
			this.activeSleeps[streamId] = {
				timer,
				wakeOnHighPriority,
				wake: () => {
					clearTimeout(timer);
					delete this.activeSleeps[streamId];
					resolve();
				},
			};
		});
	}

	private cancelSleep(streamId: string, onlyIfBackground = false) {
		const active = this.activeSleeps[streamId];
		if (!active) return;
		if (onlyIfBackground && !active.wakeOnHighPriority) return;
		active.wake();
	}

	/**
	 * Marks the singleton queue service active on plugin mount so remounts in the same context can resume workers.
	 */
	public mount() {
		this.isDismounted = false;
	}

	/**
	 * Stops background workers, cancels active timers, clears listeners, and flushes any buffered cache writes on plugin dismount.
	 */
	public dismount() {
		this.isDismounted = true;
		this.listeners.clear();
		for (const streamId of Object.keys(this.activeSleeps)) {
			this.cancelSleep(streamId);
		}
		for (const streamId of Object.keys(this.saveTimers)) {
			if (this.saveTimers[streamId]) {
				clearTimeout(this.saveTimers[streamId]);
				this.saveTimers[streamId] = null;
			}
		}
		for (const streamId of Object.keys(this.pendingSaves)) {
			void this.flushSaves(streamId);
		}
	}

	/**
	 * Returns the rate limit status for a given stream ('RATE_LIMITED' or 'HEALTHY').
	 */
	public getStreamState(streamId: string): string {
		return this.isRateLimited[streamId] ? 'RATE_LIMITED' : 'HEALTHY';
	}

	/**
	 * Returns whether the given stream is currently pacing requests at its steady token-bucket cadence.
	 */
	public isStreamPaced(streamId: string): boolean {
		return Boolean(this.isPaced[streamId]);
	}

	/**
	 * Returns the steady-state interval in seconds for a quota-paced stream, or 0 if uncapped.
	 */
	public getStreamSteadySeconds(streamId: string): number {
		if (this.steadySeconds[streamId]) return this.steadySeconds[streamId]!;
		const stream = getAvailableStreams().find((s) => s.id === streamId);
		return stream?.quota?.steadySeconds || 0;
	}

	/**
	 * Returns the remaining rate limit cooldown in seconds for a stream, or 0 if healthy.
	 */
	public getRateLimitRemaining(streamId: string): number {
		const until = this.rateLimitUntil[streamId];
		if (!until) return 0;
		const now = Math.floor(Date.now() / 1000);
		return Math.max(0, until - now);
	}

	/**
	 * Returns the cache lifecycle state for a specific game within a stream.
	 */
	public getEntryState(streamId: string, appId: number): AppState {
		return this.cache[streamId]?.[appId.toString()]?.state || 'MISSING';
	}

	private getEntry(streamId: string, appId: string): CacheEntry {
		if (!this.cache[streamId]) this.cache[streamId] = {};
		if (!this.cache[streamId][appId]) {
			this.cache[streamId][appId] = { state: 'MISSING', data: null, fetchedAt: 0, failCount: 0 };
		}
		return this.cache[streamId][appId];
	}

	/**
	 * Returns cached data for a game if its state is CACHED, or null otherwise.
	 */
	public getCachedData(streamId: string, appId: number): any {
		const entry = this.cache[streamId]?.[appId.toString()];
		return entry?.state === 'CACHED' ? entry.data : null;
	}

	/**
	 * Checks whether a game has a resolved cache entry (either valid data or error cache).
	 */
	public hasCacheEntry(streamId: string, appId: number): boolean {
		const state = this.cache[streamId]?.[appId.toString()]?.state;
		return state === 'CACHED' || state === 'ERROR_CACHE';
	}

	/**
	 * Clears in-memory cache, queues, timers, and transient stream states while invalidating any in-flight fetches.
	 */
	public clearMemoryCache(): void {
		this.cacheGeneration += 1;
		for (const streamId of Object.keys(this.activeSleeps)) {
			this.cancelSleep(streamId);
		}
		for (const timer of Object.values(this.saveTimers)) {
			if (timer) clearTimeout(timer);
		}
		this.saveTimers = {};
		this.pendingSaves = {};
		this.highPriority = {};
		this.lowPriority = {};
		this.promotableLow = {};
		this.softRefreshing = {};
		this.isRateLimited = {};
		this.rateLimitUntil = {};
		this.isPaced = {};
		this.syncTotals = {};
		this.cache = {};
		this.notify();
	}

	private batchSave(streamId: string, appId: string, payload: any) {
		if (!this.pendingSaves[streamId]) this.pendingSaves[streamId] = {};
		this.pendingSaves[streamId][appId] = payload;

		if (Object.keys(this.pendingSaves[streamId]).length >= 100) {
			this.flushSaves(streamId);
		} else if (!this.saveTimers[streamId]) {
			this.saveTimers[streamId] = setTimeout(() => this.flushSaves(streamId), 1000);
		}
	}

	private async flushSaves(streamId: string) {
		if (this.saveTimers[streamId]) {
			clearTimeout(this.saveTimers[streamId]);
			this.saveTimers[streamId] = null;
		}
		const dataToSave = this.pendingSaves[streamId];
		if (!dataToSave || Object.keys(dataToSave).length === 0) return;

		this.pendingSaves[streamId] = {};

		try {
			const payload = { stream_id: streamId, new_data: dataToSave };
			await appendToCache({ args_json: JSON.stringify(payload) });
		} catch (e) {
			logger.error(`QueueService [${streamId}]: Failed to flush saves to Lua`, e);
		}
	}

	/**
	 * Enqueues an array of AppIDs for batch loading and background fetching for a stream.
	 * Pass { background: true } for full-library syncs so they pace steadily without draining interactive burst tokens.
	 * Returns the count of newly queued games and total games evaluated.
	 */
	public async enqueue(
		appIds: number[],
		streamOrMetric: string,
		opts?: { background?: boolean },
	): Promise<{ queued: number; total: number }> {
		const streamId = streamOrMetric.includes('_') ? streamOrMetric.split('_')[0] || '' : streamOrMetric;
		if (!this.isFetchableStream(streamId)) {
			return { queued: 0, total: appIds.length };
		}
		const isBackground = opts?.background === true;
		const defaultPriorityHigh = !isBackground;
		const generation = this.cacheGeneration;
		const stringIds = appIds.map(String);

		if (!this.highPriority[streamId]) this.highPriority[streamId] = [];
		if (!this.lowPriority[streamId]) this.lowPriority[streamId] = [];

		let queuedCount = 0;
		let stateChanged = false;
		const toBatchLoad: string[] = [];
		const settings = getSettings();
		const allowNonSteam = this.supportsNonSteam(streamId);
		const now = Math.floor(Date.now() / 1000);
		const softLimit = (settings.softCacheDays || 30) * 24 * 60 * 60;
		const hardLimit = (settings.hardCacheDays || 120) * 24 * 60 * 60;

		for (const id of stringIds) {
			const entry = this.getEntry(streamId, id);

			// Skip AppID-only streams for non-Steam shortcuts without persisting to disk or burning API rate limits.
			if (!allowNonSteam && isNonSteamApp(Number(id))) {
				if (entry.state !== 'ERROR_CACHE') {
					entry.state = 'ERROR_CACHE';
					entry.data = null;
					entry.fetchedAt = now;
					entry.failCount = 0;
					stateChanged = true;
				}
				continue;
			}

			// Promote background-queued missing/hard-expired items into highPriority when an active view needs them now.
			// Soft-expired refreshes and transient retries are intentionally excluded from promotableLow so they never burn burst tokens.
			if (entry.state === 'QUEUED' && defaultPriorityHigh && this.promotableLow[streamId]?.has(id)) {
				this.pushToQueue(streamId, id, true);
				stateChanged = true;
				continue;
			}

			// State Lock: Drop duplicate requests (including already-queued silent soft refreshes).
			if (
				entry.state === 'QUEUED' ||
				entry.state === 'FETCHING' ||
				entry.state === 'BATCHING' ||
				this.softRefreshing[streamId]?.has(id)
			) {
				continue;
			}

			const age = entry.fetchedAt ? now - entry.fetchedAt : Infinity;

			if (entry.fetchedAt === 0 && entry.state !== 'ERROR_CACHE') {
				entry.state = 'BATCHING';
				toBatchLoad.push(id);
			} else {
				if (entry.state === 'ERROR_CACHE') {
					if (age > 24 * 60 * 60) {
						this.pushToQueue(streamId, id, defaultPriorityHigh, isBackground);
						queuedCount++;
					}
				} else if (age > hardLimit) {
					this.pushToQueue(streamId, id, defaultPriorityHigh, isBackground);
					queuedCount++;
				} else if (age > softLimit) {
					this.pushToQueue(streamId, id, false, false, true);
					queuedCount++;
				}
			}
		}

		// Paginated IPC Load
		for (let i = 0; i < toBatchLoad.length; i += 100) {
			if (this.cacheGeneration !== generation || this.isDismounted) {
				return { queued: queuedCount, total: stringIds.length };
			}
			const batch = toBatchLoad.slice(i, i + 100);
			try {
				const payload = { stream_id: streamId, app_ids: batch };
				const raw = await getCacheBatch({ args_json: JSON.stringify(payload) });
				if (this.cacheGeneration !== generation || this.isDismounted) {
					return { queued: queuedCount, total: stringIds.length };
				}
				const res = JSON.parse(raw);

				if (res.success && res.data) {
					for (const id of batch) {
						const diskEntry = res.data[id];
						const memEntry = this.getEntry(streamId, id);

						if (diskEntry) {
							memEntry.data = diskEntry.data;
							memEntry.fetchedAt = diskEntry.fetchedAt || 0;
							memEntry.state = diskEntry.error ? 'ERROR_CACHE' : 'CACHED';
							memEntry.failCount = 0;

							const age = now - memEntry.fetchedAt;
							const limit = memEntry.state === 'ERROR_CACHE' ? 24 * 60 * 60 : hardLimit;

							if (age > limit) {
								this.pushToQueue(streamId, id, defaultPriorityHigh, isBackground);
								queuedCount++;
							} else if (memEntry.state === 'CACHED' && age > softLimit) {
								this.pushToQueue(streamId, id, false, false, true);
								queuedCount++;
							}
						} else {
							this.pushToQueue(streamId, id, defaultPriorityHigh, isBackground);
							queuedCount++;
						}
					}
				} else {
					for (const id of batch) {
						this.pushToQueue(streamId, id, defaultPriorityHigh, isBackground);
						queuedCount++;
					}
				}
			} catch (e) {
				if (this.cacheGeneration !== generation || this.isDismounted) {
					return { queued: queuedCount, total: stringIds.length };
				}
				logger.error(`QueueService [${streamId}]: GetCacheBatch failed`, e);
				for (const id of batch) {
					this.pushToQueue(streamId, id, defaultPriorityHigh, isBackground);
					queuedCount++;
				}
			}
		}

		if (queuedCount > 0) {
			this.syncTotals[streamId] = Math.max(this.syncTotals[streamId] || 0, this.getPendingCount(streamId));
		}
		if (stateChanged || toBatchLoad.length > 0 || queuedCount > 0) {
			this.notify();
		}
		if (defaultPriorityHigh && this.highPriority[streamId]!.length > 0) {
			this.cancelSleep(streamId, true);
		}
		if (this.getPendingCount(streamId) > 0 && !this.isRateLimited[streamId]) {
			this.startProcessing(streamId);
		}

		return { queued: queuedCount, total: stringIds.length };
	}

	private pushToQueue(streamId: string, appId: string, isHigh: boolean, promotable = false, isSoftRefresh = false) {
		const entry = this.getEntry(streamId, appId);
		const alreadyQueued = entry.state === 'QUEUED' || Boolean(this.softRefreshing[streamId]?.has(appId));

		if (!this.highPriority[streamId]) this.highPriority[streamId] = [];
		if (!this.lowPriority[streamId]) this.lowPriority[streamId] = [];
		if (!this.promotableLow[streamId]) this.promotableLow[streamId] = new Set();
		if (!this.softRefreshing[streamId]) this.softRefreshing[streamId] = new Set();

		// Only deduplicate array membership when moving an already-queued item; keeps bulk enqueue O(N) instead of O(N^2).
		if (alreadyQueued) {
			this.highPriority[streamId] = this.highPriority[streamId]!.filter((id) => id !== appId);
			this.lowPriority[streamId] = this.lowPriority[streamId]!.filter((id) => id !== appId);
		}

		if (isHigh) {
			entry.state = 'QUEUED';
			this.promotableLow[streamId]!.delete(appId);
			this.softRefreshing[streamId]!.delete(appId);
			this.highPriority[streamId]!.push(appId);
		} else {
			if (isSoftRefresh) {
				// Keep entry.state = 'CACHED' so valid displayed metrics stay visible while refreshing quietly in lowPriority.
				this.softRefreshing[streamId]!.add(appId);
				this.promotableLow[streamId]!.delete(appId);
			} else {
				entry.state = 'QUEUED';
				this.softRefreshing[streamId]!.delete(appId);
				if (promotable) {
					this.promotableLow[streamId]!.add(appId);
				} else {
					this.promotableLow[streamId]!.delete(appId);
				}
			}
			this.lowPriority[streamId]!.push(appId);
		}
	}

	private recordFetchSuccess(streamId: string, appId: string, entry: CacheEntry, incomingData: any) {
		this.promotableLow[streamId]?.delete(appId);
		this.softRefreshing[streamId]?.delete(appId);
		entry.state = 'CACHED';
		entry.data = mergeMetricData(entry.data, incomingData);
		entry.fetchedAt = Math.floor(Date.now() / 1000);
		entry.failCount = 0;
		this.batchSave(streamId, appId, { data: entry.data, fetchedAt: entry.fetchedAt, error: false });
	}

	private recordFetchFailure(streamId: string, appId: string, entry: CacheEntry) {
		this.promotableLow[streamId]?.delete(appId);
		const isSoft = Boolean(this.softRefreshing[streamId]?.has(appId));
		entry.failCount += 1;
		if (entry.failCount >= 3) {
			this.softRefreshing[streamId]?.delete(appId);
			const now = Math.floor(Date.now() / 1000);
			// Preserve previously cached positive metrics instead of clobbering them on transient refresh errors.
			if (hasValidMetricData(entry.data) || isSoft) {
				entry.state = 'CACHED';
				entry.fetchedAt = now;
				entry.failCount = 0;
				this.batchSave(streamId, appId, { data: entry.data, fetchedAt: now, error: false });
			} else {
				entry.state = 'ERROR_CACHE';
				entry.data = null;
				entry.fetchedAt = now;
				entry.failCount = 0;
				this.batchSave(streamId, appId, { data: null, fetchedAt: now, error: true });
			}
		} else {
			if (!isSoft) {
				entry.state = 'QUEUED';
			}
			this.lowPriority[streamId]!.push(appId);
		}
	}

	private requeueFront(streamId: string, appId: string, entry: CacheEntry, isBackground: boolean, isSoft: boolean) {
		if (!isSoft) {
			entry.state = 'QUEUED';
		}
		if (isBackground) {
			this.lowPriority[streamId]!.unshift(appId);
		} else {
			this.highPriority[streamId]!.push(appId);
		}
	}

	private async startProcessing(streamId: string) {
		if (this.processingStreams.has(streamId) || this.recoveringStreams.has(streamId) || this.isRateLimited[streamId]) return;
		this.processingStreams.add(streamId);

		if (!this.highPriority[streamId]) this.highPriority[streamId] = [];
		if (!this.lowPriority[streamId]) this.lowPriority[streamId] = [];

		let networkRetries = 0;

		while ((this.highPriority[streamId]?.length || 0) > 0 || (this.lowPriority[streamId]?.length || 0) > 0) {
			if (this.isDismounted) break;

			const generation = this.cacheGeneration;
			let appId: string | undefined;
			let isBackground = false;
			if ((this.highPriority[streamId]?.length || 0) > 0) {
				appId = this.highPriority[streamId]!.pop();
			} else if ((this.lowPriority[streamId]?.length || 0) > 0) {
				appId = this.lowPriority[streamId]!.shift();
				isBackground = true;
			}

			if (!appId) continue;

			const entry = this.getEntry(streamId, appId);
			const isSoft = Boolean(this.softRefreshing[streamId]?.has(appId));
			if (!isSoft) {
				entry.state = 'FETCHING';
			}
			let delayMs = this.getDelay(streamId);

			try {
				const payload = buildFetchPayload(streamId, appId, isBackground);
				const raw = await fetchStreamData({ args_json: JSON.stringify(payload) });
				if (this.isDismounted || this.cacheGeneration !== generation) break;

				const res = JSON.parse(raw);

				const backendDelay = Number(res?.result?.next_delay_ms);
				if (backendDelay > 0) {
					delayMs = Math.max(delayMs, backendDelay);
				}
				if (typeof res?.result?.steady_seconds === 'number' && res.result.steady_seconds > 0) {
					this.steadySeconds[streamId] = res.result.steady_seconds;
				}
				if (typeof res?.result?.is_paced === 'boolean') {
					this.isPaced[streamId] = res.result.is_paced;
				}

				if (res.success && res.result?.deferred) {
					this.requeueFront(streamId, appId, entry, isBackground, isSoft);
					this.notify();
					await this.sleepStream(streamId, delayMs, false);
					if (this.isDismounted || this.cacheGeneration !== generation) break;
					continue;
				}

				if (res.success && res.result && !res.result.error) {
					networkRetries = 0;
					this.recordFetchSuccess(streamId, appId, entry, res.result.data);
				} else {
					const status = Number(res?.result?.status) || 0;

					if ((status === 429 || status === 503) && !res?.result?.isolated_rate_limit) {
						networkRetries = 0;
						this.requeueFront(streamId, appId, entry, isBackground, isSoft);
						this.isRateLimited[streamId] = true;
						this.isPaced[streamId] = false;
						const serverRetry = Number(res?.result?.retry_after);
						const retrySeconds = (serverRetry && serverRetry > 0) ? serverRetry : 300;
						this.rateLimitUntil[streamId] = Math.floor(Date.now() / 1000) + retrySeconds;
						logger.warn(`QueueService [${streamId}]: Rate limited. Server requested ${retrySeconds}s backoff.`);
						this.notify();
						this.startRecoveryLoop(streamId, retrySeconds);
						break;
					} else if (status === 0 && !res?.result?.non_network) {
						// Do not poison 24h ERROR_CACHE during a local network outage; requeue and back off until connectivity returns.
						networkRetries += 1;
						this.requeueFront(streamId, appId, entry, isBackground, isSoft);
						this.notify();
						const backoffMs = Math.min(delayMs * Math.pow(2, networkRetries), 300_000);
						await this.sleepStream(streamId, backoffMs, false);
						if (this.isDismounted || this.cacheGeneration !== generation) break;
						continue;
					} else {
						networkRetries = 0;
						this.recordFetchFailure(streamId, appId, entry);
					}
				}
			} catch (error) {
				if (this.isDismounted || this.cacheGeneration !== generation) break;
				networkRetries += 1;
				this.requeueFront(streamId, appId, entry, isBackground, isSoft);
				this.notify();
				const backoffMs = Math.min(delayMs * Math.pow(2, networkRetries), 300_000);
				await this.sleepStream(streamId, backoffMs, false);
				if (this.isDismounted || this.cacheGeneration !== generation) break;
				continue;
			}

			this.notify();

			await this.sleepStream(streamId, delayMs, isBackground);
			if (this.isDismounted || this.cacheGeneration !== generation) break;
		}

		this.processingStreams.delete(streamId);
		if (this.getPendingCount(streamId) === 0 && this.isPaced[streamId]) {
			this.isPaced[streamId] = false;
			this.notify();
		} else if (!this.isDismounted && !this.isRateLimited[streamId] && this.getPendingCount(streamId) > 0) {
			// Restart if new items were enqueued after clearMemoryCache() while an aborted fetch was still unwinding.
			void this.startProcessing(streamId);
		}
	}

	private async startRecoveryLoop(streamId: string, initialRetrySeconds?: number) {
		if (this.recoveringStreams.has(streamId)) return;
		this.recoveringStreams.add(streamId);

		let sleepTime = initialRetrySeconds || 300;
		if (!this.highPriority[streamId]) this.highPriority[streamId] = [];
		if (!this.lowPriority[streamId]) this.lowPriority[streamId] = [];

		while (this.isRateLimited[streamId]) {
			if (this.isDismounted) break;

			const generation = this.cacheGeneration;
			const now = Math.floor(Date.now() / 1000);
			const target = this.rateLimitUntil[streamId] || (now + sleepTime);
			const remainingWait = Math.max(1, target - now);

			await this.sleepStream(streamId, remainingWait * 1000, false);
			if (this.isDismounted || this.cacheGeneration !== generation) break;

			if ((this.highPriority[streamId]?.length || 0) === 0 && (this.lowPriority[streamId]?.length || 0) === 0) {
				this.isRateLimited[streamId] = false;
				delete this.rateLimitUntil[streamId];
				this.notify();
				break;
			}

			let appId: string | undefined;
			let isBackground = false;
			if ((this.highPriority[streamId]?.length || 0) > 0) {
				appId = this.highPriority[streamId]!.pop();
			} else {
				appId = this.lowPriority[streamId]!.shift();
				isBackground = true;
			}
			if (!appId) continue;

			const entry = this.getEntry(streamId, appId);
			const isSoft = Boolean(this.softRefreshing[streamId]?.has(appId));
			if (!isSoft) {
				entry.state = 'FETCHING';
			}

			try {
				const payload = buildFetchPayload(streamId, appId, isBackground);
				const raw = await fetchStreamData({ args_json: JSON.stringify(payload) });
				if (this.isDismounted || this.cacheGeneration !== generation) break;

				const res = JSON.parse(raw);

				if (res.success && res.result?.deferred) {
					this.requeueFront(streamId, appId, entry, isBackground, isSoft);
					const deferSeconds = Math.max(1, Math.ceil((Number(res.result.next_delay_ms) || 1000) / 1000));
					this.rateLimitUntil[streamId] = Math.floor(Date.now() / 1000) + deferSeconds;
					this.notify();
					continue;
				}

				if (res.success && res.result && !res.result.error) {
					this.recordFetchSuccess(streamId, appId, entry, res.result.data);

					if (typeof res.result.steady_seconds === 'number' && res.result.steady_seconds > 0) {
						this.steadySeconds[streamId] = res.result.steady_seconds;
					}
					if (typeof res.result.is_paced === 'boolean') {
						this.isPaced[streamId] = res.result.is_paced;
					}
					this.isRateLimited[streamId] = false;
					delete this.rateLimitUntil[streamId];
					this.notify();

					const resumeDelay = Math.max(this.getDelay(streamId), Number(res.result.next_delay_ms) || 0);
					await this.sleepStream(streamId, resumeDelay, false);
					if (this.isDismounted || this.cacheGeneration !== generation) break;
					this.recoveringStreams.delete(streamId);
					this.startProcessing(streamId);
					return;
				} else {
					const status = Number(res?.result?.status) || 0;
					if (
						((status === 429 || status === 503) && !res?.result?.isolated_rate_limit) ||
						(status === 0 && !res?.result?.non_network)
					) {
						this.requeueFront(streamId, appId, entry, isBackground, isSoft);
						const serverRetry = Number(res?.result?.retry_after);
						sleepTime = (serverRetry && serverRetry > 0) ? serverRetry : Math.min(sleepTime * 2, 1800);
						this.rateLimitUntil[streamId] = Math.floor(Date.now() / 1000) + sleepTime;
						logger.warn(`QueueService [${streamId}]: Still unavailable during recovery (status=${status}). Sleeping ${sleepTime}s.`);
						this.notify();
					} else {
						this.recordFetchFailure(streamId, appId, entry);
						this.isRateLimited[streamId] = false;
						delete this.rateLimitUntil[streamId];
						this.notify();
						this.recoveringStreams.delete(streamId);
						this.startProcessing(streamId);
						return;
					}
				}
			} catch (e) {
				if (this.isDismounted || this.cacheGeneration !== generation) break;
				this.requeueFront(streamId, appId, entry, isBackground, isSoft);
				sleepTime = Math.min(sleepTime * 2, 1800);
				this.rateLimitUntil[streamId] = Math.floor(Date.now() / 1000) + sleepTime;
				this.notify();
			}
		}

		this.recoveringStreams.delete(streamId);
		if (!this.isDismounted && !this.isRateLimited[streamId] && this.getPendingCount(streamId) > 0) {
			void this.startProcessing(streamId);
		}
	}

	/**
	 * Returns the total count of items pending in high and low priority queues for a stream.
	 */
	public getPendingCount(streamId: string): number {
		const high = this.highPriority[streamId]?.length || 0;
		const low = this.lowPriority[streamId]?.length || 0;
		return high + low;
	}

	private syncTotals: Record<string, number> = {};

	/**
	 * Compiles real-time sync progress across requested streams, comparing pending against initial counts.
	 */
	public getSyncProgress(streamIds: string[]): SyncProgressReport {
		let totalPending = 0;
		let totalInitial = 0;
		let isRunning = false;
		let isRateLimited = false;
		let isPaced = false;
		let maxSteadySeconds = 0;
		let maxRetryRemaining = 0;
		const streamProgress: SyncProgressReport['streamProgress'] = {};

		const fetchableIds = streamIds.filter((id) => this.isFetchableStream(id));

		for (const streamId of fetchableIds) {
			const pending = this.getPendingCount(streamId);
			const initial = Math.max(this.syncTotals[streamId] || 0, pending);
			const streamRunning = this.processingStreams.has(streamId) || this.recoveringStreams.has(streamId);
			const streamLimited = !!this.isRateLimited[streamId];
			const streamPaced = Boolean(this.isPaced[streamId]) && !streamLimited && (pending > 0 || streamRunning);
			const steadySecs = this.getStreamSteadySeconds(streamId);
			const remaining = this.getRateLimitRemaining(streamId);

			if (pending > 0 || streamRunning) {
				isRunning = true;
			}
			if (streamLimited) {
				isRateLimited = true;
				if (remaining > maxRetryRemaining) {
					maxRetryRemaining = remaining;
				}
			}
			if (streamPaced) {
				isPaced = true;
				if (steadySecs > maxSteadySeconds) {
					maxSteadySeconds = steadySecs;
				}
			}

			if (pending === 0 && !streamRunning) {
				this.syncTotals[streamId] = 0;
			}

			totalPending += pending;
			totalInitial += initial;
			streamProgress[streamId] = {
				pending,
				initial,
				isRateLimited: streamLimited,
				isPaced: streamPaced,
				steadySeconds: streamPaced && steadySecs > 0 ? steadySecs : undefined,
				retryAfterSeconds: streamLimited && remaining > 0 ? remaining : undefined,
			};
		}

		return {
			isRunning,
			isRateLimited,
			isPaced,
			steadySeconds: isPaced && maxSteadySeconds > 0 ? maxSteadySeconds : undefined,
			retryAfterSeconds: isRateLimited && maxRetryRemaining > 0 ? maxRetryRemaining : undefined,
			totalPending,
			totalInitial,
			streamProgress,
		};
	}

	/**
	 * Evaluates and enqueues all library games across specified streams, returning an aggregate sync report.
	 */
	public async syncLibrary(streamIds: string[]): Promise<LibrarySyncReport> {
		if (typeof appStore === 'undefined' || !appStore.m_mapApps) {
			logger.warn('QueueService: appStore is not available for library sync.');
			return { totalGames: 0, totalQueued: 0, totalPending: 0, streamResults: {} };
		}

		const allAppIds = Array.from(appStore.m_mapApps.keys())
			.map(Number)
			.filter((id) => !isNaN(id) && isPlayableGameApp(id));

		const report: LibrarySyncReport = {
			totalGames: allAppIds.length,
			totalQueued: 0,
			totalPending: 0,
			streamResults: {},
		};

		logger.info(`QueueService: Library sync requested for streams [${streamIds.join(', ')}] across ${allAppIds.length} games.`);

		const fetchableIds = streamIds.filter((id) => this.isFetchableStream(id));

		for (const streamId of fetchableIds) {
			const { queued } = await this.enqueue(allAppIds, streamId, { background: true });
			const pending = this.getPendingCount(streamId);
			this.syncTotals[streamId] = pending;
			report.streamResults[streamId] = { queued, pending };
			report.totalQueued += queued;
			report.totalPending += pending;
		}

		return report;
	}
}

/**
 * The global singleton instance of the QueueService.
 * Consumed by UI components to queue IPC data fetches and read cached metrics.
 */
export const queueService = new QueueService();
