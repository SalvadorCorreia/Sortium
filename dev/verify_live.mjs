#!/usr/bin/env node
/**
 * Strict live-Steam verification harness for Sortium via Chrome DevTools Protocol (http://127.0.0.1:8080/json).
 * Fails immediately on any uncaught Runtime.exceptionThrown, CDP exceptionDetails, missing panel registration,
 * broken interactive filter callbacks, or rendered Filter Editor overflow.
 *
 * Usage:
 *   node dev/verify_live.mjs            # Verify currently loaded Sortium in running Steam
 *   node dev/verify_live.mjs --reload   # Hot-reload .millennium/Dist/index.js first, then verify
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const CDP_URL = process.env.STEAM_CDP_URL || 'http://127.0.0.1:8080/json';
const RELOAD_BUNDLE = process.argv.includes('--reload');
const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const BUNDLE_PATH = path.join(ROOT_DIR, '.millennium/Dist/index.js');

function fetchTargets() {
	return new Promise((resolve, reject) => {
		http
			.get(CDP_URL, (res) => {
				let body = '';
				res.on('data', (chunk) => (body += chunk));
				res.on('end', () => {
					try {
						resolve(JSON.parse(body));
					} catch (err) {
						reject(err);
					}
				});
			})
			.on('error', reject);
	});
}

function connectTarget(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const exceptions = [];
		let nextId = 1;
		const pending = new Map();

		ws.addEventListener('open', () => {
			const send = (method, params = {}) =>
				new Promise((res, rej) => {
					const id = nextId++;
					pending.set(id, { res, rej });
					ws.send(JSON.stringify({ id, method, params }));
				});

			const evalStrict = async (expression) => {
				const result = await send('Runtime.evaluate', {
					expression,
					awaitPromise: true,
					returnByValue: true,
				});
				if (result?.exceptionDetails) {
					const detail =
						result.exceptionDetails.exception?.description ||
						result.exceptionDetails.text ||
						'Unknown Runtime.evaluate exception';
					throw new Error(`CDP evaluation threw: ${detail}`);
				}
				return result?.result?.value;
			};

			send('Runtime.enable')
				.then(() => resolve({ ws, evalStrict, exceptions, close: () => ws.close() }))
				.catch(reject);
		});

		ws.addEventListener('message', (event) => {
			const msg = JSON.parse(event.data);
			if (msg.id && pending.has(msg.id)) {
				const { res, rej } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) rej(new Error(`CDP error: ${msg.error.message}`));
				else res(msg.result);
				return;
			}
			if (msg.method === 'Runtime.exceptionThrown') {
				const desc =
					msg.params?.exceptionDetails?.exception?.description ||
					msg.params?.exceptionDetails?.text ||
					'Uncaught runtime exception';
				exceptions.push(desc);
			}
		});

		ws.addEventListener('error', (err) => reject(err));
	});
}

async function main() {
	const targets = await fetchTargets();
	const sharedTarget = targets.find((t) => t.title === 'SharedJSContext');
	const steamTarget = targets.find((t) => t.title === 'Steam');
	assert.ok(sharedTarget, 'SharedJSContext CDP target not found — is Steam running with DevTools enabled?');

	const shared = await connectTarget(sharedTarget.webSocketDebuggerUrl);
	const steamWin = steamTarget ? await connectTarget(steamTarget.webSocketDebuggerUrl) : null;

	try {
		// Clear historical buffered console/exception events before our active checks begin.
		await new Promise((r) => setTimeout(r, 150));
		const startExceptionCount = shared.exceptions.length;

		if (RELOAD_BUNDLE) {
			assert.ok(fs.existsSync(BUNDLE_PATH), `Bundle missing at ${BUNDLE_PATH}. Run pnpm run build first.`);
			const bundleCode = fs.readFileSync(BUNDLE_PATH, 'utf8');
			await shared.evalStrict(`(async () => {
				window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS?.sortium?.onDismount?.();
				eval(${JSON.stringify(bundleCode)});
				const mounted = window.PLUGIN_LIST.sortium.default();
				if (window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS) {
					window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS.sortium = mounted;
				}
				await new Promise((r) => setTimeout(r, 250));
				return true;
			})()`);
			console.log('ok - hot-reloaded .millennium/Dist/index.js cleanly');
		}

		// 1. Plugin & Settings registration check
		const reg = await shared.evalStrict(`(() => ({
			hasPluginEntry: typeof window.PLUGIN_LIST?.sortium?.default === 'function',
			panelTitle: window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS?.sortium?.title || null,
			hasSettingsContent: Boolean(window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS?.sortium?.content),
			hasDismount: typeof window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS?.sortium?.onDismount === 'function',
		}))()`);
		assert.equal(reg.hasPluginEntry, true, 'PLUGIN_LIST.sortium.default missing');
		assert.equal(reg.panelTitle, 'Sortium', 'MILLENNIUM_SIDEBAR_NAVIGATION_PANELS.sortium not registered');
		assert.equal(reg.hasSettingsContent, true, 'Sortium SettingsMenu content missing');
		assert.equal(reg.hasDismount, true, 'Sortium onDismount missing');
		console.log('ok - Sortium plugin and Settings panel registered');

		// 2. Steam runtime descriptor & seam check
		const seams = await shared.evalStrict(`(() => {
			const api = window.MILLENNIUM_API;
			const kL = api.findModuleExport((e) => typeof e === 'function' && e.prototype?.OnChange && e.toString().includes('onSortChangeCallback'));
			const h3 = api.findModuleExport((e) => typeof e === 'function' && e.prototype?.BindContainerRef && e.prototype?.FreezeCollection);
			const bL = api.findModuleExport((e) => typeof e === 'function' && e.prototype?.GetFilterOptions && e.prototype?.OnSaveClick);
			const metricMemo = api.findModule((m) => m.__millennium_internal_LibraryItemSortMetric)?.__millennium_internal_LibraryItemSortMetric;
			const filterCls = api.findModule((m) => m.FilterBucket && m.FilterArea && m.DropDownContainer);
			const tagCls = api.findModule((m) => m.FilterTag && m.FiltertagSpacer);
			const uiDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window.uiStore), 'collectionsAppFilter');
			return {
				kL: Boolean(kL),
				h3: Boolean(h3),
				bL: Boolean(bL),
				metricMemo: Boolean(metricMemo),
				filterCls: Boolean(filterCls?.Container && filterCls?.Filters && filterCls?.FilterBucket && filterCls?.FilterBucketLabel && filterCls?.DropDownContainer),
				filterContainerClass: filterCls?.Container || null,
				tagCls: Boolean(tagCls?.FilterTag && tagCls?.FiltertagSpacer),
				uiSyncActive: Boolean(uiDesc?.get?.toString().includes('syncSidebarFilter')),
				ownSaveLocked: Object.prototype.hasOwnProperty.call(window.collectionStore, 'SaveCollection'),
				ownResetLocked: Object.prototype.hasOwnProperty.call(window.uiStore, 'ResetSearch'),
			};
		})()`);
		for (const [key, expected] of [
			['kL', true],
			['h3', true],
			['bL', true],
			['metricMemo', true],
			['filterCls', true],
			['tagCls', true],
			['uiSyncActive', true],
			['ownSaveLocked', false],
			['ownResetLocked', false],
		]) {
			assert.equal(seams[key], expected, `Steam seam invariant failed: ${key}=${seams[key]} (expected ${expected})`);
		}
		console.log('ok - all Steam ESM components, CSS class maps, and @bind seams verified');

		// 3. Interactive Filter Editor & FilterEngine end-to-end check (non-destructive, exits search cleanly)
		const interaction = await shared.evalStrict(`(async () => {
			const api = window.MILLENNIUM_API;
			const bL = api.findModuleExport((e) => typeof e === 'function' && e.prototype?.GetFilterOptions && e.prototype?.OnSaveClick);
			const filterMod = api.findModule((m) => m.FilterBucket && m.FilterArea && m.DropDownContainer);
			const sampleColl = window.collectionStore.userCollections.find((c) => c.apps && c.apps.size > 0);
			const freshFilter = new (window.uiStore.collectionsAppFilter.constructor)();
			const inst = new bL({ appFilter: freshFilter, bShowHeader: true, fnOnChange: () => {} });
			const vdom = inst.render();
			const filtersEl = vdom.props.children.find(
				(c) => typeof c?.props?.className === 'string' && c.props.className.includes(filterMod.Filters),
			);
			const sideCol = filtersEl?.props?.children?.find((c) => c?.key === 'sortium-filter-column');
			if (!sideCol) throw new Error('SortiumFilterSideColumn not injected into bL');

			// Verify GamepadUI modal exclusion
			const modalInst = new bL({ appFilter: window.uiStore.collectionsAppFilter });
			const modalVdom = modalInst.render();
			const modalFilters = modalVdom.props.children.find(
				(c) => typeof c?.props?.className === 'string' && c.props.className.includes(filterMod.Filters),
			);
			const modalHasSortium = Boolean(modalFilters?.props?.children?.some((c) => c?.key === 'sortium-filter-column'));

			const wasSearchActive = window.uiStore.BIsSearchActive();
			let includeMatched = null;
			let metricMatched = null;
			let searchByTypeActive = false;
			if (sampleColl && !wasSearchActive) {
				sideCol.props.onAddCollection('include', sampleColl.id);
				searchByTypeActive = window.uiStore.BIsSearchByTypeActive();
				includeMatched = window.collectionStore.allAppsCollection.allApps.filter(
					(a) => window.uiStore.currentAppFilter.MatchesScored(a) > 0,
				).length;
				sideCol.props.onAddMetric({ metric: 'hltb_main', op: 'lt', value: 10 });
				metricMatched = window.collectionStore.allAppsCollection.allApps.filter(
					(a) => window.uiStore.currentAppFilter.Matches(a) && window.uiStore.currentAppFilter.MatchesScored(a) > 0,
				).length;
				window.uiStore.ExitSearch();
			}

			return {
				hasSideCol: true,
				modalHasSortium,
				skippedSearchInteraction: wasSearchActive,
				testedCollection: sampleColl?.displayName || null,
				includeMatched,
				metricMatched,
				searchByTypeActive,
				cleanedUp: wasSearchActive || !window.uiStore.BIsSearchActive(),
			};
		})()`);
		assert.equal(interaction.hasSideCol, true);
		assert.equal(interaction.modalHasSortium, false, 'GamepadUI modal should not receive Sortium controls');
		if (interaction.testedCollection && !interaction.skippedSearchInteraction) {
			assert.equal(interaction.searchByTypeActive, true, 'Adding Include collection must activate BIsSearchByTypeActive()');
			assert.ok(interaction.includeMatched > 0, 'Include collection filter matched 0 games unexpectedly');
			assert.equal(typeof interaction.metricMatched, 'number', 'Metric filter evaluation failed');
		}
		assert.equal(interaction.cleanedUp, true, 'ExitSearch failed to clear active search');
		console.log(
			`ok - Filter Editor interaction verified (${interaction.testedCollection || 'no non-empty collection'}: include=${interaction.includeMatched ?? 'n/a'}, metric=${interaction.metricMatched ?? 'n/a'})`,
		);

		// 4. Rendered DOM geometry check (if Steam Library window is accessible and Filter Editor is rendered)
		if (steamWin && seams.filterContainerClass) {
			const layout = await steamWin.evalStrict(`(() => {
				const pane = document.querySelector(${JSON.stringify('.' + seams.filterContainerClass)});
				if (!pane) return { rendered: false };
				const paneRect = pane.getBoundingClientRect();
				const inputs = Array.from(pane.querySelectorAll('input'));
				const overflows = inputs
					.map((inp) => {
						const r = inp.getBoundingClientRect();
						const parentR = inp.parentElement?.getBoundingClientRect();
						return {
							overflowsPane: paneRect.width > 0 && r.right > paneRect.right + 2,
							overflowsParent: parentR && parentR.width > 0 && r.right > parentR.right + 2,
						};
					})
					.filter((x) => x.overflowsPane || x.overflowsParent);
				return { rendered: true, inputCount: inputs.length, overflowCount: overflows.length };
			})()`);
			if (layout.rendered) {
				assert.equal(layout.overflowCount, 0, `Detected ${layout.overflowCount} overflowing input(s) inside Filter Editor`);
				console.log(`ok - rendered Filter Editor DOM layout verified (${layout.inputCount} inputs, 0 overflows)`);
			}
		}

		// 5. Verify zero uncaught exceptions occurred during our verification run
		const newExceptions = shared.exceptions.slice(startExceptionCount);
		assert.deepEqual(newExceptions, [], `Uncaught runtime exceptions during verification: ${newExceptions.join('\n')}`);
		console.log('ok - zero uncaught runtime exceptions');
	} finally {
		shared.close();
		steamWin?.close();
	}
}

main().catch((err) => {
	console.error('LIVE VERIFICATION FAILED:', err.message);
	process.exit(1);
});
