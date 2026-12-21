/// <reference types="react" />

import * as React from 'react';

declare global {
	namespace JSX {
		interface IntrinsicAttributes extends React.JSX.IntrinsicAttributes {}
		interface IntrinsicElements extends React.JSX.IntrinsicElements {
			[elemName: string]: any;
		}
	}
	var MainWindowBrowserManager: any;
	var appStore: any;
	var appAchievementProgressCache: any;
	var uiStore: any;
	var collectionStore: any;
}
