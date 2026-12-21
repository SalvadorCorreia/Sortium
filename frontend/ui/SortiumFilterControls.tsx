import React, { useEffect, useState } from 'react';
import { DialogButton, Dropdown, IconsModule, TextField } from '@steambrew/client';
import type { CollectionOption } from '../services/filterEngine';
import type { MetricFilterOp, MetricFilterRule } from '../services/settings';
import {
	formatMetricFilterChip,
	METRIC_FILTER_OP_OPTIONS,
	metricOpRequiresValue,
	type FilterableMetricOption,
} from '../utils/filtering';

/**
 * Resolved Steam CSS class names passed into Sortium's Filter Editor controls.
 */
export interface FilterEditorClassMap {
	filters?: string;
	filterBucket?: string;
	filterBucketLabel?: string;
	dropDownContainer?: string;
}

/**
 * Resolved Steam CSS class names for native Dynamic Collection filter tag chips.
 */
export interface FilterTagClassMap {
	filterTag?: string;
	filterTagSpacer?: string;
	filterTagError?: string;
}

/**
 * Props for the right-hand Sortium column injected beside Steam's Language & Genre column in the Filter Editor.
 */
export interface SortiumFilterSideColumnProps {
	includeIds: string[];
	excludeIds: string[];
	metrics: MetricFilterRule[];
	collections: CollectionOption[];
	cycleBlockedIds: ReadonlySet<string>;
	metricOptions: FilterableMetricOption[];
	classes: FilterEditorClassMap;
	onAddCollection: (bucket: 'include' | 'exclude', collectionId: string) => void;
	onRemoveCollection: (bucket: 'include' | 'exclude', collectionId: string) => void;
	onAddMetric: (predicate: MetricFilterRule) => void;
	onRemoveMetric: (index: number) => void;
}

/**
 * Props for native-styled Sortium summary chips rendered inside Steam's Dynamic Collection subheader.
 */
export interface SortiumCollapsedFilterChipsProps {
	includeChips: Array<{ id: string; label: string }>;
	excludeChips: Array<{ id: string; label: string }>;
	metricChips: Array<{ index: number; label: string }>;
	isEditorOpen: boolean;
	classes: FilterTagClassMap;
	onRemoveInclude: (collectionId: string) => void;
	onRemoveExclude: (collectionId: string) => void;
	onRemoveMetric: (index: number) => void;
}

const SIDE_COLUMN_STYLE: React.CSSProperties = {
	order: 4,
	marginLeft: '24px',
	width: '220px',
	flexShrink: 0,
	display: 'flex',
	flexDirection: 'column',
	gap: '14px',
};

const DROPDOWN_WRAP_STYLE: React.CSSProperties = { minWidth: 0, width: '100%', marginTop: '4px' };
const CHIP_ROW_STYLE: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '6px' };
const ELLIPSIS_STYLE: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const CLOSE_BTN_STYLE: React.CSSProperties = {
	display: 'inline-flex',
	alignItems: 'center',
	justifyContent: 'center',
	cursor: 'pointer',
	opacity: 0.75,
	width: '12px',
	height: '12px',
};

function renderCloseGlyph(): React.ReactNode {
	const CloseIcon = IconsModule?.Close;
	return CloseIcon ? <CloseIcon style={{ width: '10px', height: '10px' }} /> : '×';
}

function FilterChip({
	label,
	isExclude,
	onRemove,
}: {
	label: string;
	isExclude?: boolean;
	onRemove: () => void;
}) {
	return (
		<span
			style={{
				display: 'inline-flex',
				alignItems: 'center',
				gap: '5px',
				padding: '2px 7px',
				borderRadius: '3px',
				fontSize: '12px',
				lineHeight: '16px',
				color: '#ffffff',
				backgroundColor: isExclude ? '#8f3636' : '#1e90ff',
				maxWidth: '100%',
			}}
		>
			<span style={ELLIPSIS_STYLE}>{label}</span>
			<span role="button" title={`Remove ${label}`} style={CLOSE_BTN_STYLE} onClick={onRemove}>
				{renderCloseGlyph()}
			</span>
		</span>
	);
}

function CollectionFilterBucket({
	bucket,
	selectedIds,
	oppositeIds,
	collections,
	cycleBlockedIds,
	classes,
	onAdd,
	onRemove,
}: {
	bucket: 'include' | 'exclude';
	selectedIds: string[];
	oppositeIds: string[];
	collections: CollectionOption[];
	cycleBlockedIds: ReadonlySet<string>;
	classes: FilterEditorClassMap;
	onAdd: (collectionId: string) => void;
	onRemove: (collectionId: string) => void;
}) {
	const selectedSet = new Set(selectedIds);
	const oppositeSet = new Set(oppositeIds);
	const nameById = new Map(collections.map((c) => [c.id, c.name]));
	const oppositeLabel = bucket === 'include' ? 'in Exclude' : 'in Include';

	const rgOptions = collections
		.filter((c) => !selectedSet.has(c.id) && !cycleBlockedIds.has(c.id))
		.map((c) => ({
			data: c.id,
			label: oppositeSet.has(c.id) ? `${c.name} (${oppositeLabel})` : c.name,
		}));

	let defaultLabel = 'Select collection...';
	if (rgOptions.length === 0) {
		defaultLabel = collections.length === 0 ? 'No collections available' : 'All selected';
	}

	return (
		<div className={classes.filterBucket}>
			<div className={classes.filterBucketLabel}>{bucket === 'exclude' ? 'Exclude collections' : 'Include collections'}</div>
			<div className={classes.dropDownContainer} style={DROPDOWN_WRAP_STYLE}>
				<Dropdown
					key={`${bucket}-${selectedIds.join('|')}`}
					rgOptions={rgOptions}
					selectedOption={null}
					disabled={rgOptions.length === 0}
					strDefaultLabel={defaultLabel}
					contextMenuPositionOptions={{ bMatchWidth: true }}
					onChange={(opt) => {
						if (typeof opt?.data === 'string' && opt.data.length > 0) onAdd(opt.data);
					}}
				/>
			</div>
			{selectedIds.length > 0 && (
				<div style={CHIP_ROW_STYLE}>
					{selectedIds.map((id) => (
						<FilterChip key={id} label={nameById.get(id) || id} isExclude={bucket === 'exclude'} onRemove={() => onRemove(id)} />
					))}
				</div>
			)}
		</div>
	);
}

function MetricFilterBucket({
	metrics,
	metricOptions,
	classes,
	onAdd,
	onRemove,
}: {
	metrics: MetricFilterRule[];
	metricOptions: FilterableMetricOption[];
	classes: FilterEditorClassMap;
	onAdd: (predicate: MetricFilterRule) => void;
	onRemove: (index: number) => void;
}) {
	const [selectedMetricId, setSelectedMetricId] = useState<string>(metricOptions[0]?.id || '');
	const [selectedOp, setSelectedOp] = useState<MetricFilterOp>('lt');
	const [rawValue, setRawValue] = useState<string>('');

	useEffect(() => {
		if (metricOptions.length > 0 && !metricOptions.some((m) => m.id === selectedMetricId)) {
			setSelectedMetricId(metricOptions[0]!.id);
		}
	}, [metricOptions, selectedMetricId]);

	const activeMetric = metricOptions.find((m) => m.id === selectedMetricId) || metricOptions[0];
	const needsValue = metricOpRequiresValue(selectedOp);
	const parsedValue = Number(rawValue);
	const canAdd = Boolean(activeMetric) && (!needsValue || (rawValue.trim().length > 0 && Number.isFinite(parsedValue)));

	const handleAdd = () => {
		if (!canAdd || !activeMetric) return;
		onAdd(needsValue ? { metric: activeMetric.id, op: selectedOp, value: parsedValue } : { metric: activeMetric.id, op: selectedOp });
		if (needsValue) setRawValue('');
	};

	return (
		<div className={classes.filterBucket}>
			<div className={classes.filterBucketLabel}>Sortium metrics</div>
			<div className={classes.dropDownContainer} style={DROPDOWN_WRAP_STYLE}>
				<Dropdown
					rgOptions={metricOptions.map((opt) => ({ data: opt.id, label: opt.label }))}
					selectedOption={activeMetric?.id ?? null}
					disabled={metricOptions.length === 0}
					strDefaultLabel="No Sortium metrics enabled"
					contextMenuPositionOptions={{ bMatchWidth: true }}
					onChange={(opt) => {
						if (typeof opt?.data === 'string') setSelectedMetricId(opt.data);
					}}
				/>
			</div>
			<div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px', minWidth: 0 }}>
				<div
					className={classes.dropDownContainer}
					style={{ flex: needsValue ? '0 0 64px' : '1 1 0', minWidth: 0, marginBlock: 0 }}
				>
					<Dropdown
						rgOptions={METRIC_FILTER_OP_OPTIONS.map((opt) => ({ data: opt.op, label: opt.label }))}
						selectedOption={selectedOp}
						disabled={!activeMetric}
						contextMenuPositionOptions={{ bMatchWidth: true }}
						onChange={(opt) => {
							if (typeof opt?.data === 'string') setSelectedOp(opt.data as MetricFilterOp);
						}}
					/>
				</div>
				{needsValue && (
					<>
						<div style={{ flex: '1 1 0', minWidth: 0 }}>
							<TextField
								mustBeNumeric
								value={rawValue}
								style={{ width: '100%', minWidth: 0, boxSizing: 'border-box', height: '26px', marginTop: 0 }}
								onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRawValue(e.target.value)}
								onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
									if (e.key === 'Enter') {
										e.preventDefault();
										handleAdd();
									}
								}}
							/>
						</div>
						<span style={{ fontSize: '11px', color: '#8f98a0', flexShrink: 0, whiteSpace: 'nowrap' }}>
							{activeMetric?.unitLabel || 'hrs'}
						</span>
					</>
				)}
				<DialogButton
					onClick={handleAdd}
					disabled={!canAdd}
					style={{
						width: 'auto',
						minWidth: 0,
						flexShrink: 0,
						height: '26px',
						lineHeight: '26px',
						paddingInline: '10px',
						fontSize: '12px',
						backgroundColor: '#52535b',
						color: '#dfe3e6',
						opacity: canAdd ? 1 : 0.45,
					}}
				>
					Add
				</DialogButton>
			</div>
			{metrics.length > 0 && (
				<div style={CHIP_ROW_STYLE}>
					{metrics.map((rule, index) => (
						<FilterChip
							key={`${rule.metric}-${rule.op}-${rule.value ?? 'none'}-${index}`}
							label={formatMetricFilterChip(rule)}
							onRemove={() => onRemove(index)}
						/>
					))}
				</div>
			)}
		</div>
	);
}

/**
 * Renders Sortium's Exclude/Include collections and Metric Filters as a right-hand column inside Steam's Filter Editor.
 */
export const SortiumFilterSideColumn: React.FC<SortiumFilterSideColumnProps> = ({
	includeIds,
	excludeIds,
	metrics,
	collections,
	cycleBlockedIds,
	metricOptions,
	classes,
	onAddCollection,
	onRemoveCollection,
	onAddMetric,
	onRemoveMetric,
}) => (
	<div style={SIDE_COLUMN_STYLE}>
		<CollectionFilterBucket
			bucket="exclude"
			selectedIds={excludeIds}
			oppositeIds={includeIds}
			collections={collections}
			cycleBlockedIds={cycleBlockedIds}
			classes={classes}
			onAdd={(id) => onAddCollection('exclude', id)}
			onRemove={(id) => onRemoveCollection('exclude', id)}
		/>
		<CollectionFilterBucket
			bucket="include"
			selectedIds={includeIds}
			oppositeIds={excludeIds}
			collections={collections}
			cycleBlockedIds={cycleBlockedIds}
			classes={classes}
			onAdd={(id) => onAddCollection('include', id)}
			onRemove={(id) => onRemoveCollection('include', id)}
		/>
		<MetricFilterBucket
			metrics={metrics}
			metricOptions={metricOptions}
			classes={classes}
			onAdd={onAddMetric}
			onRemove={onRemoveMetric}
		/>
	</div>
);

/**
 * Renders native Steam FilterTag pills inside a Dynamic Collection's subheader for Sortium rules.
 * Displays remove buttons while the collection editor is open and read-only summary tags when collapsed.
 */
export const SortiumCollapsedFilterChips: React.FC<SortiumCollapsedFilterChipsProps> = ({
	includeChips,
	excludeChips,
	metricChips,
	isEditorOpen,
	classes,
	onRemoveInclude,
	onRemoveExclude,
	onRemoveMetric,
}) => {
	const baseClass = classes.filterTag || '';
	const excludeClass = [classes.filterTag, classes.filterTagError].filter(Boolean).join(' ');
	const spacerClass = classes.filterTagSpacer || '';

	const renderTag = (key: string, label: string, className: string, onRemove: () => void) => (
		<div key={key} className={className}>
			<div className={spacerClass} />
			<span>{label}</span>
			{isEditorOpen && (
				<div role="button" title={`Remove ${label}`} onClick={onRemove}>
					{renderCloseGlyph()}
				</div>
			)}
			<div className={spacerClass} />
		</div>
	);

	return (
		<>
			{includeChips.map((chip) =>
				renderTag(`sortium-inc-${chip.id}`, `Include: ${chip.label}`, baseClass, () => onRemoveInclude(chip.id)),
			)}
			{excludeChips.map((chip) =>
				renderTag(`sortium-exc-${chip.id}`, `Exclude: ${chip.label}`, excludeClass, () => onRemoveExclude(chip.id)),
			)}
			{metricChips.map((chip) =>
				renderTag(`sortium-met-${chip.index}`, chip.label, baseClass, () => onRemoveMetric(chip.index)),
			)}
		</>
	);
};
