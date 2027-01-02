import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const TMP_OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'sortium-fe-test-'));
const NOW = Math.floor(Date.now() / 1000);

let savedDiskSettings = {
	enabledStreams: { steam: true, hltb: true, sh: true, calc: false },
	enabledMetrics: {
		steam_1: true,
		steam_5: true,
		hltb_main: true,
		sh_median: true,
		calc_story_remaining: true,
		calc_complete_remaining: true,
		calc_completion_progress: true,
		calc_points_per_hour: true,
		calc_achievements_per_hour: true,
	},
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
let failNextSave = false;
let failAllSaves = false;
let failNextCacheBatch = false;
let customFetchHandler = null;
let getSettingsDelayMs = 0;
let getSettingsCalls = 0;
let saveCalls = 0;
const appendPayloads = [];
const fetchPayloads = [];
const cachedDiskData = {
	'440': { data: { story: 120 }, fetchedAt: NOW, error: false },
	'620': { data: { story: 600 }, fetchedAt: NOW, error: false },
	'940': { data: { story: 240 }, fetchedAt: NOW - 45 * 24 * 60 * 60, error: false },
	'941': { data: null, fetchedAt: NOW - 45 * 24 * 60 * 60, error: false },
	'943': { data: { story: 510 }, fetchedAt: NOW - 45 * 24 * 60 * 60, error: false },
};

const rpcHandlers = {
	GetAvailableStreams: async () =>
		JSON.stringify({
			success: true,
			data: [
				{
					id: 'steam',
					name: 'Steam',
					tag: 'STEAM',
					native: true,
					supportsNonSteam: false,
					metrics: [
						{ id: 'steam_1', name: 'Alphabetical', type: 'native', defaultDir: 'asc' },
						{ id: 'steam_5', name: 'Last Played', type: 'native', defaultDir: 'desc' },
					],
				},
				{
					id: 'hltb',
					name: 'HowLongToBeat',
					tag: 'HLTB',
					detailsLabel: 'Show sync & source details',
					description: 'Augmented Steam primary with HLTB fallback.',
					delay: 10,
					quota: { requests: 180, windowSeconds: 3600, burst: 60, steadySeconds: 30 },
					native: false,
					supportsNonSteam: true,
					metrics: [{ id: 'hltb_main', name: 'Main Story', type: 'time', defaultDir: 'desc' }],
				},
				{
					id: 'sh',
					name: 'Steam Hunters',
					tag: 'SH',
					delay: 10,
					native: false,
					supportsNonSteam: false,
					metrics: [{ id: 'sh_median', name: 'Median Time', type: 'time', defaultDir: 'desc' }],
				},
				{
					id: 'calc',
					name: 'Arithmetic (Experimental)',
					tag: 'CALC',
					native: false,
					derived: true,
					defaultEnabled: false,
					supportsNonSteam: false,
					metrics: [
						{ id: 'calc_story_remaining', name: 'Main Story Remaining', description: 'Story time minus playtime', type: 'time_remaining', defaultDir: 'asc', sourceStream: 'hltb' },
						{ id: 'calc_complete_remaining', name: 'Completionist Remaining', description: 'Blended time and achievement estimate', type: 'time_remaining', defaultDir: 'asc', sourceStream: 'hltb' },
						{ id: 'calc_completion_progress', name: 'Est. Completion Progress', description: 'Blended achievement and playtime %', type: 'progress', defaultDir: 'desc', sourceStream: 'hltb' },
						{ id: 'calc_points_per_hour', name: 'Hunter Points / Hour', description: 'Points per median hour', type: 'rate', defaultDir: 'desc', sourceStream: 'sh' },
						{ id: 'calc_achievements_per_hour', name: 'Achievements / Hour', description: 'Achievements per median hour', type: 'rate_count', defaultDir: 'desc', sourceStream: 'sh' },
					],
				},
			],
		}),
	GetSettings: async () => {
		getSettingsCalls += 1;
		if (getSettingsDelayMs > 0) {
			await new Promise((r) => setTimeout(r, getSettingsDelayMs));
		}
		return JSON.stringify({ success: true, data: savedDiskSettings });
	},
	SaveSettings: async ({ settings_json }) => {
		saveCalls += 1;
		if (failAllSaves || failNextSave) {
			failNextSave = false;
			return JSON.stringify({ success: false, error: 'simulated disk error' });
		}
		savedDiskSettings = JSON.parse(settings_json);
		return JSON.stringify({ success: true });
	},
	GetCacheBatch: async ({ args_json }) => {
		if (failNextCacheBatch) {
			failNextCacheBatch = false;
			return JSON.stringify({ success: false, error: 'simulated cache batch error' });
		}
		const { app_ids } = JSON.parse(args_json);
		const data = {};
		for (const id of app_ids) {
			if (cachedDiskData[id]) data[id] = cachedDiskData[id];
		}
		return JSON.stringify({ success: true, data });
	},
	AppendToCache: async ({ args_json }) => {
		appendPayloads.push(JSON.parse(args_json));
		return JSON.stringify({ success: true });
	},
	FetchStreamData: async ({ args_json }) => {
		const parsed = JSON.parse(args_json);
		fetchPayloads.push(parsed);
		if (customFetchHandler) {
			const result = await customFetchHandler(parsed);
			return JSON.stringify(result);
		}
		return JSON.stringify({ success: true, result: { data: { story: 300 }, error: false, status: 200 } });
	},
};

class MockSortingDropDown {
	OnChange(opt) {
		this.props.onSortChangeCallback(opt.data);
	}
	shouldComponentUpdate() {
		return false;
	}
	render() {
		// Mirror Steam's MobX @observer lazily defining a non-configurable instance render on mount.
		const self = this;
		const reactiveRender = () => ({
			type: 'div',
			props: {
				children: [
					{ type: 'div', props: { children: 'SORT BY' } },
					{
						type: 'Dropdown',
						props: {
							rgOptions: [
								{ label: 'Alphabetical', data: 1 },
								{ label: 'Last Played', data: 5 },
							],
							selectedOption: self.props.initialValue,
							onChange: (opt) => self.OnChange(opt),
						},
					},
				],
			},
		});
		Object.defineProperty(this, 'render', { value: reactiveRender, configurable: false, writable: false });
		return reactiveRender();
	}
}

const MockUnrelatedMemo = {
	type: () => ({ type: 'div', props: { children: 'unrelated-redux-connect' } }),
};

const MockSortMetricMemo = {
	type: (props) => (typeof props?.sortByType === 'number' && props.sortByType !== 1 ? { type: 'div', props: { children: 'native' } } : null),
};

class MockCollectionView {
	BindContainerRef() {}
	FreezeCollection() {}
	render() {
		const self = this;
		const reactiveRender = () => {
			const coll = global.collectionStore?.GetCollection?.(self.props.collectionId);
			const activeFilter = global.uiStore?.collectionsAppFilter;
			const apps = (coll?.visibleApps || []).filter((app) => activeFilter?.Matches(app) !== false);
			const total = (coll?.visibleApps || []).length;
			const countText = apps.length === total ? ` (${apps.length})` : ` (${apps.length}/${total})`;
			return {
				type: 'ScrollPanel',
				props: {
					children: {
						type: 'DropTarget',
						props: {
							children: [
								{ type: 'Header', props: { children: [{ type: 'div', props: { children: coll?.displayName } }, { type: 'SectionCount', props: { children: countText } }] } },
								coll?.bIsDynamic
									? {
											type: 'Fragment',
											props: {
												children: [
													{
														type: 'div',
														props: {
															children: [{ type: 'div', props: { children: [{ type: 'NativeTag', props: {} }] } }],
														},
													},
													{ type: 'EditorWrapper', props: { collection: coll } },
												],
											},
										}
									: false,
								{ type: 'Provider', props: { children: { type: 'Grid', props: { appOverviews: apps } } } },
							],
						},
					},
				},
			};
		};
		Object.defineProperty(this, 'render', { value: reactiveRender, configurable: false, writable: false });
		return reactiveRender();
	}
}

class MockFilterEditor {
	GetFilterOptions() {
		return [];
	}
	OnSaveClick() {}
	render() {
		const reactiveRender = () => ({
			type: 'div',
			props: {
				children: [
					false,
					{ type: 'div', props: { className: 'filters-cls', children: [] } },
					{
						type: 'div',
						props: {
							className: 'search-boxes-cls',
							'flow-children': 'column',
							children: [
								{ type: 'StoreTags', props: {} },
								{ type: 'Friends', props: {} },
							],
						},
					},
					false,
					{ type: 'Buttons', props: {} },
				],
			},
		});
		Object.defineProperty(this, 'render', { value: reactiveRender, configurable: false, writable: false });
		return reactiveRender();
	}
}

function makePatch(obj, prop, fn, mode) {
	const orig = obj[prop];
	obj[prop] = function (...args) {
		if (mode === 'replace') return fn.call(this, args);
		if (mode === 'before') {
			fn.call(this, args);
			return orig.apply(this, args);
		}
		return fn.call(this, args, orig.apply(this, args));
	};
	return {
		original: orig,
		unpatch: () => {
			obj[prop] = orig;
		},
	};
}

function makeShowcaseElements() {
	return [
		{ props: { children: { props: { children: { props: { app: { appid: 440, sort_as: 'aaa' }, sortByType: 1, bHidePortrait: false } } } } } },
		{ props: { children: { props: { children: { props: { app: { appid: 620, sort_as: 'bbb' }, sortByType: 1, bHidePortrait: false } } } } } },
	];
}

function getShowcaseAppId(el) {
	return el.props.children.props.children.props.app.appid;
}

function makeShowcaseFiber(nShowcaseId, eSortBy, childElements, alternate = null) {
	return {
		pendingProps: { showcase: { nShowcaseId, eSortBy } },
		memoizedProps: alternate?.memoizedProps ?? null,
		sibling: { pendingProps: [{ props: { childElements } }] },
		alternate,
	};
}

const origModuleLoad = Module._load;
let settingsMod;
let queueMod;
let sortingMod;
let filteringMod;
let filterEngineMod;
let injectorsMod;

before(async () => {
	const tscBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsc');
	execFileSync(
		tscBin,
		[
			'--outDir',
			TMP_OUT,
			'--module',
			'commonjs',
			'--moduleResolution',
			'node',
			'--target',
			'es2022',
			'--jsx',
			'react-jsx',
			'--esModuleInterop',
			'--skipLibCheck',
			path.join(ROOT_DIR, 'frontend/env.d.ts'),
			path.join(ROOT_DIR, 'frontend/services/logger.ts'),
			path.join(ROOT_DIR, 'frontend/services/settings.ts'),
			path.join(ROOT_DIR, 'frontend/services/queue.ts'),
			path.join(ROOT_DIR, 'frontend/utils/sorting.ts'),
			path.join(ROOT_DIR, 'frontend/utils/filtering.ts'),
			path.join(ROOT_DIR, 'frontend/services/filterEngine.ts'),
			path.join(ROOT_DIR, 'frontend/ui/SortiumFilterControls.tsx'),
			path.join(ROOT_DIR, 'frontend/utils/injectors.tsx'),
		],
		{ cwd: ROOT_DIR, stdio: 'pipe' },
	);

	Module._load = function (request) {
		if (request === '@steambrew/client') {
			return {
				callable: (name) => (args) => rpcHandlers[name](args),
				DialogButton: () => null,
				Dropdown: () => null,
				Focusable: () => null,
				IconsModule: { Close: () => null },
				TextField: () => null,
				findModuleExport: (pred) =>
					[MockSortingDropDown, MockCollectionView, MockFilterEditor].find(pred) || null,
				findModule: (pred) =>
					[
						{
							Wt: MockUnrelatedMemo,
							__millennium_internal_LibraryItemSortMetric: MockSortMetricMemo,
						},
						{ LibraryItemBoxSubscript: 'sub-cls', LibraryItemBox: 'box-cls' },
						{ IconButton: 'icon-btn-cls' },
						{
							Filters: 'filters-cls',
							FilterBucket: 'bucket-cls',
							FilterBucketLabel: 'bucket-label-cls',
							FilterArea: 'area-cls',
							DropDownContainer: 'dropdown-container-cls',
						},
						{
							FilterTag: 'filter-tag-cls',
							FiltertagSpacer: 'filter-tag-spacer-cls',
							Error: 'filter-tag-error-cls',
						},
					].find(pred) || null,
				beforePatch: (o, p, fn) => makePatch(o, p, fn, 'before'),
				replacePatch: (o, p, fn) => makePatch(o, p, fn, 'replace'),
				afterPatch: (o, p, fn) => makePatch(o, p, fn, 'after'),
			};
		}
		if (request === 'react/jsx-runtime') {
			const jsx = (type, props) => ({ type, props });
			return { jsx, jsxs: jsx, Fragment: 'Fragment' };
		}
		if (request === 'react') {
			const reactMock = {
				createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
				createRef: () => ({ current: null }),
				useEffect: () => {},
				useState: (v) => [v, () => {}],
			};
			return { default: reactMock, ...reactMock };
		}
		return origModuleLoad.apply(this, arguments);
	};

	global.appStore = {
		m_mapApps: new Map([
			[440, { appid: 440, app_type: 1, sort_as: 'tf2', display_name: 'Team Fortress 2', minutes_playtime_forever: 60 }],
			[620, { appid: 620, app_type: 1, sort_as: 'portal 2', display_name: 'Portal 2', minutes_playtime_forever: 420 }],
			[730, { appid: 730, app_type: 1, sort_as: 'completed game', display_name: 'Completed Game', minutes_playtime_forever: 500 }],
			[3500000001, { appid: 3500000001, app_type: 0x40000000, sort_as: 'nonsteam game', display_name: 'Alan Wake Remastered', minutes_playtime_forever: 700 }],
			[999999, { appid: 999999, app_type: 0x40000001, sort_as: 'shortcut bitmask', display_name: 'Ghost Recon Breakpoint', minutes_playtime_forever: 0 }],
		]),
		GetAppOverviewByAppID: (id) => global.appStore.m_mapApps.get(id),
	};

	global.appAchievementProgressCache = {
		m_achievementProgress: {
			mapCache: new Map([
				[440, { appid: 440, unlocked: 5, total: 20, percentage: 25, all_unlocked: false }],
				[620, { appid: 620, unlocked: 30, total: 40, percentage: 75, all_unlocked: false }],
				[730, { appid: 730, unlocked: 17, total: 17, percentage: 100, all_unlocked: true }],
			]),
		},
		QueueCacheUpdate: () => {},
	};

	const cjsRequire = Module.createRequire(import.meta.url);
	settingsMod = cjsRequire(path.join(TMP_OUT, 'services/settings.js'));
	queueMod = cjsRequire(path.join(TMP_OUT, 'services/queue.js'));
	sortingMod = cjsRequire(path.join(TMP_OUT, 'utils/sorting.js'));
	filteringMod = cjsRequire(path.join(TMP_OUT, 'utils/filtering.js'));
	filterEngineMod = cjsRequire(path.join(TMP_OUT, 'services/filterEngine.js'));
	injectorsMod = cjsRequire(path.join(TMP_OUT, 'utils/injectors.js'));

	await settingsMod.initSettings();
});

after(() => {
	filterEngineMod?.filterEngine.stop();
	injectorsMod?.cleanupInjectors();
	queueMod?.queueService.dismount();
	delete global.collectionStore;
	delete global.uiStore;
	Module._load = origModuleLoad;
	fs.rmSync(TMP_OUT, { recursive: true, force: true });
});

describe('sorting utilities', () => {
	test('sorts desc/asc with missing values last and alphabetical tie-breaking', () => {
		const data = { 440: { story: 120 }, 620: { story: 600 }, 730: { story: 120 } };
		const items = [
			{ appid: 999, sort_as: 'missing' },
			{ appid: 730, sort_as: 'beta' },
			{ appid: 440, sort_as: 'alpha' },
			{ appid: 620, sort_as: 'gamma' },
		];

		assert.deepEqual(
			sortingMod.sortApps(items, 'hltb_main', (id) => data[id] ?? null, 'desc').map((i) => i.appid),
			[620, 440, 730, 999],
		);
		assert.deepEqual(
			sortingMod.sortApps(items, 'hltb_main', (id) => data[id] ?? null, 'asc').map((i) => i.appid),
			[440, 730, 620, 999],
		);
	});

	test('formats badge values and native section tiers', () => {
		assert.equal(sortingMod.formatMetricValue(90, 'hltb_main', 'CACHED', 'badge'), '90 mins');
		assert.equal(sortingMod.formatMetricValue(600, 'hltb_main', 'CACHED', 'badge'), '10.0 hrs');
		assert.equal(sortingMod.formatMetricValue(null, 'hltb_main', 'QUEUED', 'badge'), 'Loading...');
		assert.equal(sortingMod.formatMetricValue(null, 'hltb_main', 'ERROR_CACHE', 'badge'), 'No data');
		assert.equal(sortingMod.formatMetricValue(600, 'hltb_main', 'CACHED', 'section'), 'Over 10 Hours');
		assert.equal(sortingMod.formatMetricValue(120, 'hltb_main', 'CACHED', 'section'), 'Over 1 Hour');
		assert.equal(sortingMod.formatMetricValue(300, 'calc_points_per_hour', 'CACHED', 'badge'), '300 pts/hr');
		assert.equal(sortingMod.formatMetricValue(300, 'calc_points_per_hour', 'CACHED', 'section'), 'Over 250 pts/hr');
		assert.equal(sortingMod.formatMetricValue(6.25, 'calc_achievements_per_hour', 'CACHED', 'badge'), '6.3 ach/hr');
		assert.equal(sortingMod.formatMetricValue(6.25, 'calc_achievements_per_hour', 'CACHED', 'section'), 'Over 5 ach/hr');
	});

	test('keeps opt-in arithmetic stream disabled by default and computes achievement-aware metrics accurately', async () => {
		const baseOpts = [{ label: 'Alphabetical', data: 1 }];
		assert.equal(
			sortingMod.filterNativeSortOptions(baseOpts).some((opt) => String(opt.data).startsWith('calc_')),
			false,
		);

		assert.equal(sortingMod.resolveSourceStreamId('calc_story_remaining'), 'hltb');
		assert.equal(sortingMod.resolveSourceStreamId('calc_points_per_hour'), 'sh');

		// 440: story 120m - playtime 60m = 60m remaining; 620: story 600m - playtime 420m = 180m remaining.
		assert.equal(sortingMod.getMetricValue('calc_story_remaining', { story: 120 }, 440), 60);
		assert.equal(sortingMod.getMetricValue('calc_story_remaining', { story: 600 }, 620), 180);
		// Playtime exceeds estimate without 100% achievements -> Past Estimate sentinel (0.5), never misleading 0 mins.
		assert.equal(sortingMod.getMetricValue('calc_story_remaining', { story: 100 }, 620), 0.5);
		assert.equal(sortingMod.formatMetricValue(0.5, 'calc_story_remaining', 'CACHED', 'badge', 620), 'Past avg (30/40)');
		assert.equal(sortingMod.formatMetricValue(0.5, 'calc_story_remaining', 'CACHED', 'section', 620), 'Past Estimate');
		assert.equal(sortingMod.getMetricValue('calc_story_remaining', { story: 300 }, 3500000001), 0.5);
		assert.equal(sortingMod.formatMetricValue(0.5, 'calc_story_remaining', 'CACHED', 'badge', 3500000001), 'Past avg');

		// 730: 100% achievements unlocked (17/17) -> Confirmed Completed (0).
		assert.equal(sortingMod.getMetricValue('calc_story_remaining', { story: 900 }, 730), 0);
		assert.equal(sortingMod.getMetricValue('calc_complete_remaining', { complete: 900 }, 730), 0);
		assert.equal(sortingMod.formatMetricValue(0, 'calc_complete_remaining', 'CACHED', 'badge', 730), '★ Done (17/17)');
		assert.equal(sortingMod.formatMetricValue(0, 'calc_complete_remaining', 'CACHED', 'section', 730), 'Completed');

		// 620: complete 400m, playtime 420m (timeRem=0), ach 75% (achRem=100m) -> blended 50m instead of 0 mins!
		assert.equal(sortingMod.getMetricValue('calc_complete_remaining', { complete: 400 }, 620), 50);
		assert.equal(sortingMod.formatMetricValue(50, 'calc_complete_remaining', 'CACHED', 'badge', 620), '~50 mins (30/40)');

		// Blended completion progress: 620 has complete 600m (70% time) & 75% achievements -> 72.5%; 730 is ★ 100%.
		assert.equal(sortingMod.getMetricValue('calc_completion_progress', { complete: 600 }, 620), 72.5);
		assert.equal(sortingMod.formatMetricValue(72.5, 'calc_completion_progress', 'CACHED', 'badge', 620), '72.5% (30/40)');
		assert.equal(sortingMod.getMetricValue('calc_completion_progress', { complete: 100 }, 620), 87.5);
		assert.equal(sortingMod.getMetricValue('calc_completion_progress', { complete: 900 }, 730), 100);
		assert.equal(sortingMod.formatMetricValue(100, 'calc_completion_progress', 'CACHED', 'badge', 730), '★ 100% (17/17)');
		assert.equal(sortingMod.formatMetricValue(100, 'calc_completion_progress', 'CACHED', 'section', 730), 'Completed');
		assert.equal(sortingMod.getMetricValue('calc_completion_progress', { complete: 100 }, 3500000001), 99.9);

		assert.equal(sortingMod.getMetricValue('calc_points_per_hour', { points: 1200, median: 240 }), 300);
		assert.equal(sortingMod.getMetricValue('calc_achievements_per_hour', { achievements: 40, median: 240 }), 10);
		assert.equal(sortingMod.getMetricValue('calc_points_per_hour', { points: 1200, median: 0 }), null);

		const sortedRemaining = sortingMod.sortApps(
			[
				{ appid: 620, sort_as: 'portal 2' },
				{ appid: 440, sort_as: 'tf2' },
			],
			'calc_story_remaining',
			(id) => cachedDiskData[String(id)]?.data ?? null,
			'asc',
		);
		assert.deepEqual(sortedRemaining.map((x) => x.appid), [440, 620]);

		// Enabling calc exposes its options in the sorting dropdown.
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			enabledStreams: { ...settingsMod.getSettings().enabledStreams, calc: true },
		});
		try {
			assert.equal(
				sortingMod.filterNativeSortOptions(baseOpts).some((opt) => opt.data === 'calc_story_remaining'),
				true,
			);
		} finally {
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				enabledStreams: { ...settingsMod.getSettings().enabledStreams, calc: false },
			});
		}
	});
	test('formats steady pacing and calm API quota pause feedback cleanly', () => {
		const streams = settingsMod.getAvailableStreams();
		const steady = sortingMod.formatProgressFeedback(
			{
				isRunning: true,
				isRateLimited: false,
				isPaced: true,
				steadySeconds: 30,
				totalPending: 120,
				totalInitial: 180,
				streamProgress: { hltb: { pending: 120, initial: 180, isRateLimited: false, isPaced: true, steadySeconds: 30 } },
			},
			streams,
		);
		assert.match(steady.text, /Syncing steadily \(~1 game\/30s\)/);
		assert.equal(steady.isComplete, false);

		const paused = sortingMod.formatProgressFeedback(
			{
				isRunning: true,
				isRateLimited: true,
				retryAfterSeconds: 95,
				totalPending: 10,
				totalInitial: 20,
				streamProgress: { hltb: { pending: 10, initial: 20, isRateLimited: true, retryAfterSeconds: 95 } },
			},
			streams,
		);
		assert.match(paused.text, /API quota paused \(HLTB\) — resuming in 1m 35s/);
	});
	test('precomputes sort values once per item in O(N) rather than per comparison', () => {
		let resolverCalls = 0;
		const appIds = Array.from({ length: 32 }, (_, idx) => 1000 + idx);
		const sorted = sortingMod.sortApps(
			appIds,
			'hltb_main',
			(id) => {
				resolverCalls += 1;
				return { story: (id * 37) % 1000 };
			},
			'desc',
		);
		assert.equal(sorted.length, 32);
		assert.equal(resolverCalls, 32);
	});
});

describe('settings service', () => {
	test('deduplicates concurrent initSettings calls and preserves newer in-flight saveSettings', async () => {
		const beforeCalls = getSettingsCalls;
		getSettingsDelayMs = 25;
		try {
			const p1 = settingsMod.initSettings();
			const p2 = settingsMod.initSettings();
			await new Promise((r) => setTimeout(r, 5));
			await settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: 'sh_median' });
			await Promise.all([p1, p2]);

			assert.equal(getSettingsCalls - beforeCalls, 1);
			assert.equal(settingsMod.getSettings().lastUsedMetric, 'sh_median');
		} finally {
			getSettingsDelayMs = 0;
			await settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: '' });
		}
	});
	test('defaults sortDirection to empty and guards rollback on superseded failed saves', async () => {
		assert.equal(settingsMod.getSettings().sortDirection, '');

		failNextSave = true;
		const [ok1, ok2] = await Promise.all([
			settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: 'hltb_main' }),
			settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: 'sh_median' }),
		]);

		assert.equal(ok1, false);
		assert.equal(ok2, true);
		assert.equal(settingsMod.getSettings().lastUsedMetric, 'sh_median');

		await settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: '', sortDirection: '' });
	});
});

describe('queue service', () => {
	test('skips non-Steam shortcuts for AppID-only streams (sh) and does not notify when already cached', async () => {
		const revBefore = queueMod.queueService.getRevision();
		const res = await queueMod.queueService.enqueue([440, 620, 3500000001, 999999], 'sh');

		assert.equal(res.queued, 0);
		assert.equal(fetchPayloads.length, 0);
		assert.equal(queueMod.queueService.getEntryState('sh', 3500000001), 'ERROR_CACHE');
		assert.equal(queueMod.queueService.getEntryState('sh', 999999), 'ERROR_CACHE');
		assert.equal(queueMod.queueService.hasCacheEntry('sh', 3500000001), true);

		const revAfterLoad = queueMod.queueService.getRevision();
		assert.ok(revAfterLoad > revBefore);

		// Re-enqueueing already-cached games must be a silent no-op (prevents 1s re-render loops).
		await queueMod.queueService.enqueue([440, 620, 3500000001, 999999], 'sh');
		assert.equal(queueMod.queueService.getRevision(), revAfterLoad);
	});

	test('queues non-Steam shortcuts for streams with supportsNonSteam=true (hltb) and forwards display_name', async () => {
		const res = await queueMod.queueService.enqueue([440, 620, 3500000001], 'hltb');
		assert.equal(res.queued, 1);

		// Wait briefly for the background worker (delay=10ms) to process the single shortcut.
		await new Promise((r) => setTimeout(r, 40));

		const shortcutPayload = fetchPayloads.find((p) => p.app_id === '3500000001');
		assert.ok(shortcutPayload, 'expected non-Steam shortcut fetch payload');
		assert.equal(shortcutPayload.stream_id, 'hltb');
		assert.equal(shortcutPayload.display_name, 'Alan Wake Remastered');
		assert.equal(shortcutPayload.is_non_steam, true);
		assert.equal(queueMod.queueService.getCachedData('hltb', 3500000001)?.story, 300);
	});

	test('falls back to fetch queue instead of wedging in BATCHING when GetCacheBatch returns success=false', async () => {
		failNextCacheBatch = true;
		const res = await queueMod.queueService.enqueue([730], 'hltb');
		assert.equal(res.queued, 1);
		assert.notEqual(queueMod.queueService.getEntryState('hltb', 730), 'BATCHING');

		await new Promise((r) => setTimeout(r, 40));
		assert.equal(queueMod.queueService.getCachedData('hltb', 730)?.story, 300);
	});

	test('handles backend deferred pacing without incrementing failures or triggering RATE_LIMITED, and clears isPaced on completion', async () => {
		let attempts = 0;
		customFetchHandler = (payload) => {
			if (payload.app_id === '570') {
				attempts += 1;
				if (attempts === 1) {
					return {
						success: true,
						result: { data: null, error: false, deferred: true, status: 200, next_delay_ms: 15, is_paced: true, steady_seconds: 30 },
					};
				}
				return {
					success: true,
					result: { data: { story: 450 }, error: false, status: 200, next_delay_ms: 10, is_paced: true, steady_seconds: 30 },
				};
			}
			return { success: true, result: { data: { story: 300 }, error: false, status: 200 } };
		};

		try {
			await queueMod.queueService.enqueue([570], 'hltb');
			await new Promise((r) => setTimeout(r, 8));
			assert.equal(queueMod.queueService.getStreamState('hltb'), 'HEALTHY');
			assert.equal(queueMod.queueService.isStreamPaced('hltb'), true);
			assert.equal(queueMod.queueService.getStreamSteadySeconds('hltb'), 30);

			await new Promise((r) => setTimeout(r, 60));
			assert.equal(attempts, 2);
			assert.equal(queueMod.queueService.getCachedData('hltb', 570)?.story, 450);
			assert.equal(queueMod.queueService.isStreamPaced('hltb'), false);
		} finally {
			customFetchHandler = null;
		}
	});

	test('routes background enqueue to lowPriority (background=true), wakes background sleep on active enqueue, and preserves isPaced across non-Steam lookups', async () => {
		const seen = [];
		customFetchHandler = (payload) => {
			seen.push({ app_id: payload.app_id, background: Boolean(payload.background) });
			if (payload.app_id === '810') {
				return { success: true, result: { data: { story: 210 }, error: false, status: 200, next_delay_ms: 500, is_paced: true, steady_seconds: 30 } };
			}
			if (payload.is_non_steam) {
				return { success: true, result: { data: { story: 180 }, error: false, status: 200 } };
			}
			return { success: true, result: { data: { story: 210 }, error: false, status: 200, next_delay_ms: 15, is_paced: Boolean(payload.background) } };
		};

		try {
			const t0 = Date.now();
			await queueMod.queueService.enqueue([810, 820, 830], 'hltb', { background: true });
			// Wait for 810 to finish and enter its 500ms background sleep, then open an active collection requesting 830 + a non-Steam shortcut.
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(queueMod.queueService.isStreamPaced('hltb'), true);

			await queueMod.queueService.enqueue([830, 3500000009], 'hltb');
			await new Promise((r) => setTimeout(r, 80));

			// Active enqueue must have woken the 500ms background sleep early instead of waiting 500ms.
			assert.ok(Date.now() - t0 < 350, 'expected interactive enqueue to interrupt background sleep');
			assert.equal(seen[0].app_id, '810');
			assert.equal(seen[0].background, true);
			assert.equal(seen[1].background, false);
			assert.equal(seen[2].background, false);
			assert.equal(seen[3].app_id, '820');
			assert.equal(seen[3].background, true);
		} finally {
			customFetchHandler = null;
		}
	});

	test('handles deferred responses cleanly inside Retry-After recovery without caching null data', async () => {
		let calls = 0;
		customFetchHandler = (payload) => {
			if (payload.app_id === '910') {
				calls += 1;
				if (calls === 1) {
					return { success: true, result: { data: null, error: true, status: 429, retry_after: 1 } };
				}
				if (calls === 2) {
					return { success: true, result: { data: null, error: false, deferred: true, status: 200, next_delay_ms: 50, is_paced: true } };
				}
				return { success: true, result: { data: { story: 720 }, error: false, status: 200, next_delay_ms: 10, is_paced: true, steady_seconds: 30 } };
			}
			return { success: true, result: { data: { story: 300 }, error: false, status: 200 } };
		};

		try {
			await queueMod.queueService.enqueue([910], 'hltb');
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(queueMod.queueService.getStreamState('hltb'), 'RATE_LIMITED');

			await new Promise((r) => setTimeout(r, 2250));
			assert.equal(calls, 3);
			assert.equal(queueMod.queueService.getStreamState('hltb'), 'HEALTHY');
			assert.equal(queueMod.queueService.getCachedData('hltb', 910)?.story, 720);
		} finally {
			customFetchHandler = null;
		}
	});
	test('keeps soft-expired CACHED values visible during background refresh and does not promote them or retries on active re-enqueue', async () => {
		const seen = [];
		let fail942Once = true;
		customFetchHandler = (payload) => {
			seen.push({ app_id: payload.app_id, background: Boolean(payload.background) });
			if (payload.app_id === '942' && fail942Once) {
				fail942Once = false;
				return { success: true, result: { data: null, error: true, status: 500 } };
			}
			return { success: true, result: { data: { story: 310 }, error: false, status: 200, next_delay_ms: 20 } };
		};

		try {
			// 940 (valid soft-expired) and 941 (null soft-expired) enter lowPriority while staying CACHED for UI display; 942 fails once and retries in lowPriority.
			await queueMod.queueService.enqueue([940, 941, 942], 'hltb');
			assert.equal(queueMod.queueService.getEntryState('hltb', 940), 'CACHED');
			assert.equal(queueMod.queueService.getCachedData('hltb', 940)?.story, 240);
			assert.equal(queueMod.queueService.hasCacheEntry('hltb', 940), true);
			assert.equal(queueMod.queueService.getSyncProgress(['hltb']).totalInitial >= 3, true);

			await new Promise((r) => setTimeout(r, 15));
			// Re-opening the same active collection must NOT promote 940, 941, or failed retry 942 into highPriority.
			await queueMod.queueService.enqueue([940, 941, 942], 'hltb');
			await new Promise((r) => setTimeout(r, 180));

			const fetch940 = seen.find((s) => s.app_id === '940');
			const fetch941 = seen.find((s) => s.app_id === '941');
			const retry942 = seen.filter((s) => s.app_id === '942');
			assert.equal(fetch940?.background, true, 'soft-expired valid entry must remain lowPriority');
			assert.equal(fetch941?.background, true, 'soft-expired null entry must remain lowPriority');
			assert.equal(retry942.length, 2);
			assert.equal(retry942[0].background, false);
			assert.equal(retry942[1].background, true, 'transient retry must remain lowPriority on re-enqueue');
			assert.equal(queueMod.queueService.getCachedData('hltb', 940)?.story, 310);
		} finally {
			customFetchHandler = null;
		}
	});

	test('clearMemoryCache empties queues and discards in-flight fetches without writing stale data back to disk', async () => {
		let releaseFetch;
		const inFlight = new Promise((r) => {
			releaseFetch = r;
		});
		const appendsBefore = appendPayloads.length;

		customFetchHandler = async (payload) => {
			if (payload.app_id === '950') {
				await inFlight;
				return { success: true, result: { data: { story: 999 }, error: false, status: 200 } };
			}
			return { success: true, result: { data: { story: 300 }, error: false, status: 200 } };
		};

		try {
			await queueMod.queueService.enqueue([951, 950], 'hltb');
			await new Promise((r) => setTimeout(r, 15));

			queueMod.queueService.clearMemoryCache();
			assert.equal(queueMod.queueService.getPendingCount('hltb'), 0);

			releaseFetch();
			await new Promise((r) => setTimeout(r, 40));

			assert.equal(queueMod.queueService.getCachedData('hltb', 950), null);
			assert.equal(
				appendPayloads.slice(appendsBefore).some((p) => p.new_data && '950' in p.new_data),
				false,
				'stale in-flight fetch must not write back to disk after ClearCache',
			);

			// Restore baseline cached entries (440, 620) for subsequent injector tests.
			await queueMod.queueService.enqueue([440, 620], 'hltb');
		} finally {
			customFetchHandler = null;
		}
	});

	test('preserves CACHED data when a soft-expired background refresh fails 3 times', async () => {
		let attempts = 0;
		customFetchHandler = (payload) => {
			if (payload.app_id === '943') {
				attempts += 1;
				return { success: true, result: { data: null, error: true, status: 500 } };
			}
			return { success: true, result: { data: { story: 300 }, error: false, status: 200 } };
		};

		try {
			await queueMod.queueService.enqueue([943], 'hltb');
			await new Promise((r) => setTimeout(r, 120));

			assert.equal(attempts, 3);
			assert.equal(queueMod.queueService.getEntryState('hltb', 943), 'CACHED');
			assert.equal(queueMod.queueService.getCachedData('hltb', 943)?.story, 510);
			assert.equal(queueMod.queueService.getPendingCount('hltb'), 0);
		} finally {
			customFetchHandler = null;
		}
	});

	test('mount() re-enables queue processing cleanly after dismount()', async () => {
		queueMod.queueService.dismount();
		queueMod.queueService.mount();

		await queueMod.queueService.enqueue([960], 'hltb');
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(queueMod.queueService.getCachedData('hltb', 960)?.story, 300);
	});

	test('pauses and retries on status 0 network outages without caching 24h errors, while honoring non_network failures', async () => {
		let offlineAttempts = 0;
		let nonNetworkAttempts = 0;
		const appendsBefore = appendPayloads.length;

		customFetchHandler = (payload) => {
			if (payload.app_id === '961') {
				offlineAttempts += 1;
				if (offlineAttempts <= 3) {
					return { success: true, result: { data: null, error: true, status: 0 } };
				}
				return { success: true, result: { data: { story: 420 }, error: false, status: 200 } };
			}
			if (payload.app_id === '962') {
				nonNetworkAttempts += 1;
				return { success: true, result: { data: null, error: true, status: 0, non_network: true } };
			}
			return { success: true, result: { data: { story: 300 }, error: false, status: 200 } };
		};

		try {
			await queueMod.queueService.enqueue([961], 'hltb');
			await new Promise((r) => setTimeout(r, 150));

			assert.equal(offlineAttempts, 4, 'should retry through 3 offline responses and succeed on the 4th');
			assert.equal(queueMod.queueService.getEntryState('hltb', 961), 'CACHED');
			assert.equal(queueMod.queueService.getCachedData('hltb', 961)?.story, 420);
			assert.equal(
				appendPayloads.slice(appendsBefore).some((p) => p.new_data?.['961']?.error === true),
				false,
				'status 0 offline failures must never persist ERROR_CACHE',
			);

			await queueMod.queueService.enqueue([962], 'hltb');
			await new Promise((r) => setTimeout(r, 120));
			assert.equal(nonNetworkAttempts, 3, 'non_network status 0 errors should use normal 3-strike handling');
			assert.equal(queueMod.queueService.getEntryState('hltb', 962), 'ERROR_CACHE');

			// Direct HLTB 429 marked isolated_rate_limit must NOT mark the hltb stream RATE_LIMITED for Augmented Steam games.
			customFetchHandler = (payload) => {
				if (payload.app_id === '963') {
					return { success: true, result: { data: null, error: true, status: 429, retry_after: 300, isolated_rate_limit: true } };
				}
				return { success: true, result: { data: { story: 555 }, error: false, status: 200 } };
			};
			await queueMod.queueService.enqueue([964, 963], 'hltb');
			await new Promise((r) => setTimeout(r, 120));
			assert.equal(queueMod.queueService.getStreamState('hltb'), 'HEALTHY', 'isolated_rate_limit must not pause primary stream');
			assert.equal(queueMod.queueService.getCachedData('hltb', 964)?.story, 555);
			assert.equal(queueMod.queueService.getEntryState('hltb', 963), 'ERROR_CACHE');
		} finally {
			customFetchHandler = null;
		}
	});

	test('restarts worker when items are enqueued after clearMemoryCache() before an in-flight fetch returns', async () => {
		let releaseFetch;
		const fetchBlocked = new Promise((resolve) => {
			releaseFetch = resolve;
		});

		customFetchHandler = async (payload) => {
			if (payload.app_id === '970') {
				await fetchBlocked;
				return { success: true, result: { data: { story: 111 }, error: false, status: 200 } };
			}
			return { success: true, result: { data: { story: 777 }, error: false, status: 200 } };
		};

		try {
			await queueMod.queueService.enqueue([970], 'hltb');
			await new Promise((r) => setTimeout(r, 15));

			// Clear cache while 970's worker is still blocked in FetchStreamData, then immediately enqueue 971.
			queueMod.queueService.clearMemoryCache();
			await queueMod.queueService.enqueue([971], 'hltb');
			assert.equal(queueMod.queueService.getPendingCount('hltb'), 1);

			releaseFetch();
			await new Promise((r) => setTimeout(r, 60));

			assert.equal(queueMod.queueService.getEntryState('hltb', 971), 'CACHED', '971 must not stall in QUEUED');
			assert.equal(queueMod.queueService.getCachedData('hltb', 971)?.story, 777);
			assert.equal(queueMod.queueService.getPendingCount('hltb'), 0);

			// Restore baseline cached entries (440, 620) for subsequent injector tests.
			await queueMod.queueService.enqueue([440, 620], 'hltb');
		} finally {
			customFetchHandler = null;
		}
	});

	test('syncLibrary skips tools and soundtracks while queuing playable games and shortcuts', async () => {
		const origMap = global.appStore.m_mapApps;
		const testMap = new Map([
			[440, { appid: 440, display_name: 'Team Fortress 2', app_type: 1 }],
			[9801, { appid: 9801, display_name: 'Steamworks SDK Tool', app_type: 4 }],
			[9802, { appid: 9802, display_name: 'Portal 2 Soundtrack', app_type: 8192 }],
			[3000000001, { appid: 3000000001, display_name: 'Alan Wake Remastered', app_type: 0x40000001 }],
		]);
		global.appStore.m_mapApps = testMap;
		const origGet = global.appStore.GetAppOverviewByAppID;
		global.appStore.GetAppOverviewByAppID = (id) => testMap.get(id) ?? null;

		try {
			assert.equal(queueMod.isPlayableGameApp(440), true);
			assert.equal(queueMod.isPlayableGameApp(9801), false);
			assert.equal(queueMod.isPlayableGameApp(9802), false);
			assert.equal(queueMod.isPlayableGameApp(3000000001), true);

			const report = await queueMod.queueService.syncLibrary(['hltb']);
			assert.equal(report.totalGames, 2, 'only playable games and shortcuts should count in Force Sync');
			assert.equal(queueMod.queueService.getEntryState('hltb', 9801), 'MISSING');
			assert.equal(queueMod.queueService.getEntryState('hltb', 9802), 'MISSING');
		} finally {
			global.appStore.m_mapApps = origMap;
			global.appStore.GetAppOverviewByAppID = origGet;
		}
	});
});

describe('native Steam injectors', () => {
	test('preserves native Last Played order by default and toggles direction idempotently', () => {
		injectorsMod.injectNativeSortingDropdown();

		const dd = new MockSortingDropDown();
		dd.props = { initialValue: 5, onSortChangeCallback: () => {} };
		const els = makeShowcaseElements();
		dd._reactInternals = { return: makeShowcaseFiber(9, 5, els) };

		const vdom1 = dd.render();
		assert.equal(getShowcaseAppId(els[0]), 440);

		vdom1.props.children[2].props.onToggle();
		const vdom2 = dd.render();
		assert.equal(getShowcaseAppId(els[0]), 620);

		vdom2.props.children[2].props.onToggle();
		dd.render();
		assert.equal(getShowcaseAppId(els[0]), 440);
	});

	test('keeps W0 memo busted across React 18 double-buffered renders and updates live fiber on toggle', async () => {
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			showcaseSortStates: { '1': { metric: 'hltb_main', sortDirection: 'desc' } },
		});

		const dd = new MockSortingDropDown();
		dd.props = { initialValue: 1, onSortChangeCallback: () => {} };

		const els1 = makeShowcaseElements();
		const w0Current = makeShowcaseFiber(1, 1, els1);
		dd._reactInternals = { return: w0Current };
		const vdom1 = dd.render();
		assert.equal(getShowcaseAppId(els1[0]), 620);
		assert.equal(els1[0].props.children.props.children.props.sortByType, 'hltb_main');
		assert.equal(w0Current.pendingProps._sortiumBustMemo, true);
		w0Current.memoizedProps = w0Current.pendingProps;

		// Render 2: WIP alternate starts with fresh props lacking _sortiumBustMemo.
		const els2 = makeShowcaseElements();
		const w0Wip = makeShowcaseFiber(1, 1, els2, w0Current);
		w0Current.alternate = w0Wip;
		dd.render();
		assert.equal(getShowcaseAppId(els2[0]), 620);
		assert.equal(w0Wip.pendingProps._sortiumBustMemo, true);
		w0Wip.memoizedProps = w0Wip.pendingProps;

		// Toggle Asc when w0Wip is the live committed fiber and w0Current is the stale alternate.
		vdom1.props.children[2].props.onToggle();
		dd._reactInternals = { return: w0Wip };
		dd.render();
		assert.equal(getShowcaseAppId(els2[0]), 440);
	});

	test('groups Collection View sections, injects custom capsule badges, and ignores Storage dropdown', async () => {
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			lastUsedMetric: 'hltb_main',
			sortDirection: 'desc',
		});

		const ddCol = new MockSortingDropDown();
		ddCol.props = { initialValue: 1, onSortChangeCallback: () => {} };
		const sections = [
			{
				subSectionName: 'A',
				children: [
					{ m_overview: { appid: 440, sort_as: 'a' } },
					{ m_overview: { appid: 620, sort_as: 'b' } },
				],
			},
		];
		const gridFiber = {
			pendingProps: {
				appOverviews: [{ appid: 440 }, { appid: 620 }],
				childSections: sections,
				eSortBy: 1,
			},
		};
		ddCol._reactInternals = {
			return: {
				sibling: gridFiber,
				alternate: null,
			},
		};
		const colVdom = ddCol.render();
		assert.equal(sections[0].subSectionName, 'Over 10 Hours');
		assert.equal(sections[1].subSectionName, 'Over 1 Hour');
		assert.equal(gridFiber.pendingProps.eSortBy, 'hltb_main');

		colVdom.props.children[2].props.onToggle();
		ddCol.render();
		assert.equal(sections[0].subSectionName, 'Over 1 Hour');
		assert.equal(gridFiber.pendingProps.eSortBy, 'hltb_main');

		const onClick = () => {};
		const customBadge = MockSortMetricMemo.type({
			id: 'metric-620',
			context: 1,
			app: { appid: 620 },
			sortByType: 'hltb_main',
			onClick,
		});
		assert.equal(customBadge.type, 'div');
		assert.equal(customBadge.props.id, 'metric-620');
		assert.equal(customBadge.props.className, 'sub-cls');
		assert.equal(customBadge.props.onClick, onClick);
		assert.equal(customBadge.props.children, '10.0 hrs');

		// Derived calc metric routes through its sourceStream (hltb), subtracts playtime (600 - 420 = 180m = ~3.0 hrs), and appends achievement count.
		const derivedBadge = MockSortMetricMemo.type({
			context: 1,
			app: { appid: 620 },
			sortByType: 'calc_story_remaining',
		});
		assert.equal(derivedBadge.props.children, '~3.0 hrs (30/40)');

		// Native numeric sortByType and non-collection contexts pass through untouched.
		const nativeAlpha = MockSortMetricMemo.type({ context: 1, app: { appid: 620 }, sortByType: 1 });
		assert.equal(nativeAlpha, null);
		const nativePlaytime = MockSortMetricMemo.type({ context: 1, app: { appid: 620 }, sortByType: 4 });
		assert.equal(nativePlaytime.props.children, 'native');
		const nonCollection = MockSortMetricMemo.type({ context: 2, app: { appid: 620 }, sortByType: 'hltb_main' });
		assert.equal(nonCollection, null);

		// Unrelated memo components in the same ESM chunk must never be patched.
		assert.equal(MockUnrelatedMemo.type({ context: 1, app: { appid: 620 }, sortByType: 'hltb_main' }).props.children, 'unrelated-redux-connect');

		const ddStorage = new MockSortingDropDown();
		ddStorage.props = { initialValue: 1, onSortChangeCallback: () => {} };
		ddStorage._reactInternals = { return: { sibling: null, alternate: null } };
		assert.equal(ddStorage.render().props.children.length, 2);
	});

	test('does not loop SaveSettings when clearing a disabled active metric fails on disk', async () => {
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			lastUsedMetric: 'hltb_main',
			sortDirection: 'desc',
			enabledMetrics: { ...settingsMod.getSettings().enabledMetrics, hltb_main: false },
		});

		const dd = new MockSortingDropDown();
		dd.props = { initialValue: 1, onSortChangeCallback: () => {} };
		const sections = [{ subSectionName: 'A', children: [{ m_overview: { appid: 440, sort_as: 'a' } }] }];
		dd.forceUpdate = () => {
			dd.render();
		};
		dd._reactInternals = {
			return: {
				sibling: {
					pendingProps: {
						appOverviews: [{ appid: 440 }],
						childSections: sections,
						eSortBy: 1,
					},
				},
				alternate: null,
			},
		};

		const callsBefore = saveCalls;
		failAllSaves = true;
		try {
			dd.render();
			await new Promise((r) => setTimeout(r, 30));
			assert.equal(saveCalls - callsBefore, 1);
		} finally {
			failAllSaves = false;
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				lastUsedMetric: '',
				sortDirection: '',
				enabledMetrics: { ...settingsMod.getSettings().enabledMetrics, hltb_main: true },
			});
		}
	});

	test('releases stale-metric auto-clear guard after a successful SaveSettings so repeat disables persist', async () => {
		const dd = new MockSortingDropDown();
		dd.props = { initialValue: 1, onSortChangeCallback: () => {} };
		const sections = [{ subSectionName: 'A', children: [{ m_overview: { appid: 440, sort_as: 'a' } }] }];
		dd._reactInternals = {
			return: {
				sibling: {
					pendingProps: {
						appOverviews: [{ appid: 440 }],
						childSections: sections,
						eSortBy: 1,
					},
				},
				alternate: null,
			},
		};

		try {
			for (let round = 0; round < 2; round++) {
				await settingsMod.saveSettings({
					...settingsMod.getSettings(),
					lastUsedMetric: 'sh_median',
					sortDirection: 'desc',
					enabledMetrics: { ...settingsMod.getSettings().enabledMetrics, sh_median: false },
				});
				dd.render();
				await new Promise((r) => setTimeout(r, 30));
				assert.equal(settingsMod.getSettings().lastUsedMetric, '', `auto-clear must persist on round ${round + 1}`);
			}
		} finally {
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				lastUsedMetric: '',
				sortDirection: '',
				enabledMetrics: { ...settingsMod.getSettings().enabledMetrics, sh_median: true },
			});
		}
	});

	test('isolates per-collection sort metrics, native sort restoration, and capsule badges when enabled', async () => {
		const makeCollectionDropdown = (collectionId, initialSortBy, onSortChange = () => {}) => {
			const dd = new MockSortingDropDown();
			dd.props = { initialValue: initialSortBy, onSortChangeCallback: onSortChange };
			const sections = [
				{
					subSectionName: 'A',
					children: [
						{ m_overview: { appid: 440, sort_as: 'a' } },
						{ m_overview: { appid: 620, sort_as: 'b' } },
					],
				},
			];
			const gridFiber = {
				pendingProps: {
					appOverviews: [{ appid: 440 }, { appid: 620 }],
					childSections: sections,
					eSortBy: initialSortBy,
				},
			};
			dd._reactInternals = {
				return: {
					sibling: gridFiber,
					alternate: null,
					return: { pendingProps: { strCollectionId: collectionId } },
				},
			};
			return { dd, sections, gridFiber };
		};

		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			perCollectionSort: true,
			lastUsedMetric: 'hltb_main',
			collectionSortStates: {},
		});

		try {
			// Collection A selects HLTB Main Story; Collection B selects native Last Played (5).
			const colA = makeCollectionDropdown('uc-backlog', 1);
			const vdomA1 = colA.dd.render();
			vdomA1.props.children[1].props.onChange({ data: 'hltb_main', defaultDir: 'desc' });
			colA.dd.render();
			assert.equal(colA.sections[0].subSectionName, 'Over 10 Hours');
			assert.equal(colA.gridFiber.pendingProps.eSortBy, 'hltb_main');
			assert.equal(
				MockSortMetricMemo.type({ context: 1, app: { appid: 620 }, sortByType: colA.gridFiber.pendingProps.eSortBy }).props.children,
				'10.0 hrs',
			);

			const colB = makeCollectionDropdown('type-games', 5);
			const vdomB1 = colB.dd.render();
			vdomB1.props.children[1].props.onChange({ data: 5 });
			colB.dd.render();
			assert.equal(settingsMod.getSettings().collectionSortStates['type-games'].nativeSortBy, 5);
			assert.equal(colB.gridFiber.pendingProps.eSortBy, 5);
			assert.equal(
				MockSortMetricMemo.type({ context: 1, app: { appid: 620 }, sortByType: colB.gridFiber.pendingProps.eSortBy }).props.children,
				'native',
			);

			// Navigating back to Collection B while Steam is still on eSortBy=1 restores nativeSortBy=5.
			let restoredSortBy = null;
			const colBReturn = makeCollectionDropdown('type-games', 1, (nextSort) => {
				restoredSortBy = nextSort;
			});
			const vdomBReturn = colBReturn.dd.render();
			assert.equal(vdomBReturn.props.children[1].props.selectedOption, 5);
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(restoredSortBy, 5);

			// Unconfigured Collection C does NOT inherit global lastUsedMetric ('hltb_main') or Collection A's metric.
			const colC = makeCollectionDropdown('uc-unconfigured', 1);
			colC.dd.render();
			assert.equal(colC.sections[0].subSectionName, 'A');
			assert.equal(colC.gridFiber.pendingProps.eSortBy, 1);
			assert.equal(
				MockSortMetricMemo.type({ context: 1, app: { appid: 620 }, sortByType: colC.gridFiber.pendingProps.eSortBy }),
				null,
			);

			// Navigating between collections: alternate WIP fiber carries the new strCollectionId and click-time re-resolution prevents writing to the previous collection.
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				collectionSortStates: {
					...settingsMod.getSettings().collectionSortStates,
					favorite: { metric: 'sh_median', sortDirection: 'desc' },
				},
			});
			const navDd = new MockSortingDropDown();
			navDd.props = { initialValue: 1, onSortChangeCallback: () => {} };
			const oldSections = [{ subSectionName: 'A', children: [{ m_overview: { appid: 440, sort_as: 'a' } }] }];
			Object.defineProperty(oldSections, '_sortiumStateKey', { value: 'stale', enumerable: false, configurable: true });
			const freshSections = [{ subSectionName: 'A', children: [{ m_overview: { appid: 620, sort_as: 'b' } }] }];
			const oldParent = {
				sibling: { pendingProps: { appOverviews: [{ appid: 440 }], childSections: oldSections, eSortBy: 1 } },
				return: { memoizedProps: { strCollectionId: 'favorite' } },
			};
			const wipParent = {
				sibling: { pendingProps: { appOverviews: [{ appid: 620 }], childSections: freshSections, eSortBy: 1 } },
				return: { pendingProps: { strCollectionId: 'uc-second' } },
				alternate: oldParent,
			};
			oldParent.alternate = wipParent;
			navDd._reactInternals = { return: oldParent };
			const navVdom = navDd.render();
			// During pre-commit navigation render (first render!), target resolves to uc-second (not favorite's sh_median).
			assert.equal(navVdom.props.children[1].props.selectedOption, 1);

			// After React commits, _reactInternals points to wipParent (uc-second); clicking onChange saves to uc-second and preserves favorite.
			navDd._reactInternals = { return: wipParent };
			navVdom.props.children[1].props.onChange({ data: 4 });
			assert.equal(settingsMod.getSettings().collectionSortStates['uc-second']?.nativeSortBy, 4);
			assert.equal(settingsMod.getSettings().collectionSortStates['favorite']?.metric, 'sh_median');

			// Clicking stale onToggle after navigating from favorite to uc-second must flip uc-second's own state, NOT copy favorite's sh_median.
			const favDd = makeCollectionDropdown('favorite', 1);
			const favVdom = favDd.dd.render();
			favDd.dd._reactInternals = { return: wipParent };
			favVdom.props.children[2].props.onToggle();
			assert.equal(settingsMod.getSettings().collectionSortStates['uc-second']?.metric, '');
			assert.equal(settingsMod.getSettings().collectionSortStates['uc-second']?.nativeSortBy, 4);
			assert.equal(settingsMod.getSettings().collectionSortStates['uc-second']?.sortDirection, 'asc');
			assert.equal(settingsMod.getSettings().collectionSortStates['favorite']?.metric, 'sh_median');

			// Even if the fiber tree commits a third collection before the user clicks the stale closure, onChange writes to the live collection.
			navDd._reactInternals = {
				return: {
					sibling: { pendingProps: { appOverviews: [{ appid: 620 }], childSections: freshSections, eSortBy: 1 } },
					return: { memoizedProps: { strCollectionId: 'uc-third' } },
					alternate: wipParent,
				},
			};
			navVdom.props.children[1].props.onChange({ data: 'hltb_main', defaultDir: 'desc' });
			assert.equal(settingsMod.getSettings().collectionSortStates['uc-third']?.metric, 'hltb_main');
			assert.equal(settingsMod.getSettings().collectionSortStates['uc-second']?.nativeSortBy, 4);
		} finally {
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				perCollectionSort: false,
				collectionSortStates: {},
				lastUsedMetric: '',
				sortDirection: '',
			});
		}
	});
});

describe('filtering utilities', () => {
	test('normalizes rules, deduplicates collection and metric entries, and rejects malformed predicates', () => {
		const normalized = filteringMod.normalizeCollectionFilterRule({
			include: ['a', 'a', '', 123, 'b'],
			exclude: ['b', 'c', 'c'],
			metrics: [
				{ metric: 'hltb_main', op: 'lt', value: 10 },
				{ metric: 'hltb_main', op: 'lt', value: 10 },
				{ metric: 'hltb_main', op: 'has_data', value: 999 },
				{ metric: 'hltb_main', op: 'lt', value: 'not-a-number' },
				{ metric: '', op: 'gt', value: 5 },
				{ metric: 'hltb_main', op: 'bogus', value: 5 },
			],
		});

		assert.deepEqual(normalized.include, ['a', 'b']);
		// IDs present in include are stripped from exclude to avoid self-contradictory overlap.
		assert.deepEqual(normalized.exclude, ['c']);
		assert.deepEqual(normalized.metrics, [
			{ metric: 'hltb_main', op: 'lt', value: 10 },
			{ metric: 'hltb_main', op: 'has_data' },
		]);
		assert.equal(filteringMod.isCollectionFilterRuleEmpty(normalized), false);
		assert.equal(filteringMod.isCollectionFilterRuleEmpty(filteringMod.createEmptyFilterRule()), true);
	});

	test('detects direct and transitive cycles and orders rule dependencies topologically', () => {
		const rules = {
			A: { include: ['B'], exclude: [], metrics: [] },
			B: { include: [], exclude: ['C'], metrics: [] },
			C: { include: [], exclude: [], metrics: [{ metric: 'hltb_main', op: 'lt', value: 10 }] },
		};

		assert.equal(filteringMod.wouldCreateCollectionCycle('A', 'A', rules), true);
		assert.equal(filteringMod.wouldCreateCollectionCycle('C', 'A', rules), true);
		assert.equal(filteringMod.wouldCreateCollectionCycle('B', 'A', rules), true);
		assert.equal(filteringMod.wouldCreateCollectionCycle('A', 'C', rules), false);

		const order = filteringMod.getTopologicalRuleOrder(rules);
		assert.ok(order.indexOf('C') < order.indexOf('B'));
		assert.ok(order.indexOf('B') < order.indexOf('A'));
	});

	test('evaluates include/exclude (including empty include -> 0 matches) and metric operators with unit conversion', () => {
		const metrics = {
			440: { hltb_main: 120, calc_points_per_hour: 150 }, // 2h, 150 pts/hr
			620: { hltb_main: 600, calc_points_per_hour: 300 }, // 10h, 300 pts/hr
			730: {}, // missing
		};
		const resolveMetric = (metricId, appId) => metrics[appId]?.[metricId] ?? null;

		// Empty included collection must match 0 games rather than falling back to all games.
		assert.equal(
			filteringMod.evaluateCollectionFilterMatch(
				440,
				{ include: ['empty-col'], exclude: [], metrics: [] },
				new Set(),
				new Set(),
				resolveMetric,
			),
			false,
		);

		// Include + Exclude + time metric (< 5h -> converts 120m to 2h).
		const comboRule = {
			include: ['backlog'],
			exclude: ['done'],
			metrics: [{ metric: 'hltb_main', op: 'lt', value: 5 }],
		};
		assert.equal(
			filteringMod.evaluateCollectionFilterMatch(440, comboRule, new Set([440, 620, 730]), new Set([620]), resolveMetric),
			true,
		);
		assert.equal(
			filteringMod.evaluateCollectionFilterMatch(620, comboRule, new Set([440, 620, 730]), new Set([620]), resolveMetric),
			false,
		);
		// Missing value never matches numeric comparison operators, only no_data.
		assert.equal(
			filteringMod.evaluateCollectionFilterMatch(730, comboRule, new Set([440, 620, 730]), new Set(), resolveMetric),
			false,
		);
		assert.equal(
			filteringMod.evaluateMetricFilterRule({ metric: 'hltb_main', op: 'no_data' }, null, 'time'),
			true,
		);
		assert.equal(
			filteringMod.evaluateMetricFilterRule({ metric: 'hltb_main', op: 'no_data' }, null, 'time', false),
			false,
		);
		assert.equal(
			filteringMod.evaluateCollectionFilterMatch(
				730,
				{ include: [], exclude: [], metrics: [{ metric: 'hltb_main', op: 'no_data' }] },
				new Set(),
				new Set(),
				resolveMetric,
				() => false,
			),
			false,
		);
		assert.equal(
			filteringMod.evaluateMetricFilterRule({ metric: 'hltb_main', op: 'has_data' }, 600, 'time'),
			true,
		);
		assert.equal(
			filteringMod.evaluateMetricFilterRule({ metric: 'hltb_main', op: 'lte', value: 10 }, 600, 'time'),
			true,
		);
		assert.equal(
			filteringMod.evaluateMetricFilterRule({ metric: 'calc_points_per_hour', op: 'gte', value: 250 }, 300, 'rate'),
			true,
		);
	});

	test('formats metric filter chips and lists only enabled non-native metrics', () => {
		assert.equal(
			filteringMod.formatMetricFilterChip({ metric: 'hltb_main', op: 'lt', value: 10 }),
			'HLTB Main Story < 10h',
		);
		assert.equal(
			filteringMod.formatMetricFilterChip({ metric: 'hltb_main', op: 'has_data' }),
			'HLTB Main Story: Has data',
		);
		assert.equal(
			filteringMod.formatMetricFilterChip({ metric: 'calc_points_per_hour', op: 'gte', value: 250 }),
			'CALC Hunter Points / Hour >= 250 pts/hr',
		);

		const options = filteringMod.getFilterableMetrics();
		assert.ok(options.some((o) => o.id === 'hltb_main' && o.unitLabel === 'hrs'));
		assert.equal(options.some((o) => o.id === 'steam_1'), false);
		assert.equal(options.some((o) => o.id === 'calc_story_remaining'), false);
	});
});

function createMockSteamStores() {
	const allAppObjects = [
		{ appid: 440, display_name: 'Team Fortress 2', sort_as: 'team fortress 2' },
		{ appid: 620, display_name: 'Portal 2', sort_as: 'portal 2' },
		{ appid: 730, display_name: 'Counter-Strike 2', sort_as: 'counter-strike 2' },
	];

	// Mirror Steam's @bind decorator: getter-only configurable prototype descriptors that lock non-configurable own properties on first access.
	const defineSteamBoundMethod = (proto, name, fn) => {
		Object.defineProperty(proto, name, {
			configurable: true,
			enumerable: false,
			get() {
				const bound = fn.bind(this);
				if (!Object.prototype.hasOwnProperty.call(this, name)) {
					Object.defineProperty(this, name, { value: bound });
				}
				return bound;
			},
		});
	};

	class MockAppFilter {
		constructor(spec = {}) {
			this.m_filterSpec = { strSearchText: spec.strSearchText || '', filterGroups: spec.filterGroups || [] };
			this.searchText = this.m_filterSpec.strSearchText;
		}
		get bIsEmpty() {
			return !this.searchText && this.m_filterSpec.filterGroups.length === 0;
		}
	}
	defineSteamBoundMethod(MockAppFilter.prototype, 'Matches', function (app) {
		const text = this.searchText.toLowerCase();
		if (!text) return true;
		return app.display_name.toLowerCase().includes(text);
	});
	defineSteamBoundMethod(MockAppFilter.prototype, 'MatchesScored', function (app) {
		return this.Matches(app) ? 1 : 0;
	});
	defineSteamBoundMethod(MockAppFilter.prototype, 'ToStorageFormat', function () {
		return { strSearchText: this.searchText, filterGroups: [...this.m_filterSpec.filterGroups] };
	});

	class MockCollection {
		constructor(id, name, appIds, dynamicFilter = undefined, bFiltersOnGameListAppType = false) {
			this.id = id;
			this.displayName = name;
			this.bFiltersOnGameListAppType = bFiltersOnGameListAppType;
			this.apps = new Set(appIds);
			this.m_setAddedManually = new Set(dynamicFilter ? [] : appIds);
			let backingFilter = dynamicFilter;
			Object.defineProperty(this, 'm_filter', {
				configurable: false,
				enumerable: true,
				get() {
					return backingFilter;
				},
				set(v) {
					backingFilter = v;
				},
			});
		}
		get bIsDynamic() {
			return Boolean(this.m_filter);
		}
		get allApps() {
			return allAppObjects.filter((a) => this.apps.has(a.appid));
		}
		get visibleApps() {
			return this.allApps;
		}
		UpdateAllApps() {
			if (!this.m_filter) {
				this.apps = new Set(this.m_setAddedManually);
				return;
			}
			const next = new Set(this.m_setAddedManually);
			if (!this.m_filter.bIsEmpty) {
				for (const app of allAppObjects) {
					if (this.m_filter.Matches(app)) next.add(app.appid);
				}
			}
			this.apps = next;
		}
		FreezeToStatic() {
			this.m_filter = undefined;
			this.m_setAddedManually = new Set(this.apps);
			this.UpdateAllApps();
		}
	}

	const map = new Map();
	const collBacklog = new MockCollection('uc-backlog', 'Backlog', [440, 620]);
	const collDone = new MockCollection('uc-done', 'Done', [620]);
	const collDyn = new MockCollection('uc-dyn', 'Dynamic Short', [], new MockAppFilter());
	const collGames = new MockCollection('type-games', 'Games', [440, 620, 730], undefined, true);
	for (const c of [collBacklog, collDone, collDyn, collGames]) map.set(c.id, c);

	// Mirror MobX ObservableMap (NOT instanceof Map) to verify readiness checks do not rely on instanceof Map.
	const observableStorageMap = {
		get size() {
			return map.size;
		},
	};

	defineSteamBoundMethod(MockCollection.prototype, 'MergeFromStorageFormat', function (spec) {
		this.m_filter = spec?.filterSpec ? new MockAppFilter(spec.filterSpec) : undefined;
		this.UpdateAllApps();
	});

	class MockCollectionStore {
		constructor() {
			this.m_mapCollectionsFromStorage = observableStorageMap;
			this.allAppsCollection = collGames;
		}
		get userCollections() {
			return [collBacklog, collDone, collDyn].filter((c) => map.has(c.id));
		}
		GetCollection(id) {
			return map.get(id) || null;
		}
	}
	defineSteamBoundMethod(MockCollectionStore.prototype, 'SaveCollection', function (coll) {
		map.set(coll.id, coll);
	});
	defineSteamBoundMethod(MockCollectionStore.prototype, 'DeleteCollection', function (id) {
		map.delete(id);
	});

	const baseFilter = new MockAppFilter();
	class MockUiStore {
		constructor() {
			this.m_collectionsAppFilter = baseFilter;
			this.m_currentAppFilter = baseFilter;
			this.isCollectionEditorOpen = false;
		}
		get collectionsAppFilter() {
			return this.m_collectionsAppFilter;
		}
		get currentAppFilter() {
			return this.m_currentAppFilter;
		}
		BIsSearchActive() {
			return this.m_currentAppFilter !== this.collectionsAppFilter;
		}
		StartSearchByType(filter) {
			this.m_currentAppFilter = filter;
		}
	}
	defineSteamBoundMethod(MockUiStore.prototype, 'ResetSearch', function () {
		this.m_currentAppFilter = this.m_collectionsAppFilter;
	});

	return {
		MockAppFilter,
		MockCollection,
		collectionStore: new MockCollectionStore(),
		uiStore: new MockUiStore(),
		collections: { collBacklog, collDone, collDyn, collGames },
	};
}

describe('FilterEngine service', () => {
	test('wraps m_filter, re-wraps on MergeFromStorageFormat, freezes cleanly, prunes deleted collections, and transfers pending rules on SaveCollection', async () => {
		const env = createMockSteamStores();
		global.collectionStore = env.collectionStore;
		global.uiStore = env.uiStore;

		await queueMod.queueService.enqueue([440, 620], 'hltb');
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			enableCollectionFiltering: true,
			collectionFilterRules: {},
		});

		const engine = new filterEngineMod.FilterEngine();
		try {
			engine.start();
			assert.equal(engine.isReady(), true);

			// Include uc-backlog (440, 620), Exclude uc-done (620), and Metric HLTB Main < 5h -> only 440 (2h) matches.
			await engine.setRule('uc-dyn', {
				include: ['uc-backlog'],
				exclude: ['uc-done'],
				metrics: [{ metric: 'hltb_main', op: 'lt', value: 5 }],
			});
			assert.equal(env.collections.collDyn.m_filter.bIsEmpty, false);
			assert.deepEqual(Array.from(env.collections.collDyn.apps), [440]);
			assert.deepEqual(env.collections.collDyn.m_filter.ToStorageFormat(), { strSearchText: '', filterGroups: [] });

			// Steam MergeFromStorageFormat replaces m_filter; our afterPatch re-wraps immediately without losing filtered apps.
			env.collections.collDyn.MergeFromStorageFormat({ filterSpec: { strSearchText: '', filterGroups: [] } });
			assert.deepEqual(Array.from(env.collections.collDyn.apps), [440]);

			// Deleting uc-done prunes it from uc-dyn's exclude list and refreshes uc-dyn (still filtered by < 5h so 620 at 10h stays out).
			env.collectionStore.DeleteCollection('uc-done');
			await new Promise((r) => setTimeout(r, 15));
			assert.deepEqual(engine.getRule('uc-dyn').exclude, []);
			assert.deepEqual(Array.from(env.collections.collDyn.apps), [440]);

			// FreezeToStatic preserves the already-filtered snapshot ([440]) and removes the dynamic rule cleanly.
			env.collections.collDyn.FreezeToStatic();
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(env.collections.collDyn.bIsDynamic, false);
			assert.deepEqual(Array.from(env.collections.collDyn.apps), [440]);
			assert.equal(filteringMod.isCollectionFilterRuleEmpty(engine.getRule('uc-dyn')), true);

			// Pending sidebar search rule activates live search and attaches synchronously on SaveCollection.
			const freshSearchFilter = new env.MockAppFilter();
			engine.addMetricPredicate(null, { metric: 'hltb_main', op: 'lt', value: 5 }, freshSearchFilter);
			assert.equal(engine.hasActivePendingRule(), true);
			assert.equal(env.uiStore.BIsSearchActive(), true);
			assert.equal(env.uiStore.currentAppFilter.Matches({ appid: 440, display_name: 'Team Fortress 2' }), true);
			assert.equal(env.uiStore.currentAppFilter.Matches({ appid: 620, display_name: 'Portal 2' }), false);
			assert.equal(env.uiStore.currentAppFilter.MatchesScored({ appid: 440, display_name: 'Team Fortress 2' }), 1);
			assert.equal(env.uiStore.currentAppFilter.MatchesScored({ appid: 620, display_name: 'Portal 2' }), 0);

			const newlySaved = new env.MockCollection('uc-new-dyn', 'New Dynamic', [], env.uiStore.currentAppFilter);
			env.collectionStore.SaveCollection(newlySaved);
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(engine.hasActivePendingRule(), false);
			assert.equal(engine.getRule('uc-new-dyn').metrics.length, 1);
			assert.deepEqual(Array.from(newlySaved.apps), [440]);

			// Disabling enableCollectionFiltering unwraps m_filter cleanly; re-enabling re-applies.
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				enableCollectionFiltering: false,
			});
			assert.equal(newlySaved.m_filter.bIsEmpty, true);
			assert.deepEqual(Array.from(newlySaved.apps), []);

			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				enableCollectionFiltering: true,
			});
			assert.deepEqual(Array.from(newlySaved.apps), [440]);

			// ResetSearch clears any active pending rule.
			engine.addCollectionRef(null, 'include', 'uc-backlog', new env.MockAppFilter());
			assert.equal(engine.hasActivePendingRule(), true);
			env.uiStore.ResetSearch();
			assert.equal(engine.hasActivePendingRule(), false);
		} finally {
			engine.stop();
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				enableCollectionFiltering: true,
				collectionFilterRules: {},
			});
			delete global.collectionStore;
			delete global.uiStore;
		}
	});

	test('handles pre-boot locked own collection methods and async initSettings metric rule loading cleanly', async () => {
		const env = createMockSteamStores();
		global.collectionStore = env.collectionStore;
		global.uiStore = env.uiStore;

		// Simulate Steam pre-boot state: own MergeFromStorageFormat and FreezeToStatic are already locked non-configurable on the instance.
		void env.collections.collDyn.MergeFromStorageFormat;
		const origFreeze = env.collections.collDyn.FreezeToStatic.bind(env.collections.collDyn);
		Object.defineProperty(env.collections.collDyn, 'FreezeToStatic', {
			value: function () {
				origFreeze();
				// Mirror Steam's b7.FreezeToStatic() calling this.Save() -> collectionStore.SaveCollection(this).
				env.collectionStore.SaveCollection(env.collections.collDyn);
			},
			writable: false,
			configurable: false,
		});

		queueMod.queueService.clearMemoryCache();
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			enableCollectionFiltering: true,
			collectionFilterRules: {},
		});

		const engine = new filterEngineMod.FilterEngine();
		try {
			// Start engine BEFORE settings contain the persisted metric rule (mirrors early boot before initSettings finishes).
			engine.start();
			assert.equal(engine.isReady(), true);

			savedDiskSettings = {
				...savedDiskSettings,
				enableCollectionFiltering: true,
				collectionFilterRules: {
					'uc-dyn': {
						include: ['uc-backlog'],
						exclude: [],
						metrics: [{ metric: 'hltb_main', op: 'lt', value: 5 }],
					},
				},
			};
			await settingsMod.initSettings();
			// Wait for background GetCacheBatch to resolve from mocked disk cache (440=120m=2h, 620=600m=10h).
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(queueMod.queueService.hasCacheEntry('hltb', 440), true);

			// Refresh applies metric filter: only 440 (2h < 5h) matches inside uc-backlog.
			env.collections.collDyn.UpdateAllApps();
			assert.deepEqual(Array.from(env.collections.collDyn.apps), [440]);

			// FreezeToStatic on a pre-boot locked instance cleans up the rule via SaveCollection while keeping [440].
			env.collections.collDyn.FreezeToStatic();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(env.collections.collDyn.bIsDynamic, false);
			assert.deepEqual(Array.from(env.collections.collDyn.apps), [440]);
			assert.equal(filteringMod.isCollectionFilterRuleEmpty(engine.getRule('uc-dyn')), true);
		} finally {
			engine.stop();
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				enableCollectionFiltering: true,
				collectionFilterRules: {},
			});
			delete global.collectionStore;
			delete global.uiStore;
		}
	});

	test('scopes rule metric queuing to native filters, skips tools/soundtracks, and ignores disabled streams', async () => {
		const env = createMockSteamStores();
		const toolApp = { appid: 9901, display_name: 'Portal Dedicated Server', app_type: 4 };
		const ostApp = { appid: 9902, display_name: 'Portal Soundtrack', app_type: 8192 };
		const filteredColl = new env.MockCollection(
			'uc-portal-only',
			'Portal Filter',
			[],
			new env.MockAppFilter({ strSearchText: 'portal' }),
		);
		// Include non-game apps in allAppsCollection to mirror Steam's unfiltered allAppsCollection.
		const origAllApps = env.collections.collGames.allApps;
		Object.defineProperty(env.collections.collGames, 'allApps', {
			get: () => [...origAllApps, toolApp, ostApp],
			configurable: true,
		});
		env.collections.collGames.apps = new Set([440, 620, 730, 9901, 9902]);
		env.collectionStore.SaveCollection(filteredColl);

		global.collectionStore = env.collectionStore;
		global.uiStore = env.uiStore;

		const enqueueCalls = [];
		const origEnqueue = queueMod.queueService.enqueue.bind(queueMod.queueService);
		queueMod.queueService.enqueue = async (ids, streamId, opts) => {
			enqueueCalls.push({ ids: [...ids], streamId, opts });
			return { queued: 0, total: ids.length };
		};

		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			enableCollectionFiltering: true,
			enabledStreams: { ...settingsMod.getSettings().enabledStreams, hltb: true, sh: false },
			collectionFilterRules: {},
		});

		const engine = new filterEngineMod.FilterEngine();
		try {
			engine.start();
			assert.equal(engine.isReady(), true);

			await engine.setRule('uc-portal-only', {
				include: [],
				exclude: [],
				metrics: [
					{ metric: 'hltb_main', op: 'lt', value: 15 },
					{ metric: 'sh_rating', op: 'gte', value: 80 },
				],
			});

			assert.equal(enqueueCalls.length, 1, 'disabled sh stream must not be enqueued');
			assert.equal(enqueueCalls[0].streamId, 'hltb');
			assert.deepEqual(
				enqueueCalls[0].ids,
				[620],
				'must only queue playable games matching the collection native filter (skipping 440, 730, tool 9901, soundtrack 9902)',
			);

			// Verify "No data" matches only resolved entries, never unfetched/queued apps.
			queueMod.queueService.clearMemoryCache();
			// Restore origEnqueue so 440 (has story=120) and 620 (has story=600) load from disk while 730 stays unfetched.
			queueMod.queueService.enqueue = origEnqueue;
			await queueMod.queueService.enqueue([440, 620], 'hltb');
			// Give 620 a resolved CACHED entry with story=600 and no completionist value; 730 remains MISSING (unresolved).
			assert.equal(queueMod.queueService.hasCacheEntry('hltb', 620), true);
			assert.equal(queueMod.queueService.hasCacheEntry('hltb', 730), false);

			const noDataFilter = new env.MockAppFilter();
			engine.addMetricPredicate(null, { metric: 'hltb_complete', op: 'no_data' }, noDataFilter);
			assert.equal(engine.matchesPendingRule(620), true, 'resolved entry missing hltb_complete matches no_data');
			assert.equal(engine.matchesPendingRule(730), false, 'unfetched entry must not match no_data');
			env.uiStore.ResetSearch();
		} finally {
			queueMod.queueService.enqueue = origEnqueue;
			engine.stop();
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				enableCollectionFiltering: true,
				enabledStreams: { ...settingsMod.getSettings().enabledStreams, hltb: true, sh: true },
				collectionFilterRules: {},
			});
			delete global.collectionStore;
			delete global.uiStore;
		}
	});
});

describe('Collection View & Filter Editor injectors', () => {
	test('syncs sidebar search to Collection View, pauses while editing, injects collapsed chips and Filter Editor buckets, and restores cleanly', async () => {
		const env = createMockSteamStores();
		global.collectionStore = env.collectionStore;
		global.uiStore = env.uiStore;

		await queueMod.queueService.enqueue([440, 620], 'hltb');
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			syncSidebarFilter: true,
			enableCollectionFiltering: true,
			collectionFilterRules: {
				'uc-dyn': {
					include: ['uc-backlog'],
					exclude: ['uc-done'],
					metrics: [{ metric: 'hltb_main', op: 'lt', value: 10 }],
				},
			},
		});

		injectorsMod.cleanupInjectors();
		filterEngineMod.filterEngine.start();
		injectorsMod.injectNativeSortingDropdown();

		try {
			// Activate sidebar text search for "Portal"
			const searchFilter = new env.MockAppFilter({ strSearchText: 'Portal' });
			env.uiStore.StartSearchByType(searchFilter);

			// Outside Collection View render (e.g. Library Home Showcases), collectionsAppFilter returns the native unfiltered AppFilter.
			assert.equal(env.uiStore.collectionsAppFilter.searchText, '');

			// Inside Collection View ("Games"), collectionsAppFilter redirects on the very first render without double-render priming.
			const view = new MockCollectionView();
			view.props = { collectionId: 'type-games' };
			const gamesVdom = view.render();
			const gridApps = gamesVdom.props.children.props.children[2].props.children.props.appOverviews;
			assert.deepEqual(gridApps.map((a) => a.appid), [620]);

			// Steam's global isCollectionEditorOpen pauses sync on dynamic collections, but must NOT freeze static collections or Games.
			env.uiStore.isCollectionEditorOpen = true;
			const gamesWhileEditorFlagStale = view.render();
			const gamesApps = gamesWhileEditorFlagStale.props.children.props.children[2].props.children.props.appOverviews;
			assert.deepEqual(gamesApps.map((a) => a.appid), [620]);

			const dynViewPaused = new MockCollectionView();
			dynViewPaused.props = { collectionId: 'uc-dyn' };
			const dynPausedVdom = dynViewPaused.render();
			const dynPausedApps = dynPausedVdom.props.children.props.children[2].props.children.props.appOverviews;
			// uc-dyn matches [440] under its own rule; while editing uc-dyn, sidebar search "Portal" must not filter it out.
			assert.deepEqual(dynPausedApps.map((a) => a.appid), [440]);
			env.uiStore.isCollectionEditorOpen = false;

			// Dynamic collection subheader receives native-styled SortiumCollapsedFilterChips on first render.
			const dynView = new MockCollectionView();
			dynView.props = { collectionId: 'uc-dyn' };
			env.uiStore.ResetSearch();
			const dynVdom = dynView.render();
			const tagChildren = dynVdom.props.children.props.children[1].props.children[0].props.children[0].props.children;
			assert.equal(tagChildren.length, 2);
			assert.equal(tagChildren[1].props.includeChips[0].label, 'Backlog');
			assert.equal(tagChildren[1].props.excludeChips[0].label, 'Done');
			assert.equal(tagChildren[1].props.metricChips[0].label, 'HLTB Main Story < 10h');

			// Existing dynamic collection editor receives Sortium's right-hand column on first render.
			const editor = new MockFilterEditor();
			editor.props = { appFilter: env.collections.collDyn.m_filter, bHideSaveButton: true };
			editor._reactInternals = { return: { memoizedProps: { collection: env.collections.collDyn } } };
			const editorVdom = editor.render();
			const filtersChildren = editorVdom.props.children[1].props.children;
			assert.equal(filtersChildren.length, 1);
			assert.deepEqual(filtersChildren[0].props.includeIds, ['uc-backlog']);
			assert.deepEqual(filtersChildren[0].props.excludeIds, ['uc-done']);
			assert.equal(filtersChildren[0].props.metrics.length, 1);

			// GamepadUI filter modal (appFilter === uiStore.collectionsAppFilter) is untouched.
			const gamepadEditor = new MockFilterEditor();
			gamepadEditor.props = { appFilter: env.uiStore.collectionsAppFilter };
			const gamepadVdom = gamepadEditor.render();
			assert.equal(gamepadVdom.props.children[1].props.children.length, 0);

			// cleanupInjectors() preserves mounted MobX reactive render instead of re-initializing on next render.
			injectorsMod.cleanupInjectors();
			assert.equal(Object.prototype.hasOwnProperty.call(view, 'render'), true, 'mounted observer keeps its single reactive render on cleanup');
			assert.equal('_sortiumMobxRender' in view, false);
		} finally {
			filterEngineMod.filterEngine.stop();
			injectorsMod.cleanupInjectors();
			await settingsMod.saveSettings({
				...settingsMod.getSettings(),
				syncSidebarFilter: true,
				enableCollectionFiltering: true,
				collectionFilterRules: {},
			});
			delete global.collectionStore;
			delete global.uiStore;
		}
	});
});
