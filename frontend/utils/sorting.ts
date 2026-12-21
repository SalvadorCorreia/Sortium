import { getAvailableStreams, getSettings, type DataStream, type Metric } from '../services/settings';
import type { AppState, SyncProgressReport } from '../services/queue';

/**
 * Filters Steam's native SortingDropDown options and appends enabled custom Sortium stream metrics.
 * Consumes an array of native dropdown option objects and returns the combined, filtered options array.
 * Preserves the first native option as a fallback if all options are disabled to prevent UI crashes.
 */
export function filterNativeSortOptions(rgOptions: any[]): any[] {
	if (!Array.isArray(rgOptions) || rgOptions.length === 0) {
		return rgOptions;
	}

	const settings = getSettings();
	const streams = getAvailableStreams();
	const combined: any[] = [];

	if (settings.enabledStreams.steam !== false) {
		const steamStream = streams.find((s) => s.id === 'steam');
		const defaultDirs = new Map(steamStream?.metrics.map((m) => [m.id, m.defaultDir]));

		for (const opt of rgOptions) {
			const metricId = `steam_${opt?.data}`;
			if (typeof opt?.data === 'number' && settings.enabledMetrics[metricId] !== false) {
				combined.push({
					...opt,
					defaultDir: defaultDirs.get(metricId) || (opt.data === 1 ? 'asc' : 'desc'),
				});
			}
		}
	}

	for (const stream of streams) {
		const isEnabled = settings.enabledStreams[stream.id] ?? stream.defaultEnabled !== false;
		if (stream.native || !isEnabled) continue;
		const tag = stream.tag || stream.name;
		for (const metric of stream.metrics) {
			if (settings.enabledMetrics[metric.id] !== false) {
				combined.push({
					label: `[${tag}] ${metric.name}`,
					data: metric.id,
					defaultDir: metric.defaultDir,
				});
			}
		}
	}

	return combined.length > 0 ? combined : [rgOptions[0]];
}

/**
 * Resolves the underlying cache/queue stream ID backing a metric (handles derived metrics with sourceStream).
 * Consumes a metric ID and returns the stream ID whose cached records feed that metric.
 */
export function resolveSourceStreamId(metricId: string): string {
	for (const stream of getAvailableStreams()) {
		const metric = stream.metrics.find((m) => m.id === metricId);
		if (metric) {
			return metric.sourceStream || stream.id;
		}
	}
	return metricId.split('_')[0] || 'hltb';
}

const HLTB_KEY_MAP: Record<string, string> = {
	hltb_main: 'story',
	hltb_main_extra: 'extras',
	hltb_completionist: 'complete',
};

const PAST_ESTIMATE_SENTINEL = 0.5;
const SHORTCUT_APP_ID_MIN = 0x80000000;

interface AchievementProgress {
	unlocked: number;
	total: number;
	percentage: number;
	allUnlocked: boolean;
}

function getAppOverview(appId?: number): any {
	if (typeof appId !== 'number' || typeof appStore === 'undefined') return null;
	return appStore.GetAppOverviewByAppID?.(appId) ?? appStore.m_mapApps?.get?.(appId) ?? null;
}

function getAppPlaytimeMinutes(appId?: number): number {
	const mins = getAppOverview(appId)?.minutes_playtime_forever;
	return typeof mins === 'number' && mins > 0 ? mins : 0;
}

function getAppAchievementProgress(appId?: number): AchievementProgress | null {
	if (typeof appId !== 'number' || typeof appAchievementProgressCache === 'undefined') return null;
	const mapCache = appAchievementProgressCache.m_achievementProgress?.mapCache;
	const entry = mapCache?.get?.(appId);
	if (!entry) {
		if (appId > 0 && appId < SHORTCUT_APP_ID_MIN && getAppOverview(appId)) {
			appAchievementProgressCache.QueueCacheUpdate?.(appId);
		}
		return null;
	}
	if (typeof entry.total !== 'number' || entry.total <= 0) return null;

	const unlocked = typeof entry.unlocked === 'number' ? entry.unlocked : 0;
	const percentage = typeof entry.percentage === 'number' ? entry.percentage : (unlocked / entry.total) * 100;
	return {
		unlocked,
		total: entry.total,
		percentage,
		allUnlocked: Boolean(entry.all_unlocked || unlocked >= entry.total || percentage >= 100),
	};
}

function computeRemainingMinutes(rawMinutes: number): number {
	if (rawMinutes <= 0) return PAST_ESTIMATE_SENTINEL;
	return Math.max(1, Math.round(rawMinutes));
}

const DERIVED_METRIC_COMPUTERS: Record<string, (data: any, appId?: number) => number | null> = {
	calc_story_remaining: (data, appId) => {
		if (typeof data?.story !== 'number' || data.story <= 0) return null;
		const ach = getAppAchievementProgress(appId);
		if (ach?.allUnlocked) return 0;
		return computeRemainingMinutes(data.story - getAppPlaytimeMinutes(appId));
	},
	calc_complete_remaining: (data, appId) => {
		if (typeof data?.complete !== 'number' || data.complete <= 0) return null;
		const ach = getAppAchievementProgress(appId);
		if (ach?.allUnlocked) return 0;

		const timeRemaining = Math.max(0, data.complete - getAppPlaytimeMinutes(appId));
		if (!ach) {
			return computeRemainingMinutes(timeRemaining);
		}
		const achRemaining = data.complete * (1 - Math.min(100, ach.percentage) / 100);
		return computeRemainingMinutes((timeRemaining + achRemaining) / 2);
	},
	calc_completion_progress: (data, appId) => {
		const ach = getAppAchievementProgress(appId);
		if (ach?.allUnlocked) return 100;

		let target: number | null = null;
		if (typeof data?.complete === 'number' && data.complete > 0) {
			target = data.complete;
		} else if (typeof data?.story === 'number' && data.story > 0) {
			target = data.story;
		}
		if (target === null) return null;

		const timePct = Math.min(100, (getAppPlaytimeMinutes(appId) / target) * 100);
		const estimated = ach ? (ach.percentage + timePct) / 2 : timePct;
		// Reserve 100.0% strictly for games confirmed complete via Steam achievements.
		return Math.min(99.9, estimated);
	},
	calc_points_per_hour: (data) => {
		if (typeof data?.points !== 'number' || data.points <= 0) return null;
		if (typeof data?.median !== 'number' || data.median <= 0) return null;
		return data.points / (data.median / 60);
	},
	calc_achievements_per_hour: (data) => {
		if (typeof data?.achievements !== 'number' || data.achievements <= 0) return null;
		if (typeof data?.median !== 'number' || data.median <= 0) return null;
		return data.achievements / (data.median / 60);
	},
};

const SECTION_THRESHOLDS: Record<string, [number, string][]> = {
	rating: [
		[90, 'Over 90%'],
		[80, 'Over 80%'],
		[70, 'Over 70%'],
		[50, 'Over 50%'],
		[-Infinity, 'Under 50%'],
	],
	score: [
		[10000, 'Over 10,000 Points'],
		[5000, 'Over 5,000 Points'],
		[1000, 'Over 1,000 Points'],
		[500, 'Over 500 Points'],
		[100, 'Over 100 Points'],
		[1, 'Less Than 100 Points'],
		[-Infinity, 'No Points'],
	],
	count: [
		[100, 'Over 100 Achievements'],
		[50, 'Over 50 Achievements'],
		[20, 'Over 20 Achievements'],
		[1, 'Less Than 20 Achievements'],
		[-Infinity, 'No Achievements'],
	],
	rate: [
		[500, 'Over 500 pts/hr'],
		[250, 'Over 250 pts/hr'],
		[100, 'Over 100 pts/hr'],
		[50, 'Over 50 pts/hr'],
		[-Infinity, 'Under 50 pts/hr'],
	],
	rate_count: [
		[10, 'Over 10 ach/hr'],
		[5, 'Over 5 ach/hr'],
		[2, 'Over 2 ach/hr'],
		[1, 'Over 1 ach/hr'],
		[-Infinity, 'Under 1 ach/hr'],
	],
	time: [
		[6000, 'Over 100 Hours'],
		[3600, 'Over 60 Hours'],
		[2400, 'Over 40 Hours'],
		[1200, 'Over 20 Hours'],
		[600, 'Over 10 Hours'],
		[60, 'Over 1 Hour'],
		[-Infinity, 'Less Than 1 Hour'],
	],
};

/**
 * Resolves a specific metric value from a raw cache data object (and optional AppID for derived metrics).
 * Returns the numeric value if found or computed, or null if missing.
 */
export function getMetricValue(metric: string, data: any, appId?: number): number | null {
	if (!data) return null;

	const derivedComputer = DERIVED_METRIC_COMPUTERS[metric];
	if (derivedComputer) {
		return derivedComputer(data, appId);
	}

	if (data[metric] != null) return data[metric];

	const aliasKey = HLTB_KEY_MAP[metric];
	if (aliasKey && data[aliasKey] != null) return data[aliasKey];

	const strippedKey = metric.includes('_') ? metric.slice(metric.indexOf('_') + 1) : '';
	if (strippedKey && data[strippedKey] != null) return data[strippedKey];

	return null;
}

/**
 * Sorts an array of AppIDs, AppOverviews, or section item wrappers based on a specified metric and direction.
 * Consumes a dataResolver callback to fetch cached data and returns a new sorted array with alphabetical tie-breaking.
 */
export function sortApps<
	T extends number | { appid?: number; m_overview?: { appid: number; sort_as?: string }; sort_as?: string },
>(
	items: T[],
	metricId: string,
	dataResolver: (appId: number) => any,
	direction: 'asc' | 'desc' = 'desc',
): T[] {
	const fallback = direction === 'asc' ? Infinity : -Infinity;
	// Precompute sort keys once per item (O(N)) rather than inside the O(N log N) comparator.
	const decorated = items.map((item) => {
		const appId = typeof item === 'number' ? item : (item.appid ?? item.m_overview?.appid ?? 0);
		const value = getMetricValue(metricId, dataResolver(appId), appId);
		const sortAs = typeof item === 'object' ? (item?.sort_as ?? item?.m_overview?.sort_as) : undefined;
		return {
			item,
			val: value === null || value === undefined ? fallback : value,
			sortAs,
		};
	});

	decorated.sort((a, b) => {
		if (a.val === b.val) {
			if (typeof a.sortAs === 'string' && typeof b.sortAs === 'string') {
				return a.sortAs.localeCompare(b.sortAs);
			}
			return 0;
		}
		return direction === 'asc' ? a.val - b.val : b.val - a.val;
	});

	return decorated.map((entry) => entry.item);
}

let cachedStreamsRef: DataStream[] | null = null;
let cachedMetricTypes = new Map<string, Metric['type']>();

/**
 * Resolves the declared Metric type for a given metric ID from the active stream registry.
 * Returns the registered type or 'time' if the metric ID is unknown.
 */
export function getMetricType(metricId: string): Metric['type'] {
	const streams = getAvailableStreams();
	if (streams !== cachedStreamsRef) {
		cachedStreamsRef = streams;
		cachedMetricTypes = new Map();
		for (const stream of streams) {
			for (const metric of stream.metrics) {
				cachedMetricTypes.set(metric.id, metric.type);
			}
		}
	}
	return cachedMetricTypes.get(metricId) || 'time';
}

function lookupSectionTier(thresholds: [number, string][], value: number): string {
	return thresholds.find(([min]) => value >= min)?.[1] ?? 'No Data';
}

function formatMinutes(minutes: number): string {
	return minutes < 120 ? `${Math.round(minutes)} mins` : `${(minutes / 60).toFixed(1)} hrs`;
}

function formatAchievementSuffix(appId?: number): string {
	const ach = getAppAchievementProgress(appId);
	return ach ? ` (${ach.unlocked}/${ach.total})` : '';
}

/**
 * Formats a raw metric number into a human-readable UI badge or section header string.
 * Evaluates entry state and target mode ('badge' or 'section') to return the formatted label.
 */
export function formatMetricValue(
	value: number | null,
	metricId: string,
	state: AppState = 'CACHED',
	mode: 'badge' | 'section' = 'badge',
	appId?: number,
): string {
	const isMissingValue = value === null || value === undefined || !Number.isFinite(value);
	if (mode === 'section') {
		if (state !== 'CACHED' || isMissingValue) return 'No Data';
	} else {
		if (state === 'MISSING' || state === 'BATCHING' || state === 'QUEUED' || state === 'FETCHING') return 'Loading...';
		if (state === 'ERROR_CACHE' || isMissingValue) return 'No data';
	}

	const numValue = value as number;
	const metricType = getMetricType(metricId);

	if (metricType === 'time_remaining') {
		if (mode === 'section') {
			if (numValue === 0) return 'Completed';
			if (numValue < 1) return 'Past Estimate';
			return lookupSectionTier(SECTION_THRESHOLDS.time!, numValue);
		}

		const achSuffix = formatAchievementSuffix(appId);
		if (numValue === 0) return `★ Done${achSuffix}`;
		if (numValue < 1) return `Past avg${achSuffix}`;
		return `~${formatMinutes(numValue)}${achSuffix}`;
	}

	if (metricType === 'progress') {
		if (mode === 'section') {
			return numValue >= 100 ? 'Completed' : lookupSectionTier(SECTION_THRESHOLDS.rating!, numValue);
		}

		const achSuffix = formatAchievementSuffix(appId);
		if (numValue >= 100) return `★ 100%${achSuffix}`;
		return `${numValue.toFixed(1)}%${achSuffix}`;
	}

	if (mode === 'section') {
		return lookupSectionTier(SECTION_THRESHOLDS[metricType] ?? SECTION_THRESHOLDS.time!, numValue);
	}

	switch (metricType) {
		case 'rating':
			return `${numValue.toFixed(1)}%`;
		case 'score':
			return `${Math.round(numValue).toLocaleString()} points`;
		case 'count':
			return `${Math.round(numValue).toLocaleString()} achievements`;
		case 'rate':
			return `${Math.round(numValue).toLocaleString()} pts/hr`;
		case 'rate_count':
			return `${numValue.toFixed(1)} ach/hr`;
		case 'time':
		default:
			return formatMinutes(numValue);
	}
}

/**
 * Formats a duration in seconds into a human-readable string (e.g. "17m 10s" or "45s").
 */
export function formatDurationSeconds(totalSeconds: number): string {
	if (totalSeconds <= 0) return '0s';
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes > 0) {
		return `${minutes}m ${seconds.toString().padStart(2, '0')}s`;
	}
	return `${seconds}s`;
}

/**
 * Consumes a real-time SyncProgressReport and stream metadata, returning progress text, theme color, and completion status.
 */
export function formatProgressFeedback(
	progress: SyncProgressReport,
	streams: DataStream[]
): { text: string; color: string; isComplete: boolean } {
	if (!progress.isRunning && progress.totalPending === 0) {
		return { text: '✓ All games up to date', color: '#8f98a0', isComplete: true };
	}

	const streamMap = new Map(streams.map((s) => [s.id, s.tag || s.name]));
	const streamIds = Object.keys(progress.streamProgress);

	if (progress.isRateLimited) {
		const limitedStream = streamIds.find((id) => progress.streamProgress[id]?.isRateLimited);
		const tag = limitedStream ? streamMap.get(limitedStream) || limitedStream : 'API';
		const countdown = progress.retryAfterSeconds && progress.retryAfterSeconds > 0
			? ` — resuming in ${formatDurationSeconds(progress.retryAfterSeconds)}`
			: '';
		return {
			text: `⚠ API quota paused (${tag})${countdown} - ${progress.totalPending} left in queue`,
			color: '#ffc82c',
			isComplete: false,
		};
	}

	const completed = Math.max(0, progress.totalInitial - progress.totalPending);
	const percent = progress.totalInitial > 0 ? Math.floor((completed / progress.totalInitial) * 100) : 0;

	const breakdown =
		streamIds.length > 1
			? ` (${streamIds.map((id) => `${streamMap.get(id) || id}: ${progress.streamProgress[id]?.pending || 0}`).join(', ')})`
			: '';

	if (progress.isPaced) {
		const paceLabel = progress.steadySeconds && progress.steadySeconds > 0
			? ` (~1 game/${progress.steadySeconds}s)`
			: '';
		return {
			text: `⟳ Syncing steadily${paceLabel}: ${completed}/${progress.totalInitial} (${percent}%) - ${progress.totalPending} left${breakdown}`,
			color: '#8cb4d8',
			isComplete: false,
		};
	}

	return {
		text: `⟳ Syncing: ${completed}/${progress.totalInitial} (${percent}%) - ${progress.totalPending} left${breakdown}`,
		color: '#66c0f4',
		isComplete: false,
	};
}
