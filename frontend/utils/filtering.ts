import {
	getAvailableStreams,
	getSettings,
	type CollectionFilterRule,
	type Metric,
	type MetricFilterOp,
	type MetricFilterRule,
} from '../services/settings';
import { getMetricType } from './sorting';

/**
 * Dropdown metadata describing an enabled Sortium metric available for dynamic collection filtering.
 */
export interface FilterableMetricOption {
	id: string;
	label: string;
	unitLabel: string;
}

interface MetricUnitSpec {
	unitLabel: string;
	chipSuffix: string;
	toDisplay: (raw: number) => number;
}

const METRIC_UNIT_SPECS: Record<string, MetricUnitSpec> = {
	time: { unitLabel: 'hrs', chipSuffix: 'h', toDisplay: (v) => v / 60 },
	time_remaining: { unitLabel: 'hrs', chipSuffix: 'h', toDisplay: (v) => v / 60 },
	progress: { unitLabel: '%', chipSuffix: '%', toDisplay: (v) => v },
	rating: { unitLabel: '%', chipSuffix: '%', toDisplay: (v) => v },
	score: { unitLabel: 'pts', chipSuffix: ' pts', toDisplay: (v) => v },
	count: { unitLabel: 'ach', chipSuffix: ' ach', toDisplay: (v) => v },
	rate: { unitLabel: 'pts/hr', chipSuffix: ' pts/hr', toDisplay: (v) => v },
	rate_count: { unitLabel: 'ach/hr', chipSuffix: ' ach/hr', toDisplay: (v) => v },
};

/**
 * Ordered operator definitions for the metric filter builder dropdown.
 */
export const METRIC_FILTER_OP_OPTIONS: ReadonlyArray<{ op: MetricFilterOp; label: string }> = [
	{ op: 'lt', label: '<' },
	{ op: 'lte', label: '<=' },
	{ op: 'gt', label: '>' },
	{ op: 'gte', label: '>=' },
	{ op: 'has_data', label: 'Has data' },
	{ op: 'no_data', label: 'No data' },
];

const OP_LABELS = new Map<string, string>(METRIC_FILTER_OP_OPTIONS.map((o) => [o.op, o.label]));

/**
 * Returns a fresh empty dynamic collection filter rule.
 */
export function createEmptyFilterRule(): CollectionFilterRule {
	return { include: [], exclude: [], metrics: [] };
}

/**
 * Checks whether a metric filter operator requires a numeric threshold value.
 */
export function metricOpRequiresValue(op: MetricFilterOp): boolean {
	return op !== 'has_data' && op !== 'no_data';
}

/**
 * Checks whether two metric filter rules represent the exact same predicate.
 */
export function isSameMetricFilterRule(a: MetricFilterRule, b: MetricFilterRule): boolean {
	if (a.metric !== b.metric || a.op !== b.op) return false;
	return !metricOpRequiresValue(a.op) || a.value === b.value;
}

function normalizeMetricRule(raw: unknown): MetricFilterRule | null {
	if (!raw || typeof raw !== 'object') return null;
	const { metric, op, value } = raw as Record<string, unknown>;
	if (typeof metric !== 'string' || !metric || typeof op !== 'string' || !OP_LABELS.has(op)) return null;

	const typedOp = op as MetricFilterOp;
	if (!metricOpRequiresValue(typedOp)) return { metric, op: typedOp };

	const num = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(num) ? { metric, op: typedOp, value: num } : null;
}

function dedupeIds(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
			seen.add(item);
			out.push(item);
		}
	}
	return out;
}

/**
 * Normalizes a persisted or incoming collection filter rule into deduplicated arrays.
 */
export function normalizeCollectionFilterRule(raw: unknown): CollectionFilterRule {
	if (!raw || typeof raw !== 'object') return createEmptyFilterRule();
	const candidate = raw as Record<string, unknown>;

	const include = dedupeIds(candidate.include);
	const includeSet = new Set(include);
	const exclude = dedupeIds(candidate.exclude).filter((id) => !includeSet.has(id));

	const metrics: MetricFilterRule[] = [];
	if (Array.isArray(candidate.metrics)) {
		for (const item of candidate.metrics) {
			const normalized = normalizeMetricRule(item);
			if (normalized && !metrics.some((existing) => isSameMetricFilterRule(existing, normalized))) {
				metrics.push(normalized);
			}
		}
	}

	return { include, exclude, metrics };
}

/**
 * Returns true when a collection filter rule has no include, exclude, or metric predicates.
 */
export function isCollectionFilterRuleEmpty(rule: CollectionFilterRule | null | undefined): boolean {
	return !rule || (rule.include.length === 0 && rule.exclude.length === 0 && rule.metrics.length === 0);
}

/**
 * Checks whether referencing candidateRefId from targetId would introduce a direct or transitive cycle.
 */
export function wouldCreateCollectionCycle(
	targetId: string,
	candidateRefId: string,
	rules: Record<string, CollectionFilterRule>,
): boolean {
	if (!targetId || !candidateRefId) return false;
	if (targetId === candidateRefId) return true;

	const visited = new Set<string>();
	const stack = [candidateRefId];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current === targetId) return true;
		if (visited.has(current)) continue;
		visited.add(current);

		const rule = rules[current];
		if (!rule) continue;
		for (const refId of [...rule.include, ...rule.exclude]) {
			if (!visited.has(refId)) stack.push(refId);
		}
	}
	return false;
}

/**
 * Orders rule-bearing collection IDs so referenced collections refresh before collections depending on them.
 */
export function getTopologicalRuleOrder(rules: Record<string, CollectionFilterRule>): string[] {
	const ids = Object.keys(rules);
	const idSet = new Set(ids);
	const visited = new Set<string>();
	const visiting = new Set<string>();
	const ordered: string[] = [];

	const visit = (id: string) => {
		if (visited.has(id) || visiting.has(id)) return;
		visiting.add(id);
		const rule = rules[id];
		if (rule) {
			for (const refId of [...rule.include, ...rule.exclude]) {
				if (idSet.has(refId)) visit(refId);
			}
		}
		visiting.delete(id);
		visited.add(id);
		ordered.push(id);
	};

	for (const id of ids) visit(id);
	return ordered;
}

/**
 * Lists all enabled non-native Sortium metrics formatted for the Filter Editor metric dropdown.
 */
export function getFilterableMetrics(): FilterableMetricOption[] {
	const settings = getSettings();
	const options: FilterableMetricOption[] = [];

	for (const stream of getAvailableStreams()) {
		const isEnabled = settings.enabledStreams[stream.id] ?? stream.defaultEnabled !== false;
		if (stream.native || !isEnabled) continue;
		const tag = stream.tag || stream.name;
		for (const metric of stream.metrics) {
			if (settings.enabledMetrics[metric.id] === false) continue;
			const spec = METRIC_UNIT_SPECS[metric.type] ?? METRIC_UNIT_SPECS.time!;
			options.push({
				id: metric.id,
				label: `[${tag}] ${metric.name}`,
				unitLabel: spec.unitLabel,
			});
		}
	}
	return options;
}

function getMetricDisplayName(metricId: string): string {
	for (const stream of getAvailableStreams()) {
		const metric = stream.metrics.find((m) => m.id === metricId);
		if (metric) return `${stream.tag || stream.name} ${metric.name}`;
	}
	return metricId;
}

/**
 * Evaluates a single metric filter predicate against a raw cached metric value.
 * Converts raw values to display units (e.g., minutes to hours) before numeric comparison.
 */
export function evaluateMetricFilterRule(
	rule: MetricFilterRule,
	rawValue: number | null | undefined,
	metricType?: Metric['type'],
	isResolved = true,
): boolean {
	const hasValue = typeof rawValue === 'number' && Number.isFinite(rawValue);
	if (rule.op === 'has_data') return hasValue;
	if (rule.op === 'no_data') return isResolved && !hasValue;
	if (!hasValue || typeof rule.value !== 'number' || !Number.isFinite(rule.value)) return false;

	const spec = METRIC_UNIT_SPECS[metricType ?? getMetricType(rule.metric)] ?? METRIC_UNIT_SPECS.time!;
	const displayVal = spec.toDisplay(rawValue);

	switch (rule.op) {
		case 'lt':
			return displayVal < rule.value;
		case 'lte':
			return displayVal <= rule.value;
		case 'gt':
			return displayVal > rule.value;
		case 'gte':
			return displayVal >= rule.value;
		default:
			return false;
	}
}

/**
 * Evaluates whether an AppID satisfies a dynamic collection rule's include, exclude, and metric predicates.
 */
export function evaluateCollectionFilterMatch(
	appId: number,
	rule: CollectionFilterRule,
	includeAppIds: ReadonlySet<number>,
	excludeAppIds: ReadonlySet<number>,
	resolveMetric: (metricId: string, appId: number) => number | null,
	isMetricResolved?: (metricId: string, appId: number) => boolean,
): boolean {
	if (rule.include.length > 0 && !includeAppIds.has(appId)) return false;
	if (rule.exclude.length > 0 && excludeAppIds.has(appId)) return false;
	return rule.metrics.every((m) =>
		evaluateMetricFilterRule(
			m,
			resolveMetric(m.metric, appId),
			undefined,
			isMetricResolved ? isMetricResolved(m.metric, appId) : true,
		),
	);
}

/**
 * Formats a metric filter rule into a compact chip label (e.g. "HLTB Main Story < 10h").
 */
export function formatMetricFilterChip(rule: MetricFilterRule, metricLabel?: string): string {
	const label = metricLabel || getMetricDisplayName(rule.metric);
	const opLabel = OP_LABELS.get(rule.op) || rule.op;
	if (!metricOpRequiresValue(rule.op)) return `${label}: ${opLabel}`;

	const spec = METRIC_UNIT_SPECS[getMetricType(rule.metric)] ?? METRIC_UNIT_SPECS.time!;
	const formattedValue = Number.isInteger(rule.value) ? String(rule.value) : String(Number(rule.value?.toFixed(2)));
	return `${label} ${opLabel} ${formattedValue}${spec.chipSuffix}`;
}
