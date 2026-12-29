import {
	DialogBodyText,
	DialogButton,
	DialogControlsSection,
	DialogControlsSectionHeader,
	Field,
	TextField,
	Toggle,
} from '@steambrew/client';
import { useState, useEffect, useRef } from 'react';
import { logger } from '../services/logger';
import {
	initSettings,
	getSettings,
	getAvailableStreams,
	saveSettings,
	subscribeSettings,
	clearCache,
	type PluginSettings,
	type DataStream,
} from '../services/settings';
import { queueService } from '../services/queue';
import { formatProgressFeedback } from '../utils/sorting';

function getEnabledFetchableStreamIds(streams: DataStream[], settings: PluginSettings | null): string[] {
	if (!settings) return [];
	const ids = new Set<string>();
	for (const stream of streams) {
		const isEnabled = settings.enabledStreams[stream.id] ?? stream.defaultEnabled !== false;
		if (!isEnabled || stream.native) continue;
		if (!stream.derived) {
			ids.add(stream.id);
			continue;
		}
		// Sync underlying source streams needed by enabled derived metrics even if the raw stream is hidden.
		for (const metric of stream.metrics) {
			if (metric.sourceStream && settings.enabledMetrics[metric.id] !== false) {
				ids.add(metric.sourceStream);
			}
		}
	}
	return Array.from(ids);
}

/**
 * Renders the Sortium configuration interface in the Steam client settings.
 * Allows managing data stream toggles, metric visibility, and cache operations.
 */
export default function SettingsMenu() {
	const [settings, setSettingsState] = useState<PluginSettings | null>(null);
	const [streams, setStreams] = useState<DataStream[]>([]);
	const [isConfirmingClear, setIsConfirmingClear] = useState(false);
	const [isSyncing, setIsSyncing] = useState(false);
	const [syncFeedback, setSyncFeedback] = useState<{ text: string; color: string } | null>(null);
	const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({});
	const [softDraft, setSoftDraft] = useState('');
	const [hardDraft, setHardDraft] = useState('');
	const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		let isMounted = true;
		const unsubscribe = subscribeSettings(() => {
			if (isMounted) {
				setSettingsState(getSettings());
				setStreams(getAvailableStreams());
			}
		});

		initSettings().then(() => {
			if (isMounted) {
				setSettingsState(getSettings());
				setStreams(getAvailableStreams());
			}
		});

		return () => {
			isMounted = false;
			unsubscribe();
			if (feedbackTimerRef.current) {
				clearTimeout(feedbackTimerRef.current);
				feedbackTimerRef.current = null;
			}
		};
	}, []);

	const enabledFetchableIds = getEnabledFetchableStreamIds(streams, settings);
	const enabledFetchableKey = enabledFetchableIds.join(',');

	useEffect(() => {
		if (!enabledFetchableKey) return;

		const streamIds = enabledFetchableKey.split(',');
		let wasRunning = false;

		const updateFeedback = () => {
			const progress = queueService.getSyncProgress(streamIds);
			if (progress.isRunning || progress.totalPending > 0) {
				wasRunning = true;
				const feedback = formatProgressFeedback(progress, streams);
				setSyncFeedback({ text: feedback.text, color: feedback.color });
			} else if (wasRunning) {
				wasRunning = false;
				setSyncFeedback({ text: '✓ Complete: All games up to date', color: '#a4d007' });
			}
		};

		updateFeedback();
		const unsubscribe = queueService.subscribe(updateFeedback);
		const interval = setInterval(() => {
			if (queueService.getSyncProgress(streamIds).isRateLimited) {
				updateFeedback();
			}
		}, 1000);

		return () => {
			unsubscribe();
			clearInterval(interval);
		};
	}, [enabledFetchableKey, streams]);

	useEffect(() => {
		if (!settings) return;
		setSoftDraft(String(settings.softCacheDays));
		setHardDraft(String(settings.hardCacheDays));
	}, [settings?.softCacheDays, settings?.hardCacheDays]);

	if (!settings) {
		return <Field label="Loading Sortium Configuration..." />;
	}

	const patchSettings = async (patch: Partial<PluginSettings>) => {
		const nextSettings = { ...getSettings(), ...patch };
		setSettingsState(nextSettings);
		await saveSettings(nextSettings);
	};

	const commitCacheDays = (field: 'softCacheDays' | 'hardCacheDays') => {
		const raw = field === 'softCacheDays' ? softDraft : hardDraft;
		const parsed = parseInt(raw.trim(), 10);
		const current = getSettings();
		if (!Number.isFinite(parsed) || parsed < 1) {
			setSoftDraft(String(current.softCacheDays));
			setHardDraft(String(current.hardCacheDays));
			return;
		}

		// Keep softCacheDays <= hardCacheDays so background refresh thresholds never invert.
		const nextSoft = field === 'softCacheDays' ? parsed : Math.min(current.softCacheDays, parsed);
		const nextHard = field === 'hardCacheDays' ? parsed : Math.max(current.hardCacheDays, parsed);
		setSoftDraft(String(nextSoft));
		setHardDraft(String(nextHard));

		if (nextSoft !== current.softCacheDays || nextHard !== current.hardCacheDays) {
			void patchSettings({ softCacheDays: nextSoft, hardCacheDays: nextHard });
		}
	};

	const handleCacheKeyDown = (field: 'softCacheDays' | 'hardCacheDays') => (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === 'Enter') {
			commitCacheDays(field);
		}
	};

	const executeClearCache = async () => {
		const success = await clearCache();
		if (success) {
			queueService.clearMemoryCache();
			logger.info('Sortium Cache cleared successfully.');
		} else {
			logger.error('Failed to clear Sortium Cache.');
		}
		setIsConfirmingClear(false);
	};

	const executeForceSync = async () => {
		if (streams.length === 0 || isSyncing) return;
		setIsSyncing(true);

		if (enabledFetchableIds.length === 0) {
			setSyncFeedback({ text: 'No external streams enabled', color: '#ffc82c' });
			setIsSyncing(false);
			if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
			feedbackTimerRef.current = setTimeout(() => setSyncFeedback(null), 4000);
			return;
		}

		try {
			await queueService.syncLibrary(enabledFetchableIds);
			const progress = queueService.getSyncProgress(enabledFetchableIds);
			const feedback = formatProgressFeedback(progress, streams);
			setSyncFeedback({ text: feedback.text, color: feedback.color });
		} catch (error) {
			logger.error('Failed to execute force sync:', error);
			setSyncFeedback({ text: 'Sync failed', color: '#ff5555' });
		} finally {
			setIsSyncing(false);
		}
	};

	return (
		<>
			<DialogControlsSection>
				<DialogControlsSectionHeader>Data Streams & Metrics</DialogControlsSectionHeader>
				<DialogBodyText>
					Select which data sources and specific metrics to display in your sorting menu.
				</DialogBodyText>

				{streams.map((stream) => {
					const isStreamEnabled = settings.enabledStreams[stream.id] ?? stream.defaultEnabled !== false;
					const describedMetrics = stream.metrics.filter((m) => Boolean(m.description));
					const hasDetails = Boolean(stream.description) || describedMetrics.length > 0;
					const showDetailsLabel = stream.detailsLabel || 'Show details';
					const hideDetailsLabel = /^show\b/i.test(showDetailsLabel)
						? showDetailsLabel.replace(/^show\b/i, 'Hide')
						: `Hide ${showDetailsLabel}`;

					return (
						<div key={stream.id} style={{ marginBottom: '24px' }}>
							<Field
								label={stream.name}
								bottomSeparator={isStreamEnabled ? 'none' : 'standard'}
							>
								<Toggle
									value={isStreamEnabled}
									onChange={(checked) =>
										void patchSettings({
											enabledStreams: { ...getSettings().enabledStreams, [stream.id]: checked },
										})
									}
								/>
							</Field>

							{isStreamEnabled && (
								<div style={{ marginLeft: '24px', marginTop: '8px', borderLeft: '2px solid rgba(255,255,255,0.1)', paddingLeft: '16px' }}>
									{stream.metrics.map((metric) => (
										<Field
											key={metric.id}
											label={metric.name}
											bottomSeparator="none"
										>
											<Toggle
												value={settings.enabledMetrics[metric.id] !== false}
												onChange={(checked) =>
													void patchSettings({
														enabledMetrics: { ...getSettings().enabledMetrics, [metric.id]: checked },
													})
												}
											/>
										</Field>
									))}

									{hasDetails && (
										<div style={{ marginTop: '8px' }}>
											<DialogButton
												onClick={() =>
													setExpandedDetails((prev) => ({ ...prev, [stream.id]: !prev[stream.id] }))
												}
												style={{ paddingInline: '10px', width: 'auto' }}
											>
												{expandedDetails[stream.id] ? `${hideDetailsLabel} ▾` : `${showDetailsLabel} ▸`}
											</DialogButton>
											{expandedDetails[stream.id] && (
												<div
													style={{
														marginTop: '10px',
														padding: '10px 12px',
														borderRadius: '4px',
														background: 'rgba(255,255,255,0.04)',
														fontSize: '12px',
														lineHeight: '1.5',
														color: '#b8bcbf',
													}}
												>
													{stream.description && (
														<div style={{ marginBottom: describedMetrics.length > 0 ? '10px' : '0', color: '#dcdedf' }}>
															{stream.description}
														</div>
													)}
													{describedMetrics.map((metric) => (
														<div key={metric.id} style={{ marginBottom: '8px' }}>
															<strong style={{ color: '#ffffff' }}>{metric.name}:</strong> {metric.description}
														</div>
													))}
												</div>
											)}
										</div>
									)}
								</div>
							)}
						</div>
					);
				})}
			</DialogControlsSection>

			<DialogControlsSection>
				<DialogControlsSectionHeader>Sorting Behavior</DialogControlsSectionHeader>
				<Field
					label="Per-Collection Sort"
					description="Remember each collection's sort option and direction independently instead of sharing one global sort."
					bottomSeparator="none"
				>
					<Toggle
						value={settings.perCollectionSort}
						onChange={(checked) => void patchSettings({ perCollectionSort: checked })}
					/>
				</Field>
			</DialogControlsSection>

			<DialogControlsSection>
				<DialogControlsSectionHeader>Collection Filtering</DialogControlsSectionHeader>
				<Field
					label="Sync Sidebar Search & Filters"
					description="Filter the right-hand Collection View to match active sidebar search text or filters (pauses automatically while editing a dynamic collection)."
					bottomSeparator="standard"
				>
					<Toggle
						value={settings.syncSidebarFilter}
						onChange={(checked) => void patchSettings({ syncSidebarFilter: checked })}
					/>
				</Field>
				<Field
					label="Dynamic Collection Filtering"
					description="Add Include/Exclude collections and Sortium metric filters inside Steam's Dynamic Collection editor."
					bottomSeparator="none"
				>
					<Toggle
						value={settings.enableCollectionFiltering}
						onChange={(checked) => void patchSettings({ enableCollectionFiltering: checked })}
					/>
				</Field>
			</DialogControlsSection>

			<DialogControlsSection>
				<DialogControlsSectionHeader>Data Management</DialogControlsSectionHeader>
				<Field
					label="Soft Cache Expiration (Days)"
					description="Data older than this will be fetched quietly in the background without blocking the UI."
					childrenLayout="below"
					inlineWrap="shift-children-below"
					bottomSeparator="standard"
				>
					<TextField
						mustBeNumeric
						rangeMin={1}
						value={softDraft}
						onChange={(e) => setSoftDraft(e.target.value)}
						onBlur={() => commitCacheDays('softCacheDays')}
						onKeyDown={handleCacheKeyDown('softCacheDays')}
					/>
				</Field>
				<Field
					label="Hard Cache Expiration (Days)"
					description="Data older than this will be treated as missing and force a UI loading state until fetched."
					childrenLayout="below"
					inlineWrap="shift-children-below"
					bottomSeparator="standard"
				>
					<TextField
						mustBeNumeric
						rangeMin={1}
						value={hardDraft}
						onChange={(e) => setHardDraft(e.target.value)}
						onBlur={() => commitCacheDays('hardCacheDays')}
						onKeyDown={handleCacheKeyDown('hardCacheDays')}
					/>
				</Field>
				<Field
					label="Force Sync Library"
					description="Scans your entire game library across all enabled streams in the background."
					bottomSeparator="standard"
				>
					<div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
						<DialogButton onClick={executeForceSync} disabled={isSyncing} style={{ paddingInline: '10px' }}>
							{isSyncing ? 'Evaluating...' : 'Force Sync'}
						</DialogButton>
						{syncFeedback && (
							<span style={{ fontSize: '13px', color: syncFeedback.color }}>
								{syncFeedback.text}
							</span>
						)}
					</div>
				</Field>
				<Field label="Clear Local Cache" description="Force the plugin to delete all stored game data." bottomSeparator="standard">
					{!isConfirmingClear ? (
						<DialogButton onClick={() => setIsConfirmingClear(true)} style={{ paddingInline: '10px' }}>
							Clear Cache
						</DialogButton>
					) : (
						<div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px' }}>
							<span style={{ color: '#ff5c5c', fontSize: '12px', fontWeight: 'bold' }}>
								Are you sure? This will significantly slow down sorting until data is re-fetched.
							</span>
							<div style={{ display: 'flex', gap: '8px' }}>
								<DialogButton onClick={() => setIsConfirmingClear(false)} style={{ paddingInline: '10px' }}>
									Cancel
								</DialogButton>
								<DialogButton
									onClick={executeClearCache}
									style={{ paddingInline: '10px' }}
								>
									Confirm Delete
								</DialogButton>
							</div>
						</div>
					)}
				</Field>
			</DialogControlsSection>

			<DialogControlsSection>
				<DialogControlsSectionHeader>Advanced & Debugging</DialogControlsSectionHeader>
				<Field
					label="Enable Developer Logging"
					description="Print debug information to the Millennium developer console."
					bottomSeparator="standard"
				>
					<Toggle value={settings.enableLogging} onChange={(checked) => void patchSettings({ enableLogging: checked })} />
				</Field>
				<Field label="Last Used Metric" description={settings.lastUsedMetric || 'None'} bottomSeparator="none" />
			</DialogControlsSection>
		</>
	);
}
