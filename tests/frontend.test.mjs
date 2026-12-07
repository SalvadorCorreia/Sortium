import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const TMP_OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'sortium-fe-test-'));

// Shared mock RPC state mutated by individual test cases.
let savedDiskSettings;
let failNextSave = false;
let fetchedAppIds = [];
let appendedBatches = [];
let cachedDiskData = {};

function resetMockBackend() {
	savedDiskSettings = {
		enabledStreams: { steam: true, hltb: true, sh: true },
		enabledMetrics: { steam_1: true, steam_5: true, hltb_main: true, sh_median: true },
		sortDirection: '',
		lastUsedMetric: '',
		showcaseSortStates: {},
		softCacheDays: 30,
		hardCacheDays: 120,
		enableLogging: false,
	};
	failNextSave = false;
	fetchedAppIds = [];
	appendedBatches = [];
	const now = Math.floor(Date.now() / 1000);
	cachedDiskData = {
		'440': { data: { story: 120 }, fetchedAt: now, error: false },
		'620': { data: { story: 600 }, fetchedAt: now, error: false },
	};
}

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
					delay: 10,
					native: false,
					supportsNonSteam: false,
					metrics: [{ id: 'hltb_main', name: 'Main Story', type: 'time', defaultDir: 'desc' }],
				},
			],
		}),
	GetSettings: async () => JSON.stringify({ success: true, data: savedDiskSettings }),
	SaveSettings: async ({ settings_json }) => {
		if (failNextSave) {
			failNextSave = false;
			return JSON.stringify({ success: false, error: 'simulated disk error' });
		}
		savedDiskSettings = JSON.parse(settings_json);
		return JSON.stringify({ success: true });
	},
	GetCacheBatch: async ({ args_json }) => {
		const { app_ids } = JSON.parse(args_json);
		const data = {};
		for (const id of app_ids) {
			if (cachedDiskData[id]) data[id] = cachedDiskData[id];
		}
		return JSON.stringify({ success: true, data });
	},
	AppendToCache: async ({ args_json }) => {
		appendedBatches.push(JSON.parse(args_json));
		return JSON.stringify({ success: true });
	},
	FetchStreamData: async ({ args_json }) => {
		const { app_id } = JSON.parse(args_json);
		fetchedAppIds.push(app_id);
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
		const reactiveRender = function () {
			return {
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
			};
		};
		Object.defineProperty(this, 'render', { value: reactiveRender, configurable: false, writable: false });
		return reactiveRender();
	}
}

class MockCapsuleClass {
	BHasVerticalCapsule() {}
}

const MockCapsuleMemo = {
	type: () => ({ type: 'div', props: { children: [{ type: 'img' }, { type: 'span' }] } }),
};

function makePatch(obj, prop, fn, mode) {
	const orig = obj[prop];
	obj[prop] = function (...args) {
		if (mode === 'replace') return fn.call(this, args);
		const res = orig.apply(this, args);
		return fn.call(this, args, res);
	};
	return {
		original: orig,
		unpatch: () => {
			obj[prop] = orig;
		},
	};
}

const origModuleLoad = Module._load;
let settingsMod;
let queueMod;
let sortingMod;
let injectorsMod;

before(async () => {
	resetMockBackend();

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
			path.join(ROOT_DIR, 'frontend/utils/injectors.tsx'),
		],
		{ cwd: ROOT_DIR, stdio: 'pipe' },
	);

	Module._load = function (request, parent, isMain) {
		if (request === '@steambrew/client') {
			return {
				callable: (name) => (args) => rpcHandlers[name](args),
				Focusable: () => null,
				findModuleExport: (pred) => (pred(MockSortingDropDown) ? MockSortingDropDown : null),
				findModule: (pred) => {
					const mods = [
						{ CapsuleClass: MockCapsuleClass, TK: MockCapsuleMemo },
						{ LibraryItemBoxSubscript: 'sub-cls', LibraryItemBox: 'box-cls' },
						{ IconButton: 'icon-btn-cls' },
					];
					return mods.find(pred) || null;
				},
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
			[440, { appid: 440, app_type: 1, sort_as: 'tf2' }],
			[620, { appid: 620, app_type: 1, sort_as: 'portal 2' }],
			[3500000001, { appid: 3500000001, app_type: 0x40000000, sort_as: 'nonsteam game' }],
			[999999, { appid: 999999, app_type: 0x40000001, sort_as: 'shortcut bitmask' }],
		]),
		GetAppOverviewByAppID: (id) => global.appStore.m_mapApps.get(id),
	};

	const cjsRequire = Module.createRequire(import.meta.url);
	settingsMod = cjsRequire(path.join(TMP_OUT, 'services/settings.js'));
	queueMod = cjsRequire(path.join(TMP_OUT, 'services/queue.js'));
	sortingMod = cjsRequire(path.join(TMP_OUT, 'utils/sorting.js'));
	injectorsMod = cjsRequire(path.join(TMP_OUT, 'utils/injectors.js'));

	await settingsMod.initSettings();
});

after(() => {
	injectorsMod?.cleanupInjectors();
	queueMod?.queueService.dismount();
	Module._load = origModuleLoad;
	fs.rmSync(TMP_OUT, { recursive: true, force: true });
});

function makeShowcaseElements() {
	return [
		{ props: { children: { props: { children: { props: { app: { appid: 440, sort_as: 'aaa' }, bHidePortrait: false } } } } } },
		{ props: { children: { props: { children: { props: { app: { appid: 620, sort_as: 'bbb' }, bHidePortrait: false } } } } } },
	];
}

describe('sorting utilities', () => {
	test('sorts desc/asc with missing values last and alphabetical tie-breaking', () => {
		const data = { 440: { story: 120 }, 620: { story: 600 }, 730: { story: 120 } };
		const items = [
			{ appid: 999, sort_as: 'missing' },
			{ appid: 730, sort_as: 'beta' },
			{ appid: 440, sort_as: 'alpha' },
			{ appid: 620, sort_as: 'gamma' },
		];

		const desc = sortingMod.sortApps(items, 'hltb_main', (id) => data[id] ?? null, 'desc');
		assert.deepEqual(
			desc.map((i) => i.appid),
			[620, 440, 730, 999],
		);

		const asc = sortingMod.sortApps(items, 'hltb_main', (id) => data[id] ?? null, 'asc');
		assert.deepEqual(
			asc.map((i) => i.appid),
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
	});
});

describe('settings service', () => {
	test('defaults sortDirection to empty and guards rollback on superseded failed saves', async () => {
		assert.equal(settingsMod.getSettings().sortDirection, '');

		failNextSave = true;
		const p1 = settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: 'hltb_main' });
		const p2 = settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: 'sh_median' });
		const [ok1, ok2] = await Promise.all([p1, p2]);

		assert.equal(ok1, false);
		assert.equal(ok2, true);
		assert.equal(settingsMod.getSettings().lastUsedMetric, 'sh_median');

		await settingsMod.saveSettings({ ...settingsMod.getSettings(), lastUsedMetric: '', sortDirection: '' });
	});
});

describe('queue service', () => {
	test('skips non-Steam shortcuts without network calls and does not notify when already cached', async () => {
		const revBefore = queueMod.queueService.getRevision();
		const res = await queueMod.queueService.enqueue([440, 620, 3500000001, 999999], 'hltb');

		assert.equal(res.queued, 0);
		assert.equal(fetchedAppIds.length, 0);
		assert.equal(queueMod.queueService.getEntryState('hltb', 3500000001), 'ERROR_CACHE');
		assert.equal(queueMod.queueService.getEntryState('hltb', 999999), 'ERROR_CACHE');
		assert.equal(queueMod.queueService.hasCacheEntry('hltb', 3500000001), true);

		const revAfterLoad = queueMod.queueService.getRevision();
		assert.ok(revAfterLoad > revBefore);

		// Re-enqueueing already-cached games must be a silent no-op (prevents 1s re-render loops).
		await queueMod.queueService.enqueue([440, 620, 3500000001, 999999], 'hltb');
		assert.equal(queueMod.queueService.getRevision(), revAfterLoad);
	});
});

describe('native Steam injectors', () => {
	test('preserves native Last Played order by default and toggles direction idempotently', () => {
		injectorsMod.injectNativeSortingDropdown();

		const dd = new MockSortingDropDown();
		dd.props = { initialValue: 5, onSortChangeCallback: () => {} };
		const els = makeShowcaseElements();
		dd._reactInternals = {
			return: {
				pendingProps: { showcase: { nShowcaseId: 9, eSortBy: 5 } },
				memoizedProps: null,
				sibling: { pendingProps: [{ props: { childElements: els } }] },
				alternate: null,
			},
		};

		dd.render();
		const vdom1 = dd.render();
		assert.equal(els[0].props.children.props.children.props.app.appid, 440);

		// Toggle desc -> asc reverses order.
		vdom1.props.children[2].props.onToggle();
		const vdom2 = dd.render();
		assert.equal(els[0].props.children.props.children.props.app.appid, 620);

		// Toggle asc -> desc restores original order.
		vdom2.props.children[2].props.onToggle();
		dd.render();
		assert.equal(els[0].props.children.props.children.props.app.appid, 440);
	});

	test('keeps W0 memo busted across React 18 double-buffered renders and updates live fiber on toggle', async () => {
		await settingsMod.saveSettings({
			...settingsMod.getSettings(),
			showcaseSortStates: { '1': { metric: 'hltb_main', sortDirection: 'desc' } },
		});

		const dd = new MockSortingDropDown();
		dd.props = { initialValue: 1, onSortChangeCallback: () => {} };

		// Render 1 (mount)
		const els1 = makeShowcaseElements();
		const w0Current = {
			pendingProps: { showcase: { nShowcaseId: 1, eSortBy: 1 } },
			memoizedProps: null,
			sibling: { pendingProps: [{ props: { childElements: els1 } }] },
			alternate: null,
		};
		dd._reactInternals = { return: w0Current };
		dd.render();
		const vdom1 = dd.render();
		assert.equal(els1[0].props.children.props.children.props.app.appid, 620);
		assert.equal(els1[0].props.children.props.children.props._sortiumMetric, 'hltb_main');
		assert.equal(w0Current.pendingProps._sortiumBustMemo, true);
		w0Current.memoizedProps = w0Current.pendingProps;

		// Render 2 (WIP alternate with fresh props lacking _sortiumBustMemo)
		const els2 = makeShowcaseElements();
		const w0Wip = {
			pendingProps: { showcase: { nShowcaseId: 1, eSortBy: 1 } },
			memoizedProps: w0Current.memoizedProps,
			sibling: { pendingProps: [{ props: { childElements: els2 } }] },
			alternate: w0Current,
		};
		w0Current.alternate = w0Wip;
		dd.render();
		assert.equal(els2[0].props.children.props.children.props.app.appid, 620);
		assert.equal(w0Wip.pendingProps._sortiumBustMemo, true);
		w0Wip.memoizedProps = w0Wip.pendingProps;

		// Toggle Asc when w0Wip is live committed fiber and w0Current is stale alternate.
		vdom1.props.children[2].props.onToggle();
		dd._reactInternals = { return: w0Wip };
		dd.render();
		assert.equal(els2[0].props.children.props.children.props.app.appid, 440);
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
		ddCol._reactInternals = {
			return: {
				sibling: {
					pendingProps: {
						appOverviews: [{ appid: 440 }, { appid: 620 }],
						childSections: sections,
						eSortBy: 1,
					},
				},
				alternate: null,
			},
		};
		ddCol.render();
		const colVdom = ddCol.render();
		assert.equal(sections[0].subSectionName, 'Over 10 Hours');
		assert.equal(sections[1].subSectionName, 'Over 1 Hour');

		colVdom.props.children[2].props.onToggle();
		ddCol.render();
		assert.equal(sections[0].subSectionName, 'Over 1 Hour');

		const customBadge = MockCapsuleMemo.type({
			context: 1,
			app: { appid: 620 },
			_sortiumMetric: 'hltb_main',
			bShowFriendsAsIcons: true,
		});
		assert.equal(customBadge.props.children.length, 3);
		assert.equal(customBadge.props.children[1].props.children, '10.0 hrs');

		const nativeBadge = MockCapsuleMemo.type({
			context: 1,
			app: { appid: 620 },
			_sortiumMetric: '',
			bShowFriendsAsIcons: true,
		});
		assert.equal(nativeBadge.props.children.length, 2);

		// Settings -> Storage dropdown has no grid/showcase sibling and must stay untouched.
		const ddStorage = new MockSortingDropDown();
		ddStorage.props = { initialValue: 1, onSortChangeCallback: () => {} };
		ddStorage._reactInternals = { return: { sibling: null, alternate: null } };
		ddStorage.render();
		const storageVdom = ddStorage.render();
		assert.equal(storageVdom.props.children.length, 2);
	});
});
