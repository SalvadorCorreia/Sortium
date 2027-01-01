import { Millennium, definePlugin, IconsModule, sleep } from '@steambrew/client';
import { getAvailableStreams, initSettings } from './services/settings';
import SettingsMenu from './ui/SettingsMenu';
import { logger } from './services/logger';
import { injectNativeSortingDropdown, cleanupInjectors } from './utils/injectors';
import { filterEngine } from './services/filterEngine';
import { queueService } from './services/queue';

const STARTUP_POLL_INTERVAL_MS = 100;
const STARTUP_POLL_MAX_ATTEMPTS = 600;

let isDismounted = false;
let windowHookRegistered = false;

function startSubsystemsSafely(): void {
	try {
		injectNativeSortingDropdown();
	} catch (err) {
		logger.error('Failed to start native UI injectors:', err);
	}
	try {
		filterEngine.start();
	} catch (err) {
		logger.error('Failed to start FilterEngine:', err);
	}
}

async function OnPopupCreation(popup: any) {
	if (isDismounted) return;
	if (popup.m_strName === 'SP Desktop_uid0') {
		startSubsystemsSafely();
		if (getAvailableStreams().length === 0) {
			await initSettings();
		}

		for (let attempt = 0; attempt < STARTUP_POLL_MAX_ATTEMPTS; attempt += 1) {
			if (isDismounted) break;
			try {
				const path = MainWindowBrowserManager?.m_lastLocation?.pathname;
				if (path && path !== '/init' && path !== '/') {
					break;
				}
			} catch {}
			await sleep(STARTUP_POLL_INTERVAL_MS);
		}

		if (isDismounted) return;

		startSubsystemsSafely();
		logger.info('Steam UI stable. Native collection hooks active.');
	}
}

/**
 * Entry point for the Sortium frontend plugin within the Steam Millennium framework.
 * Consumes a plugin setup callback and returns plugin metadata and teardown hooks.
 * Hooks window creation to initialize settings and patch native Steam collection components.
 */
export default definePlugin(() => {
	logger.info('Frontend plugin registered.');

	isDismounted = false;
	queueService.mount();
	startSubsystemsSafely();
	void initSettings();

	if (!windowHookRegistered) {
		windowHookRegistered = true;
		Millennium.AddWindowCreateHook!(OnPopupCreation);
	}

	return {
		title: 'Sortium',
		icon: <IconsModule.Settings />,
		content: <SettingsMenu />,
		onDismount() {
			isDismounted = true;
			filterEngine.stop();
			queueService.dismount();
			cleanupInjectors();
			logger.info('Frontend plugin dismounted.');
		},
	};
});
