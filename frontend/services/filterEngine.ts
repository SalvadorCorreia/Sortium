import { afterPatch, beforePatch } from '@steambrew/client';
import {
	getAvailableStreams,
	getSettings,
	saveSettings,
	subscribeSettings,
	type CollectionFilterRule,
	type MetricFilterRule,
} from './settings';
import { isPlayableGameApp, queueService } from './queue';
import { logger } from './logger';
import { getMetricValue, resolveSourceStreamId } from '../utils/sorting';
import {
	createEmptyFilterRule,
	evaluateCollectionFilterMatch,
	getTopologicalRuleOrder,
	isCollectionFilterRuleEmpty,
	isSameMetricFilterRule,
	normalizeCollectionFilterRule,
	wouldCreateCollectionCycle,
} from '../utils/filtering';

const WRAPPED_FLAG = Symbol('sortiumWrappedFilter');
const ORIGINAL_FILTER = Symbol('sortiumOriginalFilter');
const RULE_TARGET_ID = Symbol('sortiumRuleTargetId');

const STORE_RETRY_MS = 500;
const STORE_MAX_ATTEMPTS = 120;
const SOURCE_POLL_INTERVAL_MS = 3000;
const QUEUE_REFRESH_THROTTLE_MS = 500;

/**
 * Minimal collection descriptor used by Filter Editor dropdowns and summary chips.
 */
export interface CollectionOption {
	id: string;
	name: string;
	isDynamic: boolean;
}

interface RemovablePatch {
	unpatch: () => void;
}

interface TickCache {
	appIds: Map<string, Set<number>>;
	memberships: Map<string, { includeIds: Set<number>; excludeIds: Set<number> }>;
	rules: Map<string, CollectionFilterRule>;
}

function getCollectionAppIds(collection: any): number[] {
	if (!collection) return [];
	if (collection.apps instanceof Set) return Array.from(collection.apps);
	if (!Array.isArray(collection.allApps)) return [];
	return collection.allApps.map((app: any) => app?.appid).filter((id: any): id is number => typeof id === 'number');
}

function unwrapFilter(filter: any): any {
	let current = filter;
	while (current?.[WRAPPED_FLAG] && current[ORIGINAL_FILTER]) {
		current = current[ORIGINAL_FILTER];
	}
	return current;
}

function areStoresReady(): boolean {
	if (typeof collectionStore === 'undefined' || typeof appStore === 'undefined') return false;
	if (typeof collectionStore.GetCollection !== 'function') return false;
	const storageMap = collectionStore.m_mapCollectionsFromStorage;
	const appsMap = appStore.m_mapApps;
	// MobX ObservableMap is not an ES Map instance, so check numeric .size before reading MobX computeds.
	if (typeof storageMap?.size !== 'number' || storageMap.size === 0) return false;
	if (typeof appsMap?.size !== 'number' || appsMap.size === 0) return false;
	try {
		return Array.isArray(collectionStore.userCollections) && collectionStore.allAppsCollection != null;
	} catch {
		return false;
	}
}

function patchPrototypeMethod(
	proto: any,
	prop: string,
	mode: 'before' | 'after',
	handler: (instance: any, args: any[], ret?: any) => any,
): RemovablePatch | null {
	const desc = proto ? Object.getOwnPropertyDescriptor(proto, prop) : undefined;
	if (!desc) return null;

	if ('value' in desc && typeof desc.value === 'function' && desc.writable) {
		return mode === 'before'
			? beforePatch(proto, prop, function (this: any, args: any[]) {
					handler(this, args);
				})
			: afterPatch(proto, prop, function (this: any, args: any[], ret: any) {
					return handler(this, args, ret);
				});
	}

	if (typeof desc.get !== 'function' || !desc.configurable) return null;

	const origGet = desc.get;
	const wrappedByInstance = new WeakMap<object, Function>();
	Object.defineProperty(proto, prop, {
		configurable: true,
		enumerable: desc.enumerable,
		get() {
			const existing = wrappedByInstance.get(this);
			if (existing) return existing;

			const self = this;
			const origDefineProperty = Object.defineProperty;
			// Steam's @bind getter defines a non-configurable own property on first access; intercept it so unpatch() stays effective.
			Object.defineProperty = function (target: any, key: PropertyKey, attrs: PropertyDescriptor) {
				if (target === self && key === prop) return target;
				return origDefineProperty.call(Object, target, key, attrs);
			} as typeof Object.defineProperty;

			let boundOrig: any;
			try {
				boundOrig = origGet.call(this);
			} finally {
				Object.defineProperty = origDefineProperty;
			}
			if (typeof boundOrig !== 'function') return boundOrig;

			const wrapped = function (this: any, ...args: any[]) {
				if (mode === 'before') {
					handler(self, args);
					return boundOrig.apply(this, args);
				}
				return handler(self, args, boundOrig.apply(this, args));
			};
			wrappedByInstance.set(this, wrapped);
			return wrapped;
		},
	});

	return { unpatch: () => Object.defineProperty(proto, prop, desc) };
}

function resolveMetricForApp(metricId: string, appId: number): number | null {
	const streamId = resolveSourceStreamId(metricId);
	return getMetricValue(metricId, queueService.getCachedData(streamId, appId), appId);
}

function isMetricResolvedForApp(metricId: string, appId: number): boolean {
	const streamId = resolveSourceStreamId(metricId);
	return queueService.hasCacheEntry(streamId, appId);
}

function isMetricStreamEnabled(metricId: string): boolean {
	const settings = getSettings();
	const ownerStream = getAvailableStreams().find((s) => s.metrics.some((m) => m.id === metricId));
	if (!ownerStream || ownerStream.native) return false;
	const isStreamEnabled = settings.enabledStreams[ownerStream.id] ?? ownerStream.defaultEnabled !== false;
	return isStreamEnabled && settings.enabledMetrics[metricId] !== false;
}

/**
 * Manages Sortium's dynamic collection include/exclude and metric filtering engine.
 * Wraps native Steam AppFilter instances, reacts to collection and queue updates, and cleans up all patches on stop().
 */
export class FilterEngine {
	private started = false;
	private ready = false;
	private retryCount = 0;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private queueRefreshTimer: ReturnType<typeof setTimeout> | null = null;

	private patches: RemovablePatch[] = [];
	private unsubscribeSettings: (() => void) | null = null;
	private unsubscribeQueue: (() => void) | null = null;
	private listeners = new Set<() => void>();

	private pendingRule: CollectionFilterRule = createEmptyFilterRule();
	private wrappedCollectionIds = new Set<string>();
	private sourceFingerprints = new Map<string, string>();
	private tickCache: TickCache | null = null;
	private freezingCollectionId: string | null = null;
	private lastEnabledState = true;
	private lastRulesSignature = '';

	/**
	 * Registers a listener notified when filter rules, pending search rules, or store readiness change.
	 */
	public subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notifyListeners(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (err) {
				logger.warn('FilterEngine listener threw an error:', err);
			}
		}
	}

	/**
	 * Starts the filtering engine, waiting safely for Steam's MobX stores before patching and applying saved rules.
	 */
	public start(): void {
		if (this.started) return;
		this.started = true;
		this.retryCount = 0;
		this.lastEnabledState = this.isEnabled();
		this.lastRulesSignature = JSON.stringify(getSettings().collectionFilterRules || {});

		this.unsubscribeSettings ??= subscribeSettings(() => this.handleSettingsChanged());
		this.unsubscribeQueue ??= queueService.subscribe(() => this.handleQueueUpdate());
		this.tryInitialize();
	}

	/**
	 * Stops the filtering engine, cancels timers/subscriptions, unpatches Steam prototypes, and restores original filters.
	 */
	public stop(): void {
		this.started = false;
		this.ready = false;

		if (this.retryTimer) clearTimeout(this.retryTimer);
		if (this.queueRefreshTimer) clearTimeout(this.queueRefreshTimer);
		this.retryTimer = null;
		this.queueRefreshTimer = null;
		this.stopPoller();

		this.unsubscribeSettings?.();
		this.unsubscribeSettings = null;
		this.unsubscribeQueue?.();
		this.unsubscribeQueue = null;

		this.patches.splice(0).forEach((p) => p.unpatch());
		this.unwrapAllCollections();
		this.unwrapCurrentSearchFilter();

		this.pendingRule = createEmptyFilterRule();
		this.tickCache = null;
		this.freezingCollectionId = null;
		this.listeners.clear();
	}

	/**
	 * Returns whether Steam's collectionStore and appStore have finished booting and patches are installed.
	 */
	public isReady(): boolean {
		return this.ready;
	}

	/**
	 * Returns whether dynamic collection filtering is enabled in plugin settings.
	 */
	public isEnabled(): boolean {
		return getSettings().enableCollectionFiltering !== false;
	}

	/**
	 * Returns the normalized persisted rule for a collection ID, or an empty rule if none is configured.
	 */
	public getRule(collectionId: string): CollectionFilterRule {
		const raw = collectionId ? getSettings().collectionFilterRules?.[collectionId] : undefined;
		return raw ? normalizeCollectionFilterRule(raw) : createEmptyFilterRule();
	}

	/**
	 * Returns all normalized persisted rules indexed by collection ID.
	 */
	public getAllRules(): Record<string, CollectionFilterRule> {
		const normalized: Record<string, CollectionFilterRule> = {};
		for (const [id, rawRule] of Object.entries(getSettings().collectionFilterRules || {})) {
			const rule = normalizeCollectionFilterRule(rawRule);
			if (!isCollectionFilterRuleEmpty(rule)) normalized[id] = rule;
		}
		return normalized;
	}

	/**
	 * Returns the unsaved filter rule currently active in Steam's Sidebar Advanced Search pane.
	 */
	public getPendingRule(): CollectionFilterRule {
		return this.pendingRule;
	}

	/**
	 * Returns true when an unsaved sidebar search rule has at least one include, exclude, or metric predicate.
	 */
	public hasActivePendingRule(): boolean {
		return !isCollectionFilterRuleEmpty(this.pendingRule);
	}

	/**
	 * Lists all user collections available for Include/Exclude selection, excluding the target collection itself.
	 */
	public getSelectableCollections(excludeTargetId?: string): CollectionOption[] {
		if (!this.ready || typeof collectionStore === 'undefined') return [];
		const list = Array.isArray(collectionStore.userCollections) ? collectionStore.userCollections : [];
		return list
			.filter((c: any) => c?.id && c.id !== excludeTargetId)
			.map((c: any) => ({ id: c.id, name: c.displayName || c.id, isDynamic: Boolean(c.bIsDynamic) }))
			.sort((a: CollectionOption, b: CollectionOption) => a.name.localeCompare(b.name));
	}

	/**
	 * Resolves a collection's display name by ID, falling back to the raw ID if unavailable.
	 */
	public getCollectionName(collectionId: string): string {
		if (typeof collectionStore === 'undefined') return collectionId;
		return collectionStore.GetCollection?.(collectionId)?.displayName || collectionId;
	}

	/**
	 * Checks whether adding candidateRefId to targetId's rule would create a circular collection dependency.
	 */
	public wouldCreateCycle(targetId: string, candidateRefId: string): boolean {
		return wouldCreateCollectionCycle(targetId, candidateRefId, this.getAllRules());
	}

	/**
	 * Updates a dynamic collection's rule, persists it to settings, refreshes dependents, and queues metric data.
	 */
	public async setRule(collectionId: string, nextRule: CollectionFilterRule): Promise<boolean> {
		if (!collectionId) return false;
		const normalized = normalizeCollectionFilterRule(nextRule);
		const currentRules = this.getAllRules();

		normalized.include = normalized.include.filter((refId) => !wouldCreateCollectionCycle(collectionId, refId, currentRules));
		normalized.exclude = normalized.exclude.filter((refId) => !wouldCreateCollectionCycle(collectionId, refId, currentRules));

		const nextMap: Record<string, CollectionFilterRule> = { ...currentRules };
		if (isCollectionFilterRuleEmpty(normalized)) delete nextMap[collectionId];
		else nextMap[collectionId] = normalized;

		// Record the expected signature before saveSettings fires synchronous listeners to avoid double-reconciliation.
		this.lastRulesSignature = JSON.stringify(nextMap);
		const savePromise = saveSettings({ ...getSettings(), collectionFilterRules: nextMap });

		if (this.ready && this.isEnabled()) {
			this.tickCache = null;
			this.applyRuleToCollection(collectionId, nextMap[collectionId] || null);
			this.refreshAffectedRules(nextMap, [collectionId], true);
			this.syncPollerState(nextMap);
			if (!isCollectionFilterRuleEmpty(normalized)) {
				const coll = typeof collectionStore !== 'undefined' ? collectionStore.GetCollection?.(collectionId) : null;
				this.enqueueMetricsForRule(normalized, unwrapFilter(coll?.m_filter));
			}
		}

		this.notifyListeners();
		return await savePromise;
	}

	private updateTargetRule(
		targetId: string | null,
		activeAppFilter: any,
		mutate: (current: CollectionFilterRule) => CollectionFilterRule | null,
	): void {
		const current = targetId ? this.getRule(targetId) : this.pendingRule;
		const next = mutate(current);
		if (!next) return;
		if (targetId) void this.setRule(targetId, next);
		else this.setPendingRule(next, activeAppFilter);
	}

	/**
	 * Adds a source collection ID to a dynamic collection's include or exclude bucket (or pending search rule).
	 */
	public addCollectionRef(
		targetId: string | null,
		bucket: 'include' | 'exclude',
		refId: string,
		activeAppFilter?: any,
	): void {
		if (!refId || refId === targetId || (targetId && this.wouldCreateCycle(targetId, refId))) return;
		this.updateTargetRule(targetId, activeAppFilter, (cur) => {
			const other = bucket === 'include' ? 'exclude' : 'include';
			const next: CollectionFilterRule = { include: [...cur.include], exclude: [...cur.exclude], metrics: [...cur.metrics] };
			next[other] = next[other].filter((id) => id !== refId);
			if (!next[bucket].includes(refId)) next[bucket].push(refId);
			return next;
		});
	}

	/**
	 * Removes a source collection ID from a dynamic collection's include or exclude bucket (or pending search rule).
	 */
	public removeCollectionRef(
		targetId: string | null,
		bucket: 'include' | 'exclude',
		refId: string,
		activeAppFilter?: any,
	): void {
		this.updateTargetRule(targetId, activeAppFilter, (cur) => ({
			include: bucket === 'include' ? cur.include.filter((id) => id !== refId) : [...cur.include],
			exclude: bucket === 'exclude' ? cur.exclude.filter((id) => id !== refId) : [...cur.exclude],
			metrics: [...cur.metrics],
		}));
	}

	/**
	 * Appends a Sortium metric predicate to a dynamic collection rule (or pending search rule).
	 */
	public addMetricPredicate(targetId: string | null, predicate: MetricFilterRule, activeAppFilter?: any): void {
		this.updateTargetRule(targetId, activeAppFilter, (cur) => {
			if (cur.metrics.some((existing) => isSameMetricFilterRule(existing, predicate))) return null;
			return { include: [...cur.include], exclude: [...cur.exclude], metrics: [...cur.metrics, predicate] };
		});
	}

	/**
	 * Removes a Sortium metric predicate by index from a dynamic collection rule (or pending search rule).
	 */
	public removeMetricPredicate(targetId: string | null, index: number, activeAppFilter?: any): void {
		this.updateTargetRule(targetId, activeAppFilter, (cur) => ({
			include: [...cur.include],
			exclude: [...cur.exclude],
			metrics: cur.metrics.filter((_, idx) => idx !== index),
		}));
	}

	/**
	 * Updates the unsaved sidebar search rule and synchronizes uiStore.m_currentAppFilter for live preview and saving.
	 */
	public setPendingRule(nextRule: CollectionFilterRule, activeAppFilter?: any): void {
		this.pendingRule = normalizeCollectionFilterRule(nextRule);
		this.tickCache = null;

		if (this.isEnabled() && typeof uiStore !== 'undefined') {
			const hasPending = !isCollectionFilterRuleEmpty(this.pendingRule);
			const baseFilter = unwrapFilter(activeAppFilter || uiStore.currentAppFilter);

			if (hasPending && baseFilter) {
				// Reassign a fresh wrapper reference so MobX observers on m_currentAppFilter re-run immediately.
				const wrapped = this.createWrappedFilter(baseFilter, () => (this.isEnabled() ? this.pendingRule : null));
				if (!uiStore.BIsSearchActive?.() && typeof uiStore.StartSearchByType === 'function') {
					uiStore.StartSearchByType(wrapped);
				} else {
					uiStore.m_currentAppFilter = wrapped;
				}
				this.enqueueMetricsForRule(this.pendingRule, baseFilter);
			} else if (!hasPending && uiStore.m_currentAppFilter?.[WRAPPED_FLAG]) {
				const orig = unwrapFilter(uiStore.m_currentAppFilter);
				uiStore.m_currentAppFilter = orig;
				if (orig?.bIsEmpty && !orig?.searchText) uiStore.ResetSearch?.();
			}
		}

		this.notifyListeners();
	}

	/**
	 * Evaluates the current pending sidebar search rule against a single AppID.
	 */
	public matchesPendingRule(appId: number): boolean {
		if (!this.isEnabled() || isCollectionFilterRuleEmpty(this.pendingRule)) return true;
		const { includeIds, excludeIds } = this.resolveRuleMembershipSets(this.pendingRule);
		return evaluateCollectionFilterMatch(
			appId,
			this.pendingRule,
			includeIds,
			excludeIds,
			resolveMetricForApp,
			isMetricResolvedForApp,
		);
	}

	private tryInitialize(): void {
		if (!this.started) return;
		if (!areStoresReady()) {
			if (this.retryCount < STORE_MAX_ATTEMPTS) {
				this.retryCount += 1;
				this.retryTimer = setTimeout(() => {
					this.retryTimer = null;
					this.tryInitialize();
				}, STORE_RETRY_MS);
			} else {
				logger.warn('FilterEngine: Steam collectionStore did not become ready in time.');
			}
			return;
		}

		this.ready = true;
		try {
			this.installPatches();
			const rules = this.getAllRules();
			if (this.isEnabled()) {
				this.reconcileRules(rules);
				this.syncPollerState(rules);
			}
		} catch (err) {
			logger.error('FilterEngine: Initialization error while installing patches or applying rules:', err);
		}
		this.notifyListeners();
	}

	private installPatches(): void {
		if (this.patches.length > 0) return;

		const sampleColl = collectionStore.userCollections?.[0] || collectionStore.allAppsCollection;
		const collProto = sampleColl ? Object.getPrototypeOf(sampleColl) : null;
		const storeProto = Object.getPrototypeOf(collectionStore);
		const uiProto = typeof uiStore !== 'undefined' ? Object.getPrototypeOf(uiStore) : null;

		const add = (p: RemovablePatch | null) => {
			if (p) this.patches.push(p);
		};

		add(
			patchPrototypeMethod(collProto, 'MergeFromStorageFormat', 'after', (coll, _args, ret) => {
				if (coll?.id) this.handleCollectionMerged(coll);
				return ret;
			}),
		);
		add(
			patchPrototypeMethod(collProto, 'FreezeToStatic', 'before', (coll) => {
				if (coll?.id) this.handleCollectionFreezing(coll);
			}),
		);
		add(
			patchPrototypeMethod(storeProto, 'SaveCollection', 'after', (_s, [coll], ret) => {
				this.handleCollectionSaved(coll);
				return ret;
			}),
		);
		add(
			patchPrototypeMethod(storeProto, 'DeleteCollection', 'after', (_s, [id], ret) => {
				this.handleCollectionDeleted(id);
				return ret;
			}),
		);
		add(
			patchPrototypeMethod(uiProto, 'ResetSearch', 'after', (_u, _args, ret) => {
				if (!isCollectionFilterRuleEmpty(this.pendingRule)) {
					this.pendingRule = createEmptyFilterRule();
					this.notifyListeners();
				}
				return ret;
			}),
		);
	}

	private handleCollectionMerged(collection: any): void {
		if (!this.isEnabled() || !collection?.id || !collection.m_filter) return;
		if (isCollectionFilterRuleEmpty(this.getRule(collection.id))) return;
		this.tickCache = null;
		this.wrapCollectionFilter(collection, collection.id);
		this.refreshCollection(collection);
	}

	private handleCollectionFreezing(collection: any): void {
		const rules = collection?.id ? this.getAllRules() : null;
		if (!rules?.[collection.id]) return;

		// Suppress re-evaluation during FreezeToStatic so Steam snapshots the already-filtered app set verbatim.
		this.freezingCollectionId = collection.id;
		const nextRules = { ...rules };
		delete nextRules[collection.id];
		this.wrappedCollectionIds.delete(collection.id);
		this.lastRulesSignature = JSON.stringify(nextRules);

		void saveSettings({ ...getSettings(), collectionFilterRules: nextRules }).finally(() => {
			this.freezingCollectionId = null;
			this.syncPollerState(this.getAllRules());
			this.notifyListeners();
		});
	}

	private handleCollectionSaved(collection: any): void {
		if (!collection?.id) return;
		const existing = this.getRule(collection.id);

		// FreezeToStatic on pre-boot instances (whose own method is locked) saves with bIsDynamic=false.
		if (!collection.bIsDynamic) {
			if (!isCollectionFilterRuleEmpty(existing) && this.freezingCollectionId !== collection.id) {
				this.handleCollectionFreezing(collection);
			}
			return;
		}
		if (!this.isEnabled()) return;

		if (!isCollectionFilterRuleEmpty(existing)) {
			if (collection.m_filter && !collection.m_filter[WRAPPED_FLAG]) this.handleCollectionMerged(collection);
			return;
		}
		if (isCollectionFilterRuleEmpty(this.pendingRule)) return;

		const ruleToAttach = this.pendingRule;
		this.pendingRule = createEmptyFilterRule();
		this.unwrapCurrentSearchFilter();
		void this.setRule(collection.id, ruleToAttach);
	}

	private handleCollectionDeleted(collectionId: string): void {
		if (!collectionId) return;
		const rules = this.getAllRules();
		let changed = false;
		const affectedIds: string[] = [];
		const nextRules: Record<string, CollectionFilterRule> = {};

		for (const [targetId, rule] of Object.entries(rules)) {
			if (targetId === collectionId) {
				changed = true;
				this.wrappedCollectionIds.delete(targetId);
				continue;
			}
			const nextInclude = rule.include.filter((id) => id !== collectionId);
			const nextExclude = rule.exclude.filter((id) => id !== collectionId);
			if (nextInclude.length !== rule.include.length || nextExclude.length !== rule.exclude.length) {
				changed = true;
				affectedIds.push(targetId);
			}
			const updated: CollectionFilterRule = { include: nextInclude, exclude: nextExclude, metrics: rule.metrics };
			if (!isCollectionFilterRuleEmpty(updated)) nextRules[targetId] = updated;
		}
		if (!changed) return;

		this.lastRulesSignature = JSON.stringify(nextRules);
		void saveSettings({ ...getSettings(), collectionFilterRules: nextRules }).then(() => {
			if (this.ready && this.isEnabled()) {
				this.tickCache = null;
				for (const id of affectedIds) this.applyRuleToCollection(id, nextRules[id] || null);
				this.syncPollerState(nextRules);
			}
			this.notifyListeners();
		});
	}

	private handleSettingsChanged(): void {
		if (!this.ready) return;
		const enabled = this.isEnabled();
		const rulesSignature = JSON.stringify(getSettings().collectionFilterRules || {});

		if (enabled !== this.lastEnabledState) {
			this.lastEnabledState = enabled;
			this.lastRulesSignature = rulesSignature;
			if (!enabled) {
				this.stopPoller();
				this.unwrapAllCollections();
				this.unwrapCurrentSearchFilter();
			} else {
				const rules = this.getAllRules();
				this.reconcileRules(rules);
				this.syncPollerState(rules);
			}
			this.notifyListeners();
			return;
		}

		if (rulesSignature !== this.lastRulesSignature) {
			this.lastRulesSignature = rulesSignature;
			if (enabled) {
				const rules = this.getAllRules();
				this.reconcileRules(rules);
				this.syncPollerState(rules);
			}
			this.notifyListeners();
		}
	}

	private handleQueueUpdate(): void {
		if (!this.ready || !this.isEnabled() || this.queueRefreshTimer) return;
		const hasMetricRules =
			this.pendingRule.metrics.length > 0 || Object.values(this.getAllRules()).some((r) => r.metrics.length > 0);
		if (!hasMetricRules) return;

		this.queueRefreshTimer = setTimeout(() => {
			this.queueRefreshTimer = null;
			if (!this.ready || !this.isEnabled()) return;
			const rules = this.getAllRules();
			const metricSeeds = Object.entries(rules)
				.filter(([, r]) => r.metrics.length > 0)
				.map(([id]) => id);
			if (metricSeeds.length > 0) this.refreshAffectedRules(rules, metricSeeds, false);

			if (this.pendingRule.metrics.length > 0 && typeof uiStore !== 'undefined' && uiStore.m_currentAppFilter?.[WRAPPED_FLAG]) {
				const orig = unwrapFilter(uiStore.m_currentAppFilter);
				uiStore.m_currentAppFilter = this.createWrappedFilter(orig, () => (this.isEnabled() ? this.pendingRule : null));
			}
		}, QUEUE_REFRESH_THROTTLE_MS);
	}

	private reconcileRules(rules: Record<string, CollectionFilterRule>): void {
		this.tickCache = null;
		for (const wrappedId of Array.from(this.wrappedCollectionIds)) {
			if (wrappedId !== this.freezingCollectionId && !rules[wrappedId]) {
				this.applyRuleToCollection(wrappedId, null);
			}
		}
		for (const targetId of getTopologicalRuleOrder(rules)) {
			if (targetId === this.freezingCollectionId) continue;
			const rule = rules[targetId] || null;
			this.applyRuleToCollection(targetId, rule);
			if (rule && rule.metrics.length > 0) {
				const coll = typeof collectionStore !== 'undefined' ? collectionStore.GetCollection?.(targetId) : null;
				this.enqueueMetricsForRule(rule, unwrapFilter(coll?.m_filter));
			}
		}
	}

	private refreshAffectedRules(
		rules: Record<string, CollectionFilterRule>,
		seedIds: Iterable<string>,
		skipSeedTargets: boolean,
	): void {
		this.tickCache = null;
		const seeds = new Set(seedIds);
		const dirty = new Set(seeds);
		for (const targetId of getTopologicalRuleOrder(rules)) {
			if (skipSeedTargets && seeds.has(targetId)) continue;
			const rule = rules[targetId];
			if (!rule) continue;
			if (dirty.has(targetId) || rule.include.some((id) => dirty.has(id)) || rule.exclude.some((id) => dirty.has(id))) {
				dirty.add(targetId);
				this.applyRuleToCollection(targetId, rule);
			}
		}
	}

	private applyRuleToCollection(collectionId: string, rule: CollectionFilterRule | null): void {
		if (typeof collectionStore === 'undefined') return;
		const collection = collectionStore.GetCollection?.(collectionId);
		if (!collection) {
			this.wrappedCollectionIds.delete(collectionId);
			return;
		}
		if (!rule || isCollectionFilterRuleEmpty(rule)) {
			if (collection.m_filter?.[WRAPPED_FLAG]) {
				collection.m_filter = unwrapFilter(collection.m_filter);
				this.refreshCollection(collection);
			}
			this.wrappedCollectionIds.delete(collectionId);
			return;
		}
		if (!collection.m_filter) return;
		this.wrapCollectionFilter(collection, collectionId);
		this.refreshCollection(collection);
	}

	private wrapCollectionFilter(collection: any, collectionId: string): void {
		const origFilter = unwrapFilter(collection.m_filter);
		if (!origFilter) return;
		if (collection.m_filter?.[WRAPPED_FLAG] && collection.m_filter[RULE_TARGET_ID] === collectionId) return;

		collection.m_filter = this.createWrappedFilter(
			origFilter,
			() => (this.isEnabled() ? this.getCachedTickRule(collectionId) : null),
			collectionId,
		);
		this.wrappedCollectionIds.add(collectionId);
	}

	private createWrappedFilter(
		origFilter: any,
		getRule: () => CollectionFilterRule | null,
		targetId?: string,
	): any {
		const wrapper = Object.create(Object.getPrototypeOf(origFilter));
		const skipKeys = new Set<string | symbol>(['Matches', 'MatchesScored', 'ToStorageFormat', 'bIsEmpty']);

		// Forward every own key (including MobX internal symbols) to preserve reactivity and ToStorageFormat().
		for (const key of [...Object.getOwnPropertyNames(origFilter), ...Object.getOwnPropertySymbols(origFilter)]) {
			if (skipKeys.has(key)) continue;
			const desc = Object.getOwnPropertyDescriptor(origFilter, key);
			if (!desc) continue;
			Object.defineProperty(wrapper, key, {
				enumerable: desc.enumerable,
				configurable: true,
				get: () => origFilter[key],
				set: (val: any) => {
					origFilter[key] = val;
				},
			});
		}

		const matchesRule = (app: any): boolean => {
			const rule = getRule();
			if (!rule || isCollectionFilterRuleEmpty(rule)) return true;
			const appId = typeof app === 'number' ? app : app?.appid;
			if (typeof appId !== 'number') return false;
			const { includeIds, excludeIds } = this.resolveRuleMembershipSets(rule);
			return evaluateCollectionFilterMatch(
				appId,
				rule,
				includeIds,
				excludeIds,
				resolveMetricForApp,
				isMetricResolvedForApp,
			);
		};

		// Define via defineProperties because Steam's AppFilter.prototype defines Matches/MatchesScored/ToStorageFormat as getter-only @bind accessors.
		Object.defineProperties(wrapper, {
			[WRAPPED_FLAG]: { value: true, configurable: true },
			[ORIGINAL_FILTER]: { value: origFilter, configurable: true },
			[RULE_TARGET_ID]: { value: targetId, configurable: true },
			bIsEmpty: {
				configurable: true,
				get: () => {
					const rule = getRule();
					return rule && !isCollectionFilterRuleEmpty(rule) ? false : origFilter.bIsEmpty;
				},
			},
			Matches: {
				configurable: true,
				writable: true,
				value: (app: any): boolean => Boolean(origFilter.Matches(app)) && matchesRule(app),
			},
			MatchesScored: {
				configurable: true,
				writable: true,
				value: (app: any): number => {
					let score = 0;
					if (typeof origFilter.MatchesScored === 'function') score = origFilter.MatchesScored(app);
					else if (origFilter.Matches(app)) score = 1;
					return score > 0 && matchesRule(app) ? score : 0;
				},
			},
			ToStorageFormat: {
				configurable: true,
				writable: true,
				value: () => origFilter.ToStorageFormat(),
			},
		});

		return wrapper;
	}

	private unwrapAllCollections(): void {
		if (typeof collectionStore !== 'undefined') {
			for (const id of Array.from(this.wrappedCollectionIds)) {
				const coll = collectionStore.GetCollection?.(id);
				if (coll?.m_filter?.[WRAPPED_FLAG]) {
					coll.m_filter = unwrapFilter(coll.m_filter);
					this.refreshCollection(coll);
				}
			}
		}
		this.wrappedCollectionIds.clear();
	}

	private unwrapCurrentSearchFilter(): void {
		if (typeof uiStore !== 'undefined' && uiStore.m_currentAppFilter?.[WRAPPED_FLAG]) {
			uiStore.m_currentAppFilter = unwrapFilter(uiStore.m_currentAppFilter);
		}
	}

	private refreshCollection(collection: any): void {
		if (!collection) return;
		if (typeof collection.UpdateAllApps === 'function') {
			collection.UpdateAllApps();
		} else if (typeof collection.UpdateApps === 'function' && typeof collectionStore !== 'undefined') {
			const allApps = collectionStore.allAppsCollection?.allApps;
			if (Array.isArray(allApps)) collection.UpdateApps(allApps);
		}
	}

	private ensureTickCache(): TickCache {
		if (!this.tickCache) {
			this.tickCache = { appIds: new Map(), memberships: new Map(), rules: new Map() };
			queueMicrotask(() => {
				this.tickCache = null;
			});
		}
		return this.tickCache;
	}

	private getCachedTickRule(collectionId: string): CollectionFilterRule {
		const cache = this.ensureTickCache();
		let rule = cache.rules.get(collectionId);
		if (!rule) {
			rule = this.getRule(collectionId);
			cache.rules.set(collectionId, rule);
		}
		return rule;
	}

	private resolveRuleMembershipSets(rule: CollectionFilterRule): { includeIds: Set<number>; excludeIds: Set<number> } {
		const cache = this.ensureTickCache();
		const key = `${rule.include.join('\0')}\x01${rule.exclude.join('\0')}`;
		const cached = cache.memberships.get(key);
		if (cached) return cached;

		const getCollSet = (id: string): Set<number> => {
			let set = cache.appIds.get(id);
			if (!set) {
				const coll = typeof collectionStore !== 'undefined' ? collectionStore.GetCollection?.(id) : null;
				set = new Set(getCollectionAppIds(coll));
				cache.appIds.set(id, set);
			}
			return set;
		};

		const union = (ids: string[]) => {
			const out = new Set<number>();
			for (const id of ids) {
				for (const appId of getCollSet(id)) out.add(appId);
			}
			return out;
		};

		const result = { includeIds: union(rule.include), excludeIds: union(rule.exclude) };
		cache.memberships.set(key, result);
		return result;
	}

	private enqueueMetricsForRule(rule: CollectionFilterRule, nativeFilter?: any): void {
		if (rule.metrics.length === 0) return;
		const streamIds = new Set<string>();
		for (const m of rule.metrics) {
			if (!isMetricStreamEnabled(m.metric)) continue;
			streamIds.add(resolveSourceStreamId(m.metric));
		}
		if (streamIds.size === 0) return;

		const { includeIds, excludeIds } = this.resolveRuleMembershipSets(rule);
		let pool: number[] = [];
		if (rule.include.length > 0) {
			pool = Array.from(includeIds);
		} else if (typeof collectionStore !== 'undefined') {
			pool = getCollectionAppIds(collectionStore.allAppsCollection);
		}

		const hasNativeFilter = Boolean(nativeFilter && !nativeFilter.bIsEmpty && typeof nativeFilter.Matches === 'function');
		const allAppsById = new Map<number, any>();
		if (typeof collectionStore !== 'undefined' && Array.isArray(collectionStore.allAppsCollection?.allApps)) {
			for (const app of collectionStore.allAppsCollection.allApps) {
				if (typeof app?.appid === 'number') allAppsById.set(app.appid, app);
			}
		}

		const candidateIds = pool.filter((id) => {
			if (excludeIds.has(id)) return false;
			const overview =
				allAppsById.get(id) ??
				(typeof appStore !== 'undefined' ? appStore.GetAppOverviewByAppID?.(id) ?? appStore.m_mapApps?.get?.(id) : null);
			if (!isPlayableGameApp(id, overview)) return false;
			if (hasNativeFilter && (!overview || !nativeFilter.Matches(overview))) return false;
			return true;
		});
		if (candidateIds.length === 0) return;
		for (const streamId of streamIds) void queueService.enqueue(candidateIds, streamId, { background: true });
	}

	private syncPollerState(rules: Record<string, CollectionFilterRule>): void {
		if (!this.isEnabled() || Object.keys(rules).length === 0) {
			this.stopPoller();
			return;
		}
		if (!this.pollTimer) {
			this.sourceFingerprints.clear();
			for (const rule of Object.values(rules)) {
				for (const refId of [...rule.include, ...rule.exclude]) {
					if (!this.sourceFingerprints.has(refId)) {
						this.sourceFingerprints.set(refId, this.computeCollectionFingerprint(refId));
					}
				}
			}
			this.pollTimer = setInterval(() => this.pollSourceCollections(), SOURCE_POLL_INTERVAL_MS);
		}
	}

	private stopPoller(): void {
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = null;
		this.sourceFingerprints.clear();
	}

	private computeCollectionFingerprint(collectionId: string): string {
		const coll = typeof collectionStore !== 'undefined' ? collectionStore.GetCollection?.(collectionId) : null;
		if (!coll) return 'missing';
		const ids = getCollectionAppIds(coll);
		let xor = 0;
		let sum = 0;
		for (const id of ids) {
			xor ^= id;
			sum = (sum + id) | 0;
		}
		return `${ids.length}:${xor}:${sum}`;
	}

	private pollSourceCollections(): void {
		if (!this.ready || !this.isEnabled()) return;
		const rules = this.getAllRules();
		const referencedIds = new Set<string>();
		for (const rule of Object.values(rules)) {
			for (const refId of [...rule.include, ...rule.exclude]) referencedIds.add(refId);
		}

		const changedSources = new Set<string>();
		for (const refId of referencedIds) {
			const nextFp = this.computeCollectionFingerprint(refId);
			const prevFp = this.sourceFingerprints.get(refId);
			if (prevFp !== undefined && prevFp !== nextFp) changedSources.add(refId);
			this.sourceFingerprints.set(refId, nextFp);
		}
		for (const trackedId of Array.from(this.sourceFingerprints.keys())) {
			if (!referencedIds.has(trackedId)) this.sourceFingerprints.delete(trackedId);
		}

		if (changedSources.size > 0) {
			this.refreshAffectedRules(rules, changedSources, true);
			return;
		}

		// Detect cloud-sync MergeFromStorageFormat replacements on pre-boot instances whose own method was locked.
		for (const [targetId, rule] of Object.entries(rules)) {
			const coll = collectionStore.GetCollection?.(targetId);
			if (coll?.bIsDynamic && coll.m_filter && !coll.m_filter[WRAPPED_FLAG]) {
				this.tickCache = null;
				this.applyRuleToCollection(targetId, rule);
			}
		}
	}
}

/**
 * Shared singleton FilterEngine instance used by Sortium injectors and lifecycle hooks.
 */
export const filterEngine = new FilterEngine();
