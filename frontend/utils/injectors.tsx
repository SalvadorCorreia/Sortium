import React from 'react';
import { afterPatch, findModule, findModuleExport, replacePatch, type Patch } from '@steambrew/client';
import { SortiumDirectionToggle } from '../ui/SortiumDirectionToggle';
import { SortiumStreamStatus } from '../ui/SortiumStreamStatus';
import {
	SortiumCollapsedFilterChips,
	SortiumFilterSideColumn,
	type FilterEditorClassMap,
	type FilterTagClassMap,
} from '../ui/SortiumFilterControls';
import { filterNativeSortOptions, formatMetricValue, getMetricValue, resolveSourceStreamId, sortApps } from './sorting';
import {
	formatMetricFilterChip,
	getFilterableMetrics,
	isCollectionFilterRuleEmpty,
} from './filtering';
import { getAvailableStreams, getSettings, saveSettings, subscribeSettings } from '../services/settings';
import { filterEngine } from '../services/filterEngine';
import { queueService } from '../services/queue';
import { logger } from '../services/logger';

let cachedSortingDropdownClass: any = null;
let cachedSortMetricMemo: any = null;
let cachedCollectionViewClass: any = null;
let cachedFilterEditorClass: any = null;
let cachedSubscriptClass: string | undefined;
let cachedIconButtonClass: string | undefined;
let cachedFilterEditorClasses: FilterEditorClassMap = {};
let cachedFilterTagClasses: FilterTagClassMap = {};

const activePatches: Patch[] = [];
const patchedTargets = new Set<string>();
const patchedSortingDropdownInstances = new Set<any>();
const patchedCollectionViewInstances = new Set<any>();
const patchedFilterEditorInstances = new Set<any>();
const autoClearedMetrics = new Set<string>();

let unsubscribeNativeDropdownSettings: (() => void) | null = null;
let unsubscribeNativeQueueUpdates: (() => void) | null = null;
let unsubscribeFilterEngineUpdates: (() => void) | null = null;
let nativeQueueThrottleTimer: ReturnType<typeof setTimeout> | null = null;
const pendingDeferredTimers = new Set<ReturnType<typeof setTimeout>>();

function scheduleDeferred(fn: () => void): void {
	const timer = setTimeout(() => {
		pendingDeferredTimers.delete(timer);
		fn();
	}, 0);
	pendingDeferredTimers.add(timer);
}

let isRenderingCollectionView = false;
let isRenderingDynamicCollection = false;
let patchedUiStoreProto: any = null;
let originalCollectionsAppFilterDesc: PropertyDescriptor | undefined;

function hasAnyActiveCustomMetric(): boolean {
	const settings = getSettings();
	if (!settings.perCollectionSort && settings.lastUsedMetric) return true;
	if (
		settings.perCollectionSort &&
		Object.values(settings.collectionSortStates || {}).some((state) => Boolean(state?.metric))
	) {
		return true;
	}
	return Object.values(settings.showcaseSortStates || {}).some((state) => Boolean(state?.metric));
}

function resolveSteamModules(): void {
	if (!cachedSortingDropdownClass) {
		cachedSortingDropdownClass = findModuleExport(
			(e: any) => typeof e === 'function' && e.prototype?.OnChange && e.toString().includes('onSortChangeCallback'),
		);
	}
	if (!cachedSortMetricMemo) {
		// Steam's ESM bundle merges Library UI into one large chunk, so resolve Millennium's dedicated internal hook for LibraryItemSortMetric.
		cachedSortMetricMemo = findModule(
			(m) => m.__millennium_internal_LibraryItemSortMetric,
		)?.__millennium_internal_LibraryItemSortMetric;
	}
	if (!cachedCollectionViewClass) {
		cachedCollectionViewClass = findModuleExport(
			(e: any) => typeof e === 'function' && e.prototype?.BindContainerRef && e.prototype?.FreezeCollection,
		);
	}
	if (!cachedFilterEditorClass) {
		cachedFilterEditorClass = findModuleExport(
			(e: any) => typeof e === 'function' && e.prototype?.GetFilterOptions && e.prototype?.OnSaveClick,
		);
	}
	if (!cachedSubscriptClass) {
		cachedSubscriptClass = findModule((m) => m.LibraryItemBoxSubscript && m.LibraryItemBox)?.LibraryItemBoxSubscript;
	}
	if (!cachedIconButtonClass) {
		const btnMod =
			findModule((m) => m.IconButton && (m.Button || m.DialogButton || m.TextButton || m.ActionButton)) ||
			findModule((m) => m.IconButton);
		cachedIconButtonClass = btnMod?.IconButton;
	}
	if (!cachedFilterEditorClasses.filters) {
		const filterMod = findModule((m) => m.FilterBucket && m.FilterArea && m.DropDownContainer);
		if (filterMod) {
			cachedFilterEditorClasses = {
				filters: filterMod.Filters,
				filterBucket: filterMod.FilterBucket,
				filterBucketLabel: filterMod.FilterBucketLabel,
				dropDownContainer: filterMod.DropDownContainer,
			};
		}
	}
	if (!cachedFilterTagClasses.filterTag) {
		const tagMod = findModule((m) => m.FilterTag && m.FiltertagSpacer);
		if (tagMod) {
			cachedFilterTagClasses = {
				filterTag: tagMod.FilterTag,
				filterTagSpacer: tagMod.FiltertagSpacer,
				filterTagError: tagMod.Error,
			};
		}
	}
}

function patchObserverRender(
	proto: any,
	trackedInstances: Set<any>,
	onRender: (instance: any, callOriginalRender: () => any) => any,
): Patch {
	const renderPatch: Patch = replacePatch(proto, 'render', function (this: any, args: any[]): any {
		trackedInstances.add(this);
		if (!this._sortiumMobxRender) {
			const self = this;
			const callInitialRender = () => {
				const origDefineProperty = Object.defineProperty;
				// MobX @observer lazily defines instance.render as non-configurable on first render; store it on _sortiumMobxRender so prototype patch stays active.
				Object.defineProperty = function (target: any, prop: PropertyKey, attributes: PropertyDescriptor) {
					if (target === self && prop === 'render' && typeof attributes.value === 'function') {
						self._sortiumMobxRender = attributes.value;
						return target;
					}
					return origDefineProperty.call(Object, target, prop, attributes);
				} as typeof Object.defineProperty;

				try {
					return renderPatch.original.apply(self, args);
				} finally {
					Object.defineProperty = origDefineProperty;
				}
			};

			return onRender(this, callInitialRender);
		}

		return onRender(this, () => this._sortiumMobxRender.apply(this, args));
	});
	return renderPatch;
}

function forceUpdateTrackedInstances(instances: Set<any>): void {
	for (const inst of Array.from(instances)) {
		try {
			if (inst?.updater?.isMounted && !inst.updater.isMounted(inst)) {
				instances.delete(inst);
				continue;
			}
			inst.forceUpdate?.();
		} catch {
			instances.delete(inst);
		}
	}
}

function forceUpdateFilterViews(): void {
	forceUpdateTrackedInstances(patchedCollectionViewInstances);
	forceUpdateTrackedInstances(patchedFilterEditorInstances);
}

function markShowcaseHeaderMemoBust(fiber: any): void {
	// Stamp both current and workInProgress pendingProps so whichever fiber commits retains
	// _sortiumBustMemo and prevents the showcase header React.memo from bailing out when its parent re-renders.
	if (fiber?.pendingProps && typeof fiber.pendingProps === 'object') {
		fiber.pendingProps._sortiumBustMemo = true;
	}
	if (fiber?.alternate?.pendingProps && typeof fiber.alternate.pendingProps === 'object') {
		fiber.alternate.pendingProps._sortiumBustMemo = true;
	}
}

function forceUpdateNativeCollectionViews(): void {
	const updatedControllers = new Set<any>();

	for (const inst of Array.from(patchedSortingDropdownInstances)) {
		try {
			if (inst?.updater?.isMounted && !inst.updater.isMounted(inst)) {
				patchedSortingDropdownInstances.delete(inst);
				continue;
			}

			// Walk up the React Fiber tree to re-render the parent collection or showcase controller
			// because React's useState(1) / SetSortBy(1) bails out when eSortBy is already 1.
			let curr = inst._reactInternals?.return || inst._reactInternalFiber?.return;
			let passedGridController = false;
			let updatedParentController = false;
			for (let depth = 0; curr && depth < 30; depth++, curr = curr.return) {
				if (Array.isArray(curr.memoizedProps?.appOverviews) || Boolean(curr.memoizedProps?.showcase)) {
					passedGridController = true;
				}
				if (passedGridController && typeof curr.stateNode?.forceUpdate === 'function') {
					if (!updatedControllers.has(curr.stateNode)) {
						updatedControllers.add(curr.stateNode);
						curr.stateNode.forceUpdate();
					}
					updatedParentController = true;
				}
			}

			if (!updatedParentController) {
				inst.forceUpdate?.();
			}
		} catch {
			patchedSortingDropdownInstances.delete(inst);
		}
	}
}

type SortingTarget =
	| { type: 'collection'; zeFiber: any; collectionId: string | null }
	| { type: 'showcase'; showcaseKey: string; showcase: any; childElements: any[] | null };

function isFreshSortArray(arr: any): boolean {
	return Array.isArray(arr) && typeof (arr as any)._sortiumStateKey === 'undefined';
}

function findCollectionId(startFiber: any): string | null {
	let curr = startFiber;
	for (let depth = 0; curr && depth < 12; depth++, curr = curr.return) {
		const id = curr.pendingProps?.strCollectionId ?? curr.memoizedProps?.strCollectionId;
		if (typeof id === 'string' && id.length > 0) {
			return id;
		}
	}
	return null;
}

function findEditorCollectionId(editorInstance: any): string | null {
	let curr = editorInstance?._reactInternals?.return || editorInstance?._reactInternalFiber?.return;
	for (let depth = 0; curr && depth < 8; depth++, curr = curr.return) {
		const coll = curr.pendingProps?.collection ?? curr.memoizedProps?.collection;
		if (typeof coll?.id === 'string' && coll.id.length > 0) {
			return coll.id;
		}
	}
	return null;
}

function extractShowcaseChildElements(siblingFiber: any): any[] | null {
	const rawProps = siblingFiber?.pendingProps ?? siblingFiber?.memoizedProps;
	const children = Array.isArray(rawProps) ? rawProps : rawProps?.children;
	if (!Array.isArray(children)) return null;
	for (const el of children) {
		if (Array.isArray(el?.props?.childElements)) {
			return el.props.childElements;
		}
	}
	return null;
}

function findSortingTarget(dropdownInstance: any): SortingTarget | null {
	let curr = dropdownInstance?._reactInternals?.return || dropdownInstance?._reactInternalFiber?.return;
	let fallbackGridFiber: any = null;
	let fallbackGridParent: any = null;
	let fallbackShowcaseTarget: SortingTarget | null = null;

	for (let depth = 0; curr && depth < 10; depth++, curr = curr.return) {
		// Check both current and workInProgress (alternate) fiber trees for the unprocessed childSections array created in this render pass.
		const sectionsA = curr.sibling?.pendingProps?.childSections ?? curr.sibling?.memoizedProps?.childSections;
		const sectionsB =
			curr.alternate?.sibling?.pendingProps?.childSections ?? curr.alternate?.sibling?.memoizedProps?.childSections;
		if (Array.isArray(sectionsA)) {
			if (isFreshSortArray(sectionsA)) {
				return { type: 'collection', zeFiber: curr.sibling, collectionId: findCollectionId(curr) };
			}
			if (!fallbackGridFiber) {
				fallbackGridFiber = curr.sibling;
				fallbackGridParent = curr;
			}
		}
		if (Array.isArray(sectionsB)) {
			if (isFreshSortArray(sectionsB)) {
				return {
					type: 'collection',
					zeFiber: curr.alternate.sibling,
					collectionId: findCollectionId(curr.alternate) ?? findCollectionId(curr),
				};
			}
			if (!fallbackGridFiber) {
				fallbackGridFiber = curr.alternate.sibling;
				fallbackGridParent = curr.alternate;
			}
		}

		// Check for Library Home Showcase header (W0) paired with a showcase grid sibling (childElements).
		const showcase = curr.pendingProps?.showcase || curr.memoizedProps?.showcase;
		if (showcase) {
			markShowcaseHeaderMemoBust(curr);
			const showcaseKey = String(showcase.nShowcaseId ?? showcase.strCollectionId ?? 'default');
			const elementsA = extractShowcaseChildElements(curr.sibling);
			const elementsB = extractShowcaseChildElements(curr.alternate?.sibling);
			if (isFreshSortArray(elementsA)) {
				return { type: 'showcase', showcaseKey, showcase, childElements: elementsA };
			}
			if (isFreshSortArray(elementsB)) {
				return { type: 'showcase', showcaseKey, showcase, childElements: elementsB };
			}
			fallbackShowcaseTarget = fallbackShowcaseTarget || {
				type: 'showcase',
				showcaseKey,
				showcase,
				childElements: elementsA || elementsB,
			};
		}
	}

	if (fallbackGridFiber) {
		return { type: 'collection', zeFiber: fallbackGridFiber, collectionId: findCollectionId(fallbackGridParent) };
	}
	return fallbackShowcaseTarget;
}

function buildSortStateKey(activeMetric: string, sortDirection: 'asc' | 'desc', nativeSortBy: number): string {
	return activeMetric
		? `${activeMetric}|${sortDirection}|${queueService.getRevision()}`
		: `native|${nativeSortBy}|${sortDirection}`;
}

function setNonEnumerableProp(target: object, key: string, value: any): void {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		configurable: true,
		enumerable: false,
	});
}

function syncShowcaseGridElements(
	childElements: any[] | null,
	activeMetric: string,
	sortDirection: 'asc' | 'desc',
	nativeSortBy: number,
): number[] {
	if (!Array.isArray(childElements) || childElements.length === 0) {
		return [];
	}

	const headerElements: any[] = [];
	const appWrappers: { appid: number; sort_as?: string; el: any; innerProps: any }[] = [];
	const nextSortBy = activeMetric || nativeSortBy;

	for (const el of childElements) {
		const innerProps = el?.props?.children?.props?.children?.props;
		const app = innerProps?.app;
		if (typeof app?.appid === 'number') {
			innerProps.sortByType = nextSortBy;
			appWrappers.push({ appid: app.appid, sort_as: app.sort_as, el, innerProps });
		} else {
			headerElements.push(el);
		}
	}

	const appIds = appWrappers.map((w) => w.appid);
	if (appWrappers.length === 0) {
		return appIds;
	}

	const stateKey = buildSortStateKey(activeMetric, sortDirection, nativeSortBy);
	if ((childElements as any)._sortiumStateKey === stateKey) {
		return appIds;
	}

	const visibleAppCount: number =
		typeof (childElements as any)._sortiumVisibleAppCount === 'number'
			? (childElements as any)._sortiumVisibleAppCount
			: appWrappers.filter((w) => !w.innerProps.bHidePortrait).length;
	setNonEnumerableProp(childElements, '_sortiumVisibleAppCount', visibleAppCount);

	let orderedWrappers = appWrappers;
	let didReorder = false;
	if (activeMetric) {
		const streamId = resolveSourceStreamId(activeMetric);
		scheduleDeferred(() => queueService.enqueue(appIds, streamId));

		orderedWrappers = sortApps(
			appWrappers,
			activeMetric,
			(appId) => queueService.getCachedData(streamId, appId),
			sortDirection,
		);
		setNonEnumerableProp(childElements, '_sortiumReversed', false);
		didReorder = true;
	} else {
		const nativeDefaultDir = nativeSortBy === 1 ? 'asc' : 'desc';
		const shouldReverse = sortDirection !== nativeDefaultDir;
		const wasReversed = Boolean((childElements as any)._sortiumReversed);
		if (shouldReverse !== wasReversed) {
			orderedWrappers = [...appWrappers].reverse();
			setNonEnumerableProp(childElements, '_sortiumReversed', shouldReverse);
			didReorder = true;
		}
	}

	if (didReorder) {
		orderedWrappers.forEach((w, idx) => {
			w.innerProps.bHidePortrait = idx >= visibleAppCount;
		});
		childElements.splice(0, childElements.length, ...headerElements, ...orderedWrappers.map((w) => w.el));
	}
	setNonEnumerableProp(childElements, '_sortiumStateKey', stateKey);
	return appIds;
}

function syncCollectionGridSections(
	zeFiber: any,
	activeMetric: string,
	sortDirection: 'asc' | 'desc',
	nativeSortBy: number,
): number[] {
	const gridProps = zeFiber?.pendingProps ?? zeFiber?.memoizedProps;
	const nextSortBy = activeMetric || nativeSortBy;
	if (zeFiber?.pendingProps && typeof zeFiber.pendingProps === 'object') {
		zeFiber.pendingProps.eSortBy = nextSortBy;
	}
	if (zeFiber?.alternate?.pendingProps && typeof zeFiber.alternate.pendingProps === 'object') {
		zeFiber.alternate.pendingProps.eSortBy = nextSortBy;
	}

	const rawOverviews = gridProps?.appOverviews;
	const appIds: number[] = Array.isArray(rawOverviews) ? rawOverviews.map((app: any) => app.appid) : [];

	const sections: any[] | undefined = gridProps?.childSections;
	if (!Array.isArray(sections) || sections.length === 0) {
		return appIds;
	}

	const stateKey = buildSortStateKey(activeMetric, sortDirection, nativeSortBy);
	if ((sections as any)._sortiumStateKey === stateKey) {
		return appIds;
	}

	if (activeMetric) {
		const streamId = resolveSourceStreamId(activeMetric);
		if (appIds.length > 0) {
			// Defer queue enqueue out of React's render phase to prevent synchronous listener re-entrancy.
			scheduleDeferred(() => queueService.enqueue(appIds, streamId));
		}

		const allItems = sections.flatMap((sec: any) => sec?.children || []);
		if (allItems.length === 0) {
			setNonEnumerableProp(sections, '_sortiumStateKey', stateKey);
			return appIds;
		}

		const sortedItems = sortApps(
			allItems,
			activeMetric,
			(appId) => queueService.getCachedData(streamId, appId),
			sortDirection,
		);

		const template = sections[0];
		const nextSections: any[] = [];
		let currentSectionName: string | undefined;

		for (const item of sortedItems) {
			const appId = item?.m_overview?.appid;
			const value = getMetricValue(activeMetric, queueService.getCachedData(streamId, appId), appId);
			const sectionName = formatMetricValue(
				value,
				activeMetric,
				queueService.getEntryState(streamId, appId),
				'section',
				appId,
			);

			if (sectionName !== currentSectionName || nextSections.length === 0) {
				nextSections.push({
					...template,
					subSectionName: sectionName,
					children: [],
					hideHeaderIfEmpty: false,
					sectionIndex: nextSections.length,
					refSection: React.createRef(),
					refItemsPerRow: React.createRef(),
				});
				currentSectionName = sectionName;
			}
			nextSections[nextSections.length - 1].children.push(item);
		}

		sections.splice(0, sections.length, ...nextSections);
		setNonEnumerableProp(sections, '_sortiumReversed', false);
		setNonEnumerableProp(sections, '_sortiumStateKey', stateKey);
		return appIds;
	}

	const nativeDefaultDir = nativeSortBy === 1 ? 'asc' : 'desc';
	const shouldReverse = sortDirection !== nativeDefaultDir;
	const wasReversed = Boolean((sections as any)._sortiumReversed);
	if (shouldReverse !== wasReversed) {
		sections.reverse();
		sections.forEach((sec: any, idx: number) => {
			sec?.children?.reverse?.();
			if (sec) sec.sectionIndex = idx;
		});
		setNonEnumerableProp(sections, '_sortiumReversed', shouldReverse);
	}
	setNonEnumerableProp(sections, '_sortiumStateKey', stateKey);
	return appIds;
}

function persistSortState(
	target: SortingTarget,
	nextMetric: string | undefined,
	nextDirection: 'asc' | 'desc' | '',
	nextNativeSortBy?: number,
): Promise<boolean> {
	const current = getSettings();
	if (target.type === 'showcase') {
		const prevMetric = current.showcaseSortStates?.[target.showcaseKey]?.metric || '';
		return saveSettings({
			...current,
			showcaseSortStates: {
				...(current.showcaseSortStates || {}),
				[target.showcaseKey]: {
					metric: nextMetric ?? prevMetric,
					sortDirection: nextDirection,
				},
			},
		});
	}

	if (current.perCollectionSort && target.collectionId) {
		const prev = current.collectionSortStates?.[target.collectionId];
		const resolvedMetric = nextMetric ?? prev?.metric ?? '';
		const resolvedNative = resolvedMetric ? undefined : (nextNativeSortBy ?? prev?.nativeSortBy);
		return saveSettings({
			...current,
			collectionSortStates: {
				...(current.collectionSortStates || {}),
				[target.collectionId]: {
					metric: resolvedMetric,
					sortDirection: nextDirection,
					...(resolvedNative !== undefined ? { nativeSortBy: resolvedNative } : {}),
				},
			},
		});
	}

	return saveSettings({
		...current,
		...(nextMetric !== undefined ? { lastUsedMetric: nextMetric } : {}),
		sortDirection: nextDirection,
	});
}

interface ResolvedTargetState {
	targetKey: string;
	activeMetric: string;
	persistedDirection: 'asc' | 'desc' | '';
	savedNativeSortBy: number | undefined;
	usePerCollection: boolean;
}

function resolveTargetState(target: SortingTarget): ResolvedTargetState {
	const settings = getSettings();
	if (target.type === 'showcase') {
		const saved = settings.showcaseSortStates?.[target.showcaseKey];
		return {
			targetKey: target.showcaseKey,
			activeMetric: saved?.metric || '',
			persistedDirection: saved?.sortDirection || '',
			savedNativeSortBy: undefined,
			usePerCollection: false,
		};
	}

	if (settings.perCollectionSort && target.collectionId) {
		const saved = settings.collectionSortStates?.[target.collectionId];
		return {
			targetKey: `collection:${target.collectionId}`,
			activeMetric: saved?.metric || '',
			persistedDirection: saved?.sortDirection || '',
			savedNativeSortBy: saved?.nativeSortBy,
			usePerCollection: true,
		};
	}

	return {
		targetKey: 'collection',
		activeMetric: settings.lastUsedMetric,
		persistedDirection: settings.sortDirection,
		savedNativeSortBy: undefined,
		usePerCollection: false,
	};
}

function transformSortingDropdownVdom(instance: any, vdom: any): any {
	const dropdownEl = vdom?.props?.children?.[1];
	const target = findSortingTarget(instance);
	// Restrict dropdown injection to library collection grids and home showcases so Settings -> Storage stays untouched.
	if (!target || !Array.isArray(dropdownEl?.props?.rgOptions)) {
		patchedSortingDropdownInstances.delete(instance);
		return vdom;
	}

	// Preserve original unfiltered options on a custom prop so re-enabled metrics can be restored without remounting.
	const fullOptions = dropdownEl.props._sortiumFullOptions || dropdownEl.props.rgOptions;
	const origOnChange = dropdownEl.props._sortiumOrigOnChange || dropdownEl.props.onChange;
	const filteredOptions = filterNativeSortOptions(fullOptions);

	const isShowcase = target.type === 'showcase';
	const targetState = resolveTargetState(target);
	const { targetKey, persistedDirection, savedNativeSortBy, usePerCollection } = targetState;
	let activeMetric = targetState.activeMetric;
	let metricWasCleared = false;
	if (activeMetric && getAvailableStreams().length > 0 && !filteredOptions.some((opt) => opt.data === activeMetric)) {
		const staleKey = `${targetKey}:${activeMetric}`;
		activeMetric = '';
		metricWasCleared = true;
		// Attempt disk persistence once per stale metric; release guard on success so future disables still persist.
		if (!autoClearedMetrics.has(staleKey)) {
			autoClearedMetrics.add(staleKey);
			scheduleDeferred(() => {
				void persistSortState(target, '', '').then((saved) => {
					if (saved) {
						autoClearedMetrics.delete(staleKey);
					}
				});
			});
		}
	}

	const restoredNativeSortBy =
		usePerCollection &&
		!activeMetric &&
		typeof savedNativeSortBy === 'number' &&
		filteredOptions.some((opt) => opt.data === savedNativeSortBy)
			? savedNativeSortBy
			: undefined;

	const desiredSelection = activeMetric || restoredNativeSortBy || dropdownEl.props.selectedOption;
	const resolvedOption =
		filteredOptions.find((opt) => opt.data === desiredSelection) || filteredOptions[0];
	const resolvedSelection = resolvedOption?.data;

	const rawFallbackSortBy = isShowcase ? target.showcase?.eSortBy : target.zeFiber?.pendingProps?.eSortBy;
	const fallbackSortBy = typeof rawFallbackSortBy === 'number' ? rawFallbackSortBy : 1;
	const nativeSortBy =
		typeof dropdownEl.props.selectedOption === 'number' ? dropdownEl.props.selectedOption : fallbackSortBy;

	const defaultDirection: 'asc' | 'desc' =
		resolvedOption?.defaultDir || (resolvedSelection === 1 ? 'asc' : 'desc');
	const activeSortDirection: 'asc' | 'desc' = (!metricWasCleared && persistedDirection) || defaultDirection;

	const needsNativeRestore =
		restoredNativeSortBy !== undefined &&
		dropdownEl.props.selectedOption !== restoredNativeSortBy &&
		typeof origOnChange === 'function';

	if (activeMetric && dropdownEl.props.selectedOption !== 1 && typeof origOnChange === 'function') {
		scheduleDeferred(() => {
			const liveTarget = findSortingTarget(instance);
			if (!liveTarget || resolveTargetState(liveTarget).targetKey === targetKey) {
				origOnChange({ data: 1 });
			}
		});
	} else if (needsNativeRestore) {
		// Restore this collection's native Steam eSortBy when navigating back from a custom-sorted collection.
		scheduleDeferred(() => {
			const liveTarget = findSortingTarget(instance);
			if (!liveTarget || resolveTargetState(liveTarget).targetKey === targetKey) {
				origOnChange({ data: restoredNativeSortBy });
			}
		});
	}

	let collectionAppIds: number[] = [];
	if (target.type === 'showcase') {
		collectionAppIds = syncShowcaseGridElements(target.childElements, activeMetric, activeSortDirection, nativeSortBy);
	} else if (!needsNativeRestore) {
		collectionAppIds = syncCollectionGridSections(target.zeFiber, activeMetric, activeSortDirection, nativeSortBy);
	}

	dropdownEl.props._sortiumFullOptions = fullOptions;
	dropdownEl.props._sortiumOrigOnChange = origOnChange;
	dropdownEl.props.rgOptions = filteredOptions;
	dropdownEl.props.selectedOption = resolvedSelection;
	dropdownEl.props.onChange = (option: any, ...args: any[]) => {
		// Re-resolve live target at click time so sidebar navigation cannot save under the previous collection's ID.
		const liveTarget = findSortingTarget(instance) || target;
		const liveTargetKey = resolveTargetState(liveTarget).targetKey;
		const isCustom = typeof option?.data === 'string';
		const nextMetric = isCustom ? option.data : '';
		const nextDirection = option?.defaultDir || (option?.data === 1 ? 'asc' : 'desc');
		const nextNativeSortBy = !isCustom && typeof option?.data === 'number' ? option.data : undefined;
		if (nextMetric) {
			autoClearedMetrics.delete(`${liveTargetKey}:${nextMetric}`);
		}
		persistSortState(liveTarget, nextMetric, nextDirection, nextNativeSortBy);

		if (typeof origOnChange === 'function') {
			origOnChange(isCustom ? { ...option, data: 1 } : option, ...args);
		}
	};

	vdom.props.children.splice(
		2,
		vdom.props.children.length - 2,
		<SortiumDirectionToggle
			direction={activeSortDirection}
			className={cachedIconButtonClass}
			onToggle={() => {
				const liveTarget = findSortingTarget(instance) || target;
				const liveState = resolveTargetState(liveTarget);
				const liveIsSameTarget = liveState.targetKey === targetKey;
				const liveMetric = liveIsSameTarget ? activeMetric : liveState.activeMetric;
				const liveNative = liveIsSameTarget
					? nativeSortBy
					: (liveState.savedNativeSortBy ?? nativeSortBy);
				const liveDefaultDir: 'asc' | 'desc' = liveMetric
					? (filteredOptions.find((opt) => opt.data === liveMetric)?.defaultDir || 'desc')
					: (liveNative === 1 ? 'asc' : 'desc');
				const currentDirection: 'asc' | 'desc' = liveIsSameTarget
					? activeSortDirection
					: (liveState.persistedDirection || liveDefaultDir);
				const nextDirection = currentDirection === 'asc' ? 'desc' : 'asc';
				const keepMetric = liveTarget.type === 'showcase' || liveState.usePerCollection ? liveMetric : undefined;
				const keepNative = liveState.usePerCollection && !liveMetric ? liveNative : undefined;
				persistSortState(liveTarget, keepMetric, nextDirection, keepNative);
			}}
		/>,
	);

	if (activeMetric) {
		const streamId = resolveSourceStreamId(activeMetric);
		const resolvedCount = collectionAppIds.filter((id) => queueService.hasCacheEntry(streamId, id)).length;

		vdom.props.children.push(
			<SortiumStreamStatus
				resolvedCount={resolvedCount}
				totalCount={collectionAppIds.length}
				isRateLimited={queueService.getStreamState(streamId) === 'RATE_LIMITED'}
				retryAfterSeconds={queueService.getRateLimitRemaining(streamId)}
				isPaced={queueService.isStreamPaced(streamId)}
				steadySeconds={queueService.getStreamSteadySeconds(streamId)}
				className={cachedIconButtonClass}
			/>,
		);
	}

	return vdom;
}

function transformCollectionViewVdom(instance: any, vdom: any): any {
	const collectionId = instance?.props?.collectionId;
	if (!collectionId || typeof collectionStore === 'undefined') return vdom;

	const collection = collectionStore.GetCollection?.(collectionId);
	if (!collection) return vdom;

	const dropTargetChildren = vdom?.props?.children?.props?.children;
	if (!Array.isArray(dropTargetChildren)) return vdom;

	// User collections clone collectionsAppFilter via new AppFilter(ToStorageFormat()), which drops a pending Sortium rule wrapper.
	if (
		getSettings().syncSidebarFilter !== false &&
		!collection.bFiltersOnGameListAppType &&
		typeof uiStore !== 'undefined' &&
		!(collection.bIsDynamic && uiStore.isCollectionEditorOpen) &&
		uiStore.BIsSearchActive?.() &&
		filterEngine.hasActivePendingRule()
	) {
		const gridEl = dropTargetChildren[2]?.props?.children;
		if (Array.isArray(gridEl?.props?.appOverviews)) {
			const originalList = gridEl.props.appOverviews;
			const filtered = originalList.filter((app: any) => filterEngine.matchesPendingRule(app?.appid));
			if (filtered.length !== originalList.length) {
				gridEl.props.appOverviews = filtered;
				const totalCount = Array.isArray(collection.visibleApps) ? collection.visibleApps.length : originalList.length;
				const countEl = dropTargetChildren[0]?.props?.children?.[1];
				if (countEl?.props) {
					countEl.props.children =
						filtered.length === totalCount ? ` (${filtered.length})` : ` (${filtered.length}/${totalCount})`;
				}
			}
		}
	}

	// Append native-styled Sortium summary chips beside Steam's GetCollectionFilterTags pills.
	if (filterEngine.isEnabled() && collection.bIsDynamic) {
		const rule = filterEngine.getRule(collectionId);
		if (!isCollectionFilterRuleEmpty(rule)) {
			const tagStripChildren = dropTargetChildren[1]?.props?.children?.[0]?.props?.children?.[0]?.props?.children;
			if (Array.isArray(tagStripChildren)) {
				const isEditorOpen = Boolean(typeof uiStore !== 'undefined' && uiStore.isCollectionEditorOpen);
				tagStripChildren.push(
					<SortiumCollapsedFilterChips
						key="sortium-filter-chips"
						includeChips={rule.include.map((id) => ({ id, label: filterEngine.getCollectionName(id) }))}
						excludeChips={rule.exclude.map((id) => ({ id, label: filterEngine.getCollectionName(id) }))}
						metricChips={rule.metrics.map((metricRule, index) => ({
							index,
							label: formatMetricFilterChip(metricRule),
						}))}
						isEditorOpen={isEditorOpen}
						classes={cachedFilterTagClasses}
						onRemoveInclude={(id) => filterEngine.removeCollectionRef(collectionId, 'include', id)}
						onRemoveExclude={(id) => filterEngine.removeCollectionRef(collectionId, 'exclude', id)}
						onRemoveMetric={(index) => filterEngine.removeMetricPredicate(collectionId, index)}
					/>,
				);
			}
		}
	}

	return vdom;
}

function transformFilterEditorVdom(instance: any, vdom: any): any {
	if (!filterEngine.isEnabled()) return vdom;
	const appFilter = instance?.props?.appFilter;
	// Exclude GamepadUI's modal filter editor, which binds directly to collectionsAppFilter.
	if (typeof uiStore !== 'undefined' && appFilter && appFilter === uiStore.collectionsAppFilter) {
		return vdom;
	}

	const isExistingDynamicEditor = Boolean(instance?.props?.bHideSaveButton);
	const targetCollectionId = isExistingDynamicEditor ? findEditorCollectionId(instance) : null;
	if (isExistingDynamicEditor && !targetCollectionId) {
		return vdom;
	}

	const rootChildren = vdom?.props?.children;
	if (!Array.isArray(rootChildren)) return vdom;

	const filtersEl = rootChildren.find(
		(child: any) =>
			typeof child?.props?.className === 'string' &&
			cachedFilterEditorClasses.filters &&
			child.props.className.includes(cachedFilterEditorClasses.filters),
	);
	if (!Array.isArray(filtersEl?.props?.children)) return vdom;

	const rule = targetCollectionId ? filterEngine.getRule(targetCollectionId) : filterEngine.getPendingRule();
	const collections = filterEngine.getSelectableCollections(targetCollectionId || undefined);
	const cycleBlockedIds = new Set<string>();
	if (targetCollectionId) {
		for (const coll of collections) {
			if (filterEngine.wouldCreateCycle(targetCollectionId, coll.id)) {
				cycleBlockedIds.add(coll.id);
			}
		}
	}

	const metricOptions = getFilterableMetrics();

	filtersEl.props.children.push(
		<SortiumFilterSideColumn
			key="sortium-filter-column"
			includeIds={rule.include}
			excludeIds={rule.exclude}
			metrics={rule.metrics}
			collections={collections}
			cycleBlockedIds={cycleBlockedIds}
			metricOptions={metricOptions}
			classes={cachedFilterEditorClasses}
			onAddCollection={(bucket, refId) => filterEngine.addCollectionRef(targetCollectionId, bucket, refId, appFilter)}
			onRemoveCollection={(bucket, refId) =>
				filterEngine.removeCollectionRef(targetCollectionId, bucket, refId, appFilter)
			}
			onAddMetric={(predicate) => filterEngine.addMetricPredicate(targetCollectionId, predicate, appFilter)}
			onRemoveMetric={(index) => filterEngine.removeMetricPredicate(targetCollectionId, index, appFilter)}
		/>,
	);

	return vdom;
}

function installSidebarFilterSyncPatch(): void {
	if (patchedUiStoreProto || typeof uiStore === 'undefined') return;
	const proto = Object.getPrototypeOf(uiStore);
	const desc = Object.getOwnPropertyDescriptor(proto, 'collectionsAppFilter');
	if (!desc?.get || !desc.configurable) return;

	patchedUiStoreProto = proto;
	originalCollectionsAppFilterDesc = desc;
	const origGet = desc.get;

	Object.defineProperty(proto, 'collectionsAppFilter', {
		configurable: true,
		enumerable: desc.enumerable,
		get() {
			const nativeFilter = origGet.call(this);
			// Redirect only while Collection View renders so Library Home Showcases remain isolated from sidebar search.
			// Steam's isCollectionEditorOpen is global and persists across navigation, so only pause when viewing a dynamic collection.
			// Compare m_currentAppFilter against nativeFilter directly instead of calling BIsSearchActive() to avoid re-entering this getter.
			if (
				isRenderingCollectionView &&
				getSettings().syncSidebarFilter !== false &&
				!(isRenderingDynamicCollection && this.isCollectionEditorOpen) &&
				this.m_currentAppFilter &&
				this.m_currentAppFilter !== nativeFilter
			) {
				return this.m_currentAppFilter;
			}
			return nativeFilter;
		},
		set: desc.set,
	});
}

function uninstallSidebarFilterSyncPatch(): void {
	if (patchedUiStoreProto && originalCollectionsAppFilterDesc) {
		Object.defineProperty(patchedUiStoreProto, 'collectionsAppFilter', originalCollectionsAppFilterDesc);
	}
	patchedUiStoreProto = null;
	originalCollectionsAppFilterDesc = undefined;
	isRenderingCollectionView = false;
	isRenderingDynamicCollection = false;
}

/**
 * Hooks Steam's native SortingDropDown, LibraryItemSortMetric, Collection View, and Filter Editor components.
 * Takes no arguments and returns nothing.
 * Patches component methods in place and subscribes mounted views to settings, filter engine, and queue updates.
 */
export function injectNativeSortingDropdown() {
	try {
		resolveSteamModules();

		if (cachedSortingDropdownClass?.prototype && !patchedTargets.has('kL')) {
			// Ensure SortingDropDown re-renders whenever the collection controller re-renders (e.g. when switching collections while eSortBy stays 1).
			activePatches.push(
				replacePatch(cachedSortingDropdownClass.prototype, 'shouldComponentUpdate', () => true),
			);
			activePatches.push(
				patchObserverRender(
					cachedSortingDropdownClass.prototype,
					patchedSortingDropdownInstances,
					(instance, callOriginal) => transformSortingDropdownVdom(instance, callOriginal()),
				),
			);
			patchedTargets.add('kL');
		}

		if (cachedCollectionViewClass?.prototype && !patchedTargets.has('h3')) {
			installSidebarFilterSyncPatch();
			activePatches.push(
				patchObserverRender(
					cachedCollectionViewClass.prototype,
					patchedCollectionViewInstances,
					(instance, callOriginal) => {
						if (!patchedUiStoreProto) {
							installSidebarFilterSyncPatch();
						}
						const renderedColl =
							instance?.props?.collectionId && typeof collectionStore !== 'undefined'
								? collectionStore.GetCollection?.(instance.props.collectionId)
								: null;
						let vdom: any;
						isRenderingCollectionView = true;
						isRenderingDynamicCollection = Boolean(renderedColl?.bIsDynamic);
						try {
							vdom = callOriginal();
						} finally {
							isRenderingCollectionView = false;
							isRenderingDynamicCollection = false;
						}
						return transformCollectionViewVdom(instance, vdom);
					},
				),
			);
			patchedTargets.add('h3');
		}

		if (cachedFilterEditorClass?.prototype && !patchedTargets.has('bL')) {
			activePatches.push(
				patchObserverRender(
					cachedFilterEditorClass.prototype,
					patchedFilterEditorInstances,
					(instance, callOriginal) => transformFilterEditorVdom(instance, callOriginal()),
				),
			);
			patchedTargets.add('bL');
		}

		if (cachedSortMetricMemo?.type && cachedSubscriptClass && !patchedTargets.has('Lma')) {
			activePatches.push(
				afterPatch(cachedSortMetricMemo, 'type', ([props]: [any], vdom: any) => {
					const activeMetric = typeof props?.sortByType === 'string' ? props.sortByType : '';
					// Context 1 (InCollection) restricts subscript badges to collection grid and showcase capsules.
					if (!activeMetric || props?.context !== 1 || typeof props?.app?.appid !== 'number') {
						return vdom;
					}

					const streamId = resolveSourceStreamId(activeMetric);
					const appId = props.app.appid;
					const value = getMetricValue(activeMetric, queueService.getCachedData(streamId, appId), appId);
					const metricText = formatMetricValue(
						value,
						activeMetric,
						queueService.getEntryState(streamId, appId),
						'badge',
						appId,
					);

					return (
						<div id={props.id} className={cachedSubscriptClass} onClick={props.onClick}>
							{metricText}
						</div>
					);
				}),
			);
			patchedTargets.add('Lma');
		}

		if (!unsubscribeNativeDropdownSettings) {
			unsubscribeNativeDropdownSettings = subscribeSettings(() => {
				forceUpdateNativeCollectionViews();
				forceUpdateFilterViews();
			});
		}

		if (!unsubscribeFilterEngineUpdates) {
			unsubscribeFilterEngineUpdates = filterEngine.subscribe(forceUpdateFilterViews);
		}

		if (!unsubscribeNativeQueueUpdates) {
			unsubscribeNativeQueueUpdates = queueService.subscribe(() => {
				if (!hasAnyActiveCustomMetric() || nativeQueueThrottleTimer) return;
				nativeQueueThrottleTimer = setTimeout(() => {
					nativeQueueThrottleTimer = null;
					if (hasAnyActiveCustomMetric()) {
						forceUpdateNativeCollectionViews();
					}
				}, 1000);
			});
		}
	} catch (err) {
		logger.error('Failed to inject native Steam hooks:', err);
	}
}

function cleanupObserverInstances(instances: Set<any>): void {
	for (const inst of instances) {
		try {
			// Restore the captured reactive render onto mounted instances so MobX keeps its single Reaction instead of re-initializing.
			if (typeof inst._sortiumMobxRender === 'function' && !Object.prototype.hasOwnProperty.call(inst, 'render')) {
				Object.defineProperty(inst, 'render', {
					value: inst._sortiumMobxRender,
					configurable: true,
					writable: true,
				});
			}
			delete inst._sortiumMobxRender;
		} catch {}
	}
	instances.clear();
}

/**
 * Restores patched Steam prototypes, memo components, getters, and subscriptions registered by Sortium injectors.
 * Takes no arguments and returns nothing.
 * Cleans up active @steambrew/client patches and listeners when tearing down or resetting views.
 */
export function cleanupInjectors() {
	try {
		for (const timer of pendingDeferredTimers) {
			clearTimeout(timer);
		}
		pendingDeferredTimers.clear();
		if (nativeQueueThrottleTimer) {
			clearTimeout(nativeQueueThrottleTimer);
			nativeQueueThrottleTimer = null;
		}
		unsubscribeNativeQueueUpdates?.();
		unsubscribeNativeQueueUpdates = null;
		unsubscribeNativeDropdownSettings?.();
		unsubscribeNativeDropdownSettings = null;
		unsubscribeFilterEngineUpdates?.();
		unsubscribeFilterEngineUpdates = null;

		activePatches.splice(0).forEach((patch) => patch.unpatch());
		patchedTargets.clear();
		uninstallSidebarFilterSyncPatch();

		cleanupObserverInstances(patchedSortingDropdownInstances);
		cleanupObserverInstances(patchedCollectionViewInstances);
		cleanupObserverInstances(patchedFilterEditorInstances);
		autoClearedMetrics.clear();
	} catch (err) {
		logger.warn('Failed to restore native patches cleanly:', err);
	}
}
