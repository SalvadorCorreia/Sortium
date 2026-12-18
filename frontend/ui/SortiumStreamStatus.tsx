import { useEffect, useState } from 'react';
import { Focusable } from '@steambrew/client';
import { formatDurationSeconds } from '../utils/sorting';

interface SortiumStreamStatusProps {
	resolvedCount: number;
	totalCount: number;
	isRateLimited: boolean;
	retryAfterSeconds: number;
	isPaced?: boolean;
	steadySeconds?: number;
	className?: string;
}

/**
 * Displays live synchronization progress, steady-pacing state, and external rate-limit indicators for active metrics.
 * Consumes resolved cache counts, pacing/rate-limit props, and an optional native button class.
 */
export function SortiumStreamStatus({
	resolvedCount,
	totalCount,
	isRateLimited,
	retryAfterSeconds,
	isPaced = false,
	steadySeconds = 0,
	className,
}: SortiumStreamStatusProps) {
	const [remainingSeconds, setRemainingSeconds] = useState<number>(retryAfterSeconds);

	useEffect(() => {
		setRemainingSeconds(retryAfterSeconds);
		if (!isRateLimited || retryAfterSeconds <= 0) return;

		const timer = setInterval(() => {
			setRemainingSeconds((prev) => Math.max(0, prev - 1));
		}, 1000);

		return () => clearInterval(timer);
	}, [isRateLimited, retryAfterSeconds]);

	if (isRateLimited) {
		const retryText = remainingSeconds > 0 ? ` — resuming in ${formatDurationSeconds(remainingSeconds)}` : '';
		return (
			<Focusable
				title={`API quota paused${retryText}`}
				className={className}
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					cursor: 'default',
					background: 'transparent',
					border: 'none',
					padding: '0 0.5em',
					marginLeft: '4px',
					fontSize: '1em',
					color: '#ffc82c',
				}}
				children={
					<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="none" width="1.2em" height="1.2em">
						<path
							fill="currentColor"
							fillRule="evenodd"
							clipRule="evenodd"
							d="M5.37033 3.07108C6.74074 2.15541 8.35191 1.66666 10.0001 1.66666C11.0944 1.66666 12.1781 1.88221 13.1891 2.301C14.2002 2.71979 15.1188 3.33362 15.8926 4.10744C16.6665 4.88126 17.2803 5.79992 17.6991 6.81097C18.1179 7.82202 18.3334 8.90565 18.3334 10C18.3334 11.6482 17.8447 13.2593 16.929 14.6297C16.0133 16.0002 14.7118 17.0683 13.1891 17.699C11.6664 18.3297 9.99084 18.4948 8.37433 18.1732C6.75782 17.8517 5.27297 17.058 4.10753 15.8926C2.94209 14.7271 2.14842 13.2423 1.82687 11.6258C1.50533 10.0092 1.67036 8.33369 2.30109 6.81097C2.93182 5.28825 3.99992 3.98676 5.37033 3.07108ZM12.2223 5L11.389 10H8.61119L7.77786 5H12.2223ZM11.9445 13.0556C11.9445 14.1294 11.074 15 10.0001 15C8.92619 15 8.05564 14.1294 8.05564 13.0556C8.05564 11.9817 8.92619 11.1111 10.0001 11.1111C11.074 11.1111 11.9445 11.9817 11.9445 13.0556Z"
						/>
					</svg>
				}
			/>
		);
	}

	if (resolvedCount < totalCount) {
		const paceNote = steadySeconds > 0 ? ` (~1 game every ${steadySeconds}s)` : '';
		const tooltip = isPaced
			? `Syncing steadily${paceNote} to respect API limits (${resolvedCount}/${totalCount})`
			: `Fetching data... (${resolvedCount}/${totalCount})`;
		const spinnerDuration = isPaced ? '3s' : '1s';
		const indicatorColor = isPaced ? '#8cb4d8' : '#b8b6b4';

		return (
			<Focusable
				title={tooltip}
				className={className}
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					cursor: 'default',
					background: 'transparent',
					border: 'none',
					padding: '0 0.5em',
					marginLeft: '4px',
					fontSize: '1em',
					color: indicatorColor,
					gap: '6px',
				}}
				children={
					<>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
							width="1.2em"
							height="1.2em"
						>
							<g>
								<path d="M21 12a9 9 0 1 1-6.219-8.56" />
								<animateTransform
									attributeName="transform"
									type="rotate"
									from="0 12 12"
									to="360 12 12"
									dur={spinnerDuration}
									repeatCount="indefinite"
								/>
							</g>
						</svg>
						<span style={{ lineHeight: 1 }}>
							({resolvedCount}/{totalCount})
						</span>
					</>
				}
			/>
		);
	}

	return null;
}
