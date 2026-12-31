# Sortium Native Architecture (Empirically Verified)

This document outlines the reverse-engineered native Steam client architecture for **Sortium**, verified directly against the running Steam client runtime via the Chrome DevTools Protocol (`http://localhost:8080/json`).

> [!IMPORTANT]
> **ESM Bundle & Dynamic Module Resolution**: Steam ships its Library UI as ES module chunks (e.g., `library.js` and a single large Library UI chunk such as `chunk~5ad53110ba.js` with 10,000+ exports and hundreds of `React.memo` components). Minified symbol names (`kL`, `can`, `man`, `fan`, `W3`, `N1i`, `l7`, `Lma`, `h3`, `bL`, `b7`, `Xj`) are build-specific artifacts shown here for reference. Production code **must** resolve targets once at module scope via `@steambrew/client` (`findModule`, `findModuleExport`) using unique predicates or Millennium's AST-matched `__millennium_internal_*` exports — never by assuming a chunk contains only one component of a given shape.

---

## 1. High-Level Native Architecture

```mermaid
flowchart TD
    subgraph UI_Layer["1. UI & Controls (SortingDropDown)"]
        NativeDropdown["Steam Native Sorting Dropdown<br/><code>kL.prototype.render</code>"]
        InPlacePatch["replacePatch on kL.prototype.render<br/>Mutates <code>rgOptions</code> & VDOM children in place"]
        NativeDropdown --> InPlacePatch
    end

    subgraph State_Layer["2. Sort State & Persistence"]
        SortState["Sort State Hook (eSortBy)<br/><code>oan() / AppGridDisplaySettings</code>"]
        InPlacePatch -- "OnChange(option.data)" --> SortState
    end

    subgraph Pipeline_Layer["3. Sorting & Sectioning Pipeline"]
        CollectionPage["Collection View Controller<br/><code>can -> man / fan</code>"]
        ChildSections["Grid Section Array<br/><code>zeFiber.pendingProps.childSections</code>"]
        SectionGrouper["Sortium Section Synchronizer<br/><code>syncCollectionGridSections()</code>"]

        SortState -- "eSortBy" --> CollectionPage
        CollectionPage --> ChildSections
        InPlacePatch --> SectionGrouper
        SectionGrouper -- "Sorts, groups & stamps eSortBy" --> ChildSections
    end

    subgraph Data_Layer["Sortium Data Engine & Reactivity"]
        LuaBackend["Lua Backend (Streams & Disk Cache)"]
        QueueService["Frontend Queue Service<br/><code>queueService</code>"]

        LuaBackend <--> QueueService
        QueueService -- "Throttled batch notifications" --> CollectionPage
        QueueService -. "Metric values & entry states" .-> SectionGrouper
    end

    subgraph Render_Layer["4. Native Virtual Grid & Capsule Badging"]
        NativeGrid["Steam Virtualized Grid<br/><code>fan -> ian -> EL</code>"]
        NativeCapsule["Native AppCapsule<br/><code>l7 (forwards sortByType)</code>"]
        SortMetric["Native Sort Metric Subscript<br/><code>afterPatch(Lma, 'type')</code>"]
        NativeSubscript["Native Subscript Pill<br/><code>LibraryItemBoxSubscript</code>"]

        ChildSections -- "childSections + eSortBy" --> NativeGrid
        NativeGrid -- "Unwraps dan.m_overview" --> NativeCapsule
        NativeCapsule -- "sortByType" --> SortMetric
        SortMetric --> NativeSubscript
    end
```

---

## 2. Sequence of a Sort Operation

```mermaid
sequenceDiagram
    autonumber
    actor User as User
    participant DD as kL.prototype.render (Dropdown)
    participant State as oan() (eSortBy State)
    participant View as can / san() (Grid Builder)
    participant Queue as queueService
    participant Grid as fan / ian / EL (Virtual Grid)
    participant Metric as Lma.type (LibraryItemSortMetric)

    User->>DD: Opens "Sort By" & selects Sortium metric
    DD->>State: Saves metric & sets eSortBy=1 (Alphabetical)
    State->>View: Re-renders can -> san() produces base childSections
    View->>DD: Renders man -> kL (Child 0) before fan (Child 2)
    DD->>Queue: Enqueues visible collection AppIDs & reads cached metrics
    DD->>Grid: Sorts items via sortApps, splits childSections into native shelves, & stamps eSortBy=activeMetric
    Grid->>Metric: Renders visible capsules (l7 -> Lma) with sortByType=activeMetric
    Metric->>Metric: afterPatch on Lma.type returns LibraryItemBoxSubscript pill with id & onClick
    Metric-->>User: Displays native section shelves & capsules with Sortium metric pills
```

---

## 3. ESM Bundle & MobX Runtime Constraints

Before patching any Steam module, five runtime invariants must be respected:

1. **ESM Module Namespace Exports are Non-Configurable**:
   Steam's ES module namespaces expose live export bindings as non-configurable, read-only getters. Plain exported functions **cannot** be overwritten on the module namespace (`afterPatch(mod, 'fn')` throws `TypeError`).
   - **Mutable Seams**: Only **Class `.prototype` methods** (`kL.prototype.render`, `kL.prototype.shouldComponentUpdate`) and **`React.memo` / `forwardRef` `.type` properties** (`Lma.type`, where `{ writable: true, configurable: true }`) can be patched directly via `@steambrew/client` (`afterPatch`, `beforePatch`, `replacePatch`).
2. **Flattened ESM Chunks & Millennium Registry Exports**:
   Unlike Steam's older Webpack build (where each source file was an isolated module), Steam's ESM build flattens the Library UI into a single multi-megabyte chunk. Millennium exposes three kinds of exports on chunk namespaces:
   - `__millennium_x_<ident>`: top-level bindings (hidden on `findModule` pass 1, searched on pass 2).
   - `__millennium_classmap_<n>`: CSS class hash maps (also indexed in `classMapList`).
   - `__millennium_internal_<Name>`: AST-matched internal components such as `__millennium_internal_LibraryItemSortMetric` (`Lma`) and `__millennium_internal_LibraryContextMenu`.
   - **Implication**: Never locate a component by finding a module containing a neighbor symbol and grabbing the first `React.memo` object in that module — a flattened chunk contains hundreds of unrelated memos (including `react-redux` `Connect` wrappers). Always match via a unique predicate or a dedicated `__millennium_internal_*` export.
3. **MobX `@observer` Lazily Locks Instance `render` Methods on First Render**:
   When a class component is decorated with MobX `@observer`, `prototype.render` is a lazy initializer that calls `Object.defineProperty(this, 'render', { configurable: false, writable: false, value: reactiveRender })` on first render.
   - **Implication**: Inside `replacePatch(kL.prototype, 'render', ...)`, intercepting that initial `Object.defineProperty` call to store the reactive render function on `this._sortiumMobxRender` prevents `this.render` from being locked as an own property on the instance, keeping the prototype patch active across all subsequent renders.
4. **Production React VDOM Mutability**:
   Steam ships production React (`react-jsx-runtime.production.min.js`), where `Object.isFrozen(vdom.props)` and `Object.isFrozen(vdom.props.children)` are `false`. Mutating `dropdownEl.props` and `vdom.props.children` in place inside `replacePatch` / `afterPatch` avoids `React.cloneElement` allocations entirely.
5. **Steam `@bind` Getter-Only Prototype Descriptors & Pre-Boot Locked Instances**:
   Steam's `@bind` decorator defines `{ get, set: undefined, configurable: true }` accessors on prototypes (e.g., `MergeFromStorageFormat`, `SaveCollection`, `DeleteCollection`, `ResetSearch`, `Matches`, `MatchesScored`, `ToStorageFormat`) that lazily lock a non-configurable own property onto each instance on first access.
   - **Implication**: Inspect `Object.getOwnPropertyDescriptor` on both prototype and live instance before patching or wrapping. Never call `afterPatch` directly on a getter-only descriptor or assign `wrapper[prop] = ...` on an object inheriting a `@bind` getter — wrap the prototype getter (intercepting `@bind`'s `Object.defineProperty` so `unpatch()` stays reversible) or define overrides via `Object.defineProperties`.

---

## 4. The 5 Verified Integration Pillars

### Pillar 1: Dropdown Injection & Option Filtering
- **Reference Target**: `SortingDropDown` class (`kL` in the Library UI chunk).
- **Dynamic Lookup**: Cached once at module scope via `findModuleExport((e) => typeof e === 'function' && e.prototype?.OnChange && e.toString().includes('onSortChangeCallback'))`.
- **Internal Structure**:
  ```javascript
  class kL extends q.Component {
      OnChange(e) {
          this.props.onSortChangeCallback(e.data);
          this.m_elDivRef.current && this.m_elDivRef.current.focus();
      }
      render() {
          const { rgOptions: i, initialValue: t, ... } = this.props;
          const s = i || tan(); // 10 native sort options [1, 10, 2, 4, 5, 6, 7, 8, 9, 11]
          return (0, Y.jsxs)("div", {
              className: U(Lin, e),
              children: [
                  !u && (0, Y.jsx)("div", { className: "k1lnPXZhBOg-", children: o }),
                  (0, Y.jsx)(_s, { rgOptions: s, onChange: this.OnChange, selectedOption: t, ... })
              ]
          });
      }
  }
  ```
- **Interception Mechanism**:
  Patch `kL.prototype.render` with `replacePatch` and mutate `dropdownEl.props` (`rgOptions`, `selectedOption`, `onChange`) and `vdom.props.children` in place to filter native options, append Sortium options, and render `<SortiumDirectionToggle />` and `<SortiumStreamStatus />` without `React.cloneElement`.

### Pillar 2: Direct `childSections` & Showcase `childElements` Sorting
- **Reference Targets**:
  - Collection View: `can` (controller), `man` (header -> `kL`), `san` (section builder), `fan` (virtual grid container), `ian` (section renderer), `EL` (CSS grid).
  - Library Home Showcase: `W3` (showcase controller), `N1i` (header -> `kL`), `EL` (`childElements` grid).
- **Internal Structure**:
  - In `can` (Collection View), Steam computes `c = san({ appOverviews, eSortBy, ... })` and renders Child 0 (`<man>` -> `<kL />` `SortingDropDown`) before its sibling (`<fan childSections={c} eSortBy={o} />`).
  - In `W3` (Library Home Showcase), Steam renders Child 0 (`<N1i showcase={...} />` -> `<kL />` `SortingDropDown`) before its sibling Child 1 (`<Fragment>` containing `<EL childElements={e} />`).
  - In `Settings -> Storage`, `SortingDropDown` (`presentation: "gamepadui"`) has neither a `childSections` nor a `showcase` sibling, so `findSortingTarget` returns `null` and leaves the Storage dropdown untouched.
- **Interception & Reactivity Mechanism**:
  - Because React traverses fibers depth-first, Child 0 (`man` / `N1i` -> `kL`) always renders **before** its grid sibling in every render pass of `can` or `W3`.
  - Patching `kL.prototype.shouldComponentUpdate` with `replacePatch(..., () => true)` ensures `kL` always renders whenever its parent renders.
  - During `kL`'s render pass, `findSortingTarget` walks up `this._reactInternals` (checking both `current` and `workInProgress` `.alternate` fibers):
    1. **Collection Grid (`syncCollectionGridSections`)**: Stamps `eSortBy = activeMetric || nativeSortBy` onto `zeFiber.pendingProps` (and `zeFiber.alternate?.pendingProps`) and mutates `childSections` in place — either flattening, sorting via `sortApps`, and grouping into native section shelves (`Over 100 Hours`, `Over 90%`, `No Data`) when a Sortium metric is active, or reversing `childSections` and each section's `children` when a native Steam sort is reversed.
    2. **Library Home Showcase (`syncShowcaseGridElements`)**: Mutates the showcase grid's `childElements` (`e`) in place, preserving any leading collection header items, stamping `innerProps.sortByType = activeMetric || nativeSortBy` onto each `<l7>` capsule wrapper, sorting or reversing the wrappers, and updating `bHidePortrait` so collapsed single-row showcases display the top `N` sorted portraits.
  - This architecture requires zero `Array.prototype.sort` patching and zero `AppOverview.prototype` mutations.

### Pillar 3: Persistent Selection State (Collection View vs. Library Home Showcases)
- **Target**: `PluginSettings.lastUsedMetric`, `PluginSettings.sortDirection`, `PluginSettings.perCollectionSort`, `PluginSettings.collectionSortStates`, and `PluginSettings.showcaseSortStates` (`frontend/services/settings.ts` & `backend/settings.lua`).
- **Mechanism**:
  - **Collection View (Global Mode, default `perCollectionSort: false`)**: Uses `lastUsedMetric` (`""` when a native Steam sort option `1..11` is active, or a Sortium metric ID such as `"hltb_main"`) and `sortDirection`, matching Steam's shared `AppGridDisplaySettings` scope in `localStorage`.
  - **Collection View (Per-Collection Mode, `perCollectionSort: true`)**: Resolves `strCollectionId` from the active/alternate ancestor Collection controller fiber (`can`) matching the fresh grid sections — and re-resolves it at click/toggle time so navigation renders never overwrite the previous collection — storing `{ metric, sortDirection, nativeSortBy? }` in `collectionSortStates[strCollectionId]`. Navigating back to a collection with a saved `nativeSortBy` restores Steam's underlying `eSortBy` via `origOnChange`.
  - **Library Home Showcases**: Uses `showcaseSortStates[String(showcase.nShowcaseId)]` (`{ metric, sortDirection }`), matching Steam's per-showcase `ShowcaseStore` scope (`showcases.<nShowcaseId>`) so each shelf on Library Home keeps its own independent sort option and direction.
  - When a native Steam sort (`1..11`) is active in either scope, Steam's own `oan()` or `ShowcaseStore.SetSortBy` persists the native `eSortBy` directly; when a Sortium metric is active, Steam's persisted `eSortBy` is set to `1` (`Alphabetical`) so Steam's `san()` section builder never triggers assertions and Steam Cloud showcase storage stays valid across devices.

### Pillar 4: Native Virtual DOM Capsule Badging (`LibraryItemSortMetric`)
- **Reference Target**: Millennium's internal hook `__millennium_internal_LibraryItemSortMetric` (`Lma`, a `React.memo` MobX observer rendered by `l7` in both Desktop and GamepadUI) and CSS class `LibraryItemBoxSubscript`.
- **Dynamic Lookup**: Cached once at module scope via:
  - `findModule((m) => m.__millennium_internal_LibraryItemSortMetric)?.__millennium_internal_LibraryItemSortMetric`
  - `findModule((m) => m.LibraryItemBoxSubscript && m.LibraryItemBox)?.LibraryItemBoxSubscript`
- **Interception Mechanism**:
  - `Lma` is a `React.memo` object whose `.type` property is `{ writable: true, configurable: true }`, called by `l7` with `{ id, app, sortByType, context, onClick }` (in Desktop mode; without `onClick` in GamepadUI).
  - `syncCollectionGridSections` sets `zeFiber.pendingProps.eSortBy = activeMetric || nativeSortBy` (which flows through `fan -> uan -> ian -> l7 -> Lma` as `sortByType`), while `syncShowcaseGridElements` sets `innerProps.sortByType = activeMetric || nativeSortBy` directly on each showcase capsule's `<l7>` props.
  - Because `sortByType` is a custom metric string (e.g. `"hltb_main"`):
    - `l7` evaluates `s == null || s == 10 || s == 1` as `false`, cleanly suppressing overlapping friends-playing icons just like native Steam sorts (`2`, `4`, `5`, etc.).
    - `Lma`'s native `switch (sortByType)` hits `default: return null` without assertions or warnings.
  - Patching `Lma` via `afterPatch(cachedSortMetricMemo, 'type', ...)` intercepts string `sortByType` values when `props.context === 1` (`InCollection`) and returns `<div id={props.id} className={cachedSubscriptClass} onClick={props.onClick}>{metricText}</div>` in the exact native DOM slot — preserving hover selectors (`:has(~ .LibraryItemBoxSubscript:hover)`), click-to-open behavior, `aria-labelledby`, and per-showcase / per-collection isolation with zero global state.

### Pillar 5: Sidebar Search/Filter Sync & Dynamic Collection Filtering
- **Reference Targets**:
  - **Collection View (`h3`)**: Resolved via `findModuleExport((e) => typeof e === 'function' && e.prototype?.BindContainerRef && e.prototype?.FreezeCollection)`.
  - **Dynamic Collection Filter Editor (`bL`)**: Resolved via `findModuleExport((e) => typeof e === 'function' && e.prototype?.GetFilterOptions && e.prototype?.OnSaveClick)`.
  - **CSS Class Maps**: Resolved once at module scope via `findModule((m) => m.FilterBucket && m.FilterArea && m.DropDownContainer)` and `findModule((m) => m.FilterTag && m.FiltertagSpacer)`.
- **Sidebar Search & Filter Sync (`syncSidebarFilter`)**:
  - `h3.prototype.render` shares the same MobX `@observer` lazy `this.render` interception helper (`patchObserverRender`) as `SortingDropDown`.
  - During `h3`'s native render pass only (`isRenderingCollectionView === true`), the configurable getter `Object.getPrototypeOf(uiStore).collectionsAppFilter` redirects to `this.m_currentAppFilter` when `syncSidebarFilter` is enabled, `!(isRenderingDynamicCollection && this.isCollectionEditorOpen)` (since Steam's global `isCollectionEditorOpen` flag is sticky across navigation and must only pause dynamic collections), and `this.m_currentAppFilter !== nativeFilter` (comparing directly against the original getter result to avoid re-entering `collectionsAppFilter` via `BIsSearchActive()`).
  - Library Home Showcases (`W3`) read `collectionsAppFilter` outside `h3` and remain completely isolated.
- **Dynamic Collection Filter Engine (`frontend/services/filterEngine.ts`)**:
  - Waits for Steam's MobX stores using plain `.size > 0` signals (avoiding `instanceof Map` on MobX `ObservableMap` and avoiding early MobX computed evaluation before boot completes).
  - Wraps dynamic collection `m_filter` instances with a prototype-linked stand-in forwarding own keys/symbols (`ToStorageFormat()` stays pure native Steam Cloud data), overriding `bIsEmpty` (returning `false` while a Sortium rule is active so rule-only collections evaluate) and defining `Matches` / `MatchesScored` / `ToStorageFormat` via `Object.defineProperties` (avoiding Steam's getter-only `@bind` prototype accessors) using microtask-cached membership `Set`s ($O(N + M)$) and Sortium metric predicates (`frontend/utils/filtering.ts`, where `no_data` matches only resolved `queueService.hasCacheEntry` entries).
  - Patches `MergeFromStorageFormat`, `FreezeToStatic`, `SaveCollection`, `DeleteCollection`, and `ResetSearch` via `patchPrototypeMethod()` (supporting both plain methods and Steam's configurable getter-only `@bind` descriptors without locking non-configurable own properties onto instances).
  - Inside `bL.prototype.render` (excluding the GamepadUI modal where `props.appFilter === uiStore.collectionsAppFilter`), appends a right-hand `SortiumFilterSideColumn` (`Exclude collections`, `Include collections`, and `Sortium metrics`) inside `div.Filters` using Steam's native `FilterBucket`, `FilterBucketLabel`, and `DropDownContainer` classes, and appends native `.FilterTag` summary chips into `h3`'s dynamic collection subheader.
