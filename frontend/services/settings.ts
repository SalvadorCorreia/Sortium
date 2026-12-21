import { callable } from '@steambrew/client';
import { logger, setLoggingEnabled } from './logger';

/**
 * Defines a specific sortable metric (e.g., Main Story time or SteamDB Rating).
 * Used by streams to define what data they expose to the frontend.
 */
export interface Metric {
	id: string;
	name: string;
	description?: string;
	type: 'time' | 'time_remaining' | 'progress' | 'rating' | 'score' | 'count' | 'rate' | 'rate_count' | 'native';
	defaultDir: 'asc' | 'desc';
	sourceStream?: string;
}

/**
 * Declarative token-bucket quota metadata exposed by a backend data stream.
 */
export interface StreamQuota {
	requests: number;
	windowSeconds: number;
	burst?: number;
	steadySeconds?: number;
}

/**
 * Represents a data source stream (e.g., HowLongToBeat, Steam Hunters).
 * Contains metadata and a list of metrics that this stream provides.
 */
export interface DataStream {
	id: string;
	name: string;
	tag: string;
	description?: string;
	detailsLabel?: string;
	delay?: number;
	quota?: StreamQuota;
	native?: boolean;
	derived?: boolean;
	defaultEnabled?: boolean;
	supportsNonSteam?: boolean;
	metrics: Metric[];
}

/**
 * Per-showcase sorting configuration for Library Home shelves, storing an optional custom Sortium metric ID and direction.
 */
export interface ShowcaseSortState {
	metric: string;
	sortDirection: 'asc' | 'desc' | '';
}

/**
 * Per-collection sorting configuration used when per-collection sorting is enabled.
 * Stores an optional custom Sortium metric ID, direction, and native Steam eSortBy fallback.
 */
export interface CollectionSortState {
	metric: string;
	sortDirection: 'asc' | 'desc' | '';
	nativeSortBy?: number;
}

/**
 * Comparison operators supported by dynamic collection metric filter rules.
 */
export type MetricFilterOp = 'lt' | 'lte' | 'gt' | 'gte' | 'has_data' | 'no_data';

/**
 * A single Sortium metric predicate attached to a dynamic collection rule.
 */
export interface MetricFilterRule {
	metric: string;
	op: MetricFilterOp;
	value?: number;
}

/**
 * Per-collection filtering rules combining source collection membership and Sortium metric predicates.
 */
export interface CollectionFilterRule {
	include: string[];
	exclude: string[];
	metrics: MetricFilterRule[];
}

/**
 * Defines the user-configurable settings for the Sortium plugin.
 * Persisted to disk via the backend and dictates UI behavior and caching limits.
 */
export interface PluginSettings {
	enabledStreams: Record<string, boolean>;
	enabledMetrics: Record<string, boolean>;
	sortDirection: 'asc' | 'desc' | '';
	lastUsedMetric: string;
	perCollectionSort: boolean;
	collectionSortStates: Record<string, CollectionSortState>;
	showcaseSortStates: Record<string, ShowcaseSortState>;
	syncSidebarFilter: boolean;
	enableCollectionFiltering: boolean;
	collectionFilterRules: Record<string, CollectionFilterRule>;
	softCacheDays: number;
	hardCacheDays: number;
	enableLogging: boolean;
}

interface BackendResponse<T> {
	success: boolean;
	error?: string;
	data?: T;
}

const DEFAULT_SETTINGS: PluginSettings = {
	enabledStreams: {},
	enabledMetrics: {},
	sortDirection: '',
	lastUsedMetric: '',
	perCollectionSort: false,
	collectionSortStates: {},
	showcaseSortStates: {},
	syncSidebarFilter: true,
	enableCollectionFiltering: true,
	collectionFilterRules: {},
	softCacheDays: 30,
	hardCacheDays: 120,
	enableLogging: false,
};

const GetAvailableStreamsRpc = callable<[], string>('GetAvailableStreams');
const GetSettingsRpc = callable<[], string>('GetSettings');
const SaveSettingsRpc = callable<[{ settings_json: string }], string>('SaveSettings');
const ClearCacheRpc = callable<[], string>('ClearCache');

let cachedSettings: PluginSettings = { ...DEFAULT_SETTINGS };
let cachedStreams: DataStream[] = [];
const settingsListeners = new Set<() => void>();
let saveGeneration = 0;
let activeInitPromise: Promise<void> | null = null;

/**
 * Registers a listener callback invoked whenever plugin settings are updated.
 * Consumes a zero-argument callback and returns an unsubscribe function.
 * Adds the listener to the in-memory notification set.
 */
export function subscribeSettings(listener: () => void): () => void {
	settingsListeners.add(listener);
	return () => {
		settingsListeners.delete(listener);
	};
}

function notifySettingsListeners(): void {
	settingsListeners.forEach((fn) => {
		try {
			fn();
		} catch (err) {
			logger.warn('Settings listener threw an error:', err);
		}
	});
}

/**
 * Fetches the available streams and user settings from the Lua backend via IPC.
 * Deduplicates concurrent initialization calls and preserves any newer local saves completed while loading.
 */
export function initSettings(): Promise<void> {
	if (activeInitPromise) {
		return activeInitPromise;
	}

	const startSaveGen = saveGeneration;
	activeInitPromise = (async () => {
		try {
			const streamsJson = await GetAvailableStreamsRpc();
			if (streamsJson) {
				const res: BackendResponse<DataStream[]> = JSON.parse(streamsJson);
				if (res.success && res.data) {
					cachedStreams = res.data;
				} else {
					logger.warn('Failed to load data streams from backend:', res.error);
				}
			}

			const settingsJson = await GetSettingsRpc();
			if (settingsJson && saveGeneration === startSaveGen) {
				const res: BackendResponse<PluginSettings> = JSON.parse(settingsJson);
				if (res.success && res.data) {
					const normalizeMap = <T,>(raw: unknown): Record<string, T> =>
						raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, T>) : {};
					cachedSettings = {
						...DEFAULT_SETTINGS,
						...res.data,
						collectionSortStates: normalizeMap<CollectionSortState>(res.data.collectionSortStates),
						showcaseSortStates: normalizeMap<ShowcaseSortState>(res.data.showcaseSortStates),
						collectionFilterRules: normalizeMap<CollectionFilterRule>(res.data.collectionFilterRules),
					};
					setLoggingEnabled(cachedSettings.enableLogging);
				} else {
					logger.warn('Failed to load settings from backend:', res.error);
				}
			}

			notifySettingsListeners();
		} catch (error) {
			logger.error('Initialization failure during IPC call:', error);
		} finally {
			activeInitPromise = null;
		}
	})();

	return activeInitPromise;
}

/**
 * Retrieves the currently active user settings from the in-memory cache.
 * Does not perform any network or IPC calls.
 */
export function getSettings(): PluginSettings {
	return cachedSettings;
}

/**
 * Retrieves the list of available data streams loaded during initialization.
 */
export function getAvailableStreams(): DataStream[] {
	return cachedStreams;
}

/**
 * Saves updated plugin settings to the backend via IPC and updates the memory cache.
 * Returns true if the disk write succeeded, or false if it failed.
 */
export async function saveSettings(settings: PluginSettings): Promise<boolean> {
	const previousSettings = cachedSettings;
	const generation = ++saveGeneration;
	cachedSettings = settings;

	setLoggingEnabled(settings.enableLogging);
	notifySettingsListeners();

	const rollbackIfLatest = () => {
		if (generation === saveGeneration) {
			cachedSettings = previousSettings;
			setLoggingEnabled(previousSettings.enableLogging);
			notifySettingsListeners();
		}
	};

	try {
		const payload = { settings_json: JSON.stringify(settings) };
		const responseJson = await SaveSettingsRpc(payload);

		if (!responseJson) {
			logger.warn('SaveSettingsRpc returned no response. Save aborted.');
			rollbackIfLatest();
			return false;
		}

		const res: BackendResponse<void> = JSON.parse(responseJson);
		if (!res.success) {
			logger.error('Failed to save settings to disk:', res.error);
			rollbackIfLatest();
			return false;
		}

		return true;
	} catch (error) {
		logger.error('Exception during settings save operation:', error);
		rollbackIfLatest();
		return false;
	}
}

/**
 * Triggers a complete wipe of the backend cache directory via IPC.
 * Used to free up disk space or fix corrupted local data.
 */
export async function clearCache(): Promise<boolean> {
	try {
		const responseJson = await ClearCacheRpc();
		if (!responseJson) return false;
		const res: BackendResponse<void> = JSON.parse(responseJson);
		return res.success;
	} catch (error) {
		logger.error('Failed to clear cache:', error);
		return false;
	}
}
