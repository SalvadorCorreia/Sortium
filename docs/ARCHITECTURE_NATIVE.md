# Sortium Native Architecture (Empirically Verified)

This document outlines the reverse-engineered native Steam client architecture for **Sortium**, verified directly against the running Steam client runtime via the Chrome DevTools Protocol (`http://localhost:8080/json`).

> [!IMPORTANT]
> **Dynamic Module Resolution**: Numeric Webpack module IDs (`71395`, `11726`, `66363`, `50777`) and 2-letter minified export keys (`OJ`, `gQ`, `TK`, `ZU`) are build-specific artifacts shown here for reference. Production code **must** resolve modules once via `@steambrew/client` (`findModule`, `findModuleExport`) and cache the resolved references at module scope.

---

## 1. High-Level Native Architecture

```mermaid
flowchart TD
    subgraph UI_Layer["1. UI & Controls (Mod 71395)"]
        NativeDropdown["Steam Native Sorting Dropdown<br/><code>OJ.prototype.render ('class X')</code>"]
        InPlacePatch["replacePatch on OJ.prototype.render<br/>Mutates <code>rgOptions</code> & VDOM children in place"]
        NativeDropdown --> InPlacePatch
    end

    subgraph State_Layer["2. Sort State & Persistence"]
        SortState["Sort State Hook (eSortBy)<br/><code>Re() / AppGridDisplaySettings</code>"]
        InPlacePatch -- "OnChange(option.data)" --> SortState
    end

    subgraph Pipeline_Layer["3. Sorting & Sectioning Pipeline"]
        CollectionPage["Collection View Controller<br/><code>xt -> Fe -> mt()</code>"]
        ChildSections["Grid Section Array<br/><code>zeFiber.pendingProps.childSections</code>"]
        SectionGrouper["Sortium Section Synchronizer<br/><code>syncCollectionGridSections()</code>"]
        
        SortState -- "eSortBy" --> CollectionPage
        CollectionPage --> ChildSections
        InPlacePatch --> SectionGrouper
        SectionGrouper -- "Sorts & groups in place" --> ChildSections
    end

    subgraph Data_Layer["Sortium Data Engine & Reactivity"]
        LuaBackend["Lua Backend (Streams & Disk Cache)"]
        QueueService["Frontend Queue Service<br/><code>queueService</code>"]
        
        LuaBackend <--> QueueService
        QueueService -- "Throttled batch notifications" --> CollectionPage
        QueueService -. "Metric values & entry states" .-> SectionGrouper
    end

    subgraph Render_Layer["4. Native Virtual Grid & Capsule Badging (Mod 66363)"]
        NativeGrid["Steam Virtualized Grid<br/><code>ze -> ut -> xe.type</code>"]
        NativeCapsule["Native Capsule Memo Component<br/><code>afterPatch(TK, 'type')</code>"]
        NativeSubscript["Native Subscript Pill<br/><code>LibraryItemBoxSubscript</code>"]

        ChildSections -- "childSections (rt[])" --> NativeGrid
        NativeGrid -- "Unwraps zt.m_overview" --> NativeCapsule
        NativeCapsule --> NativeSubscript
    end
```

---

## 2. Sequence of a Sort Operation

```mermaid
sequenceDiagram
    autonumber
    actor User as User
    participant DD as OJ.prototype.render (Dropdown)
    participant State as Re() (eSortBy State)
    participant View as xt / Fe / mt() (Grid Builder)
    participant Queue as queueService
    participant Grid as ze / xe (Virtual Grid)
    participant Capsule as TK.type (Native AppCapsule)

    User->>DD: Opens "Sort By" & selects Sortium metric
    DD->>State: Saves lastUsedMetric & sets eSortBy=1 (Alphabetical)
    State->>View: Re-renders Fe -> mt() produces base childSections
    View->>DD: Renders Ke -> OJ (Child 0) before ze (Child 2)
    DD->>Queue: Enqueues visible collection AppIDs & reads cached metrics
    DD->>Grid: Sorts items via sortApps & splits zeFiber.pendingProps.childSections into native shelves
    Grid->>Capsule: Renders visible cells in each AppGridSection
    Capsule->>Capsule: afterPatch on TK.type splices LibraryItemBoxSubscript badge into vdom.props.children
    Capsule-->>User: Displays native section shelves & capsules with Sortium metric pills
```

---

## 3. Webpack 5 & MobX Runtime Constraints

Before patching any Steam module, three runtime invariants must be respected:

1. **Webpack 5 ES Module Export Getters are Non-Configurable**:
   Webpack defines module exports via `t.d(exports, { key: () => fn })`, which sets `{ get: [Function], set: undefined, configurable: false }`. Plain exported functions (`gQ`, `IJ`, `xZ`) **cannot** be overwritten on the module export object (`afterPatch(mod, 'gQ')` throws `TypeError`).
   - **Mutable Seams**: Only **Class `.prototype` methods** (`OJ.prototype.render`, `OJ.prototype.shouldComponentUpdate`) and **`React.memo` / `forwardRef` `.type` properties** (`TK.type`, where `{ writable: true, configurable: true }`) can be patched directly via `@steambrew/client` (`afterPatch`, `beforePatch`, `replacePatch`).
2. **MobX `@observer` Lazily Locks Instance `render` Methods on First Render**:
   When a class component is decorated with MobX `@observer` (`(0, y.PA)(X)`), `X.prototype.render` is a lazy initializer that calls `Object.defineProperty(this, 'render', { configurable: false, writable: false, value: reactiveRender })` on first render.
   - **Implication**: Inside `replacePatch(OJ.prototype, 'render', ...)`, intercepting that initial `Object.defineProperty` call to store the reactive render function on `this._sortiumMobxRender` prevents `this.render` from being locked as an own property on the instance, keeping the prototype patch active across all subsequent renders.
3. **Production React VDOM Mutability**:
   Steam ships production React (`react-jsx-runtime.production.min.js`), where `Object.isFrozen(vdom.props)` and `Object.isFrozen(vdom.props.children)` are `false`. Mutating `dropdownEl.props` and `vdom.props.children` in place inside `replacePatch` / `afterPatch` avoids `React.cloneElement` allocations entirely.

---

## 4. The 4 Verified Integration Pillars

### Pillar 1: Dropdown Injection & Option Filtering
- **Reference Target**: Module `71395`, export `OJ` (internal class `X`).
- **Dynamic Lookup**: Cached once at module scope via `findModuleExport((e) => typeof e === 'function' && e.prototype?.OnChange && e.toString().includes('onSortChangeCallback'))`.
- **Internal Structure**:
  ```javascript
  class X extends a.Component {
      OnChange(we) {
          this.props.onSortChangeCallback(we.data);
          this.m_elDivRef.current && this.m_elDivRef.current.focus();
      }
      render() {
          const { rgOptions: Ee, initialValue: Ae, ... } = this.props;
          const Mt = Ee || ke(); // 10 native sort options
          return (0, e.jsxs)("div", {
              className: (0, s.A)(A().SortingDropDown, we),
              children: [
                  !wt && (0, e.jsx)("div", { className: A().SortingDropDownLabel, children: tt }),
                  (0, e.jsx)(S.ZU, { rgOptions: Mt, onChange: this.OnChange, selectedOption: Ae, ... })
              ]
          });
      }
  }
  ```
- **Interception Mechanism**:
  Patch `OJ.prototype.render` with `replacePatch` and mutate `dropdownEl.props` (`rgOptions`, `selectedOption`, `onChange`) and `vdom.props.children` in place to filter native options, append Sortium options, and render `<SortiumDirectionToggle />` and `<SortiumStreamStatus />` without `React.cloneElement`.

### Pillar 2: Direct `childSections` & Showcase `childElements` Sorting
- **Reference Targets**:
  - Collection View: Module `71395` / `89748` (`Fe`, `Ke`, `mt`, `ze`).
  - Library Home Showcase: Module `50892` (`sc`, `W0`, `hr.i`).
- **Internal Structure**:
  - In `Fe` (Collection View), Steam computes `st = mt({ appOverviews, eSortBy, ... })` and renders Child 0 (`<Ke>` -> `<X />` `SortingDropDown`) before its sibling Child 2 (`<ze childSections={st} eSortBy={tt} />`).
  - In `sc` (Library Home Showcase), Steam renders Child 0 (`<W0 showcase={...} />` -> `<X />` `SortingDropDown`) before its sibling Child 1 (`<Fragment>` containing `<hr.i childElements={Pr} />`).
  - In `Settings -> Storage` (Module `66572`), `SortingDropDown` has neither a `childSections` nor a `showcase` sibling, so `findSortingTarget` returns `null` and leaves the Storage dropdown untouched.
- **Interception & Reactivity Mechanism**:
  - Because React traverses fibers depth-first, Child 0 (`Ke` / `W0` -> `X`) always renders **before** its grid sibling in every render pass of `Fe` or `sc`.
  - Patching `OJ.prototype.shouldComponentUpdate` with `replacePatch(..., () => true)` ensures `X` always renders whenever its parent renders.
  - During `X`'s render pass, `findSortingTarget` walks up `this._reactInternals` (checking both `current` and `workInProgress` `.alternate` fibers):
    1. **Collection Grid (`syncCollectionGridSections`)**: Mutates `zeFiber.pendingProps.childSections` in place, either flattening, sorting via `sortApps`, and grouping into native section shelves (`Over 100 Hours`, `Over 90%`, `No Data`) when a Sortium metric is active, or reversing `childSections` and each section's `children` when a native Steam sort is reversed.
    2. **Library Home Showcase (`syncShowcaseGridElements`)**: Mutates the showcase grid's `childElements` (`Pr`) in place, preserving any leading collection header items, sorting or reversing the capsule wrappers, and updating `bHidePortrait` on each capsule so collapsed single-row showcases display the top `N` sorted portraits.
  - This architecture requires zero `Array.prototype.sort` patching and zero `AppOverview.prototype` mutations.

### Pillar 3: Persistent Selection State (Collection View vs. Library Home Showcases)
- **Target**: `PluginSettings.lastUsedMetric`, `PluginSettings.sortDirection`, `PluginSettings.perCollectionSort`, `PluginSettings.collectionSortStates`, and `PluginSettings.showcaseSortStates` (`frontend/services/settings.ts` & `backend/settings.lua`).
- **Mechanism**:
  - **Collection View (Global Mode, default `perCollectionSort: false`)**: Uses `lastUsedMetric` (`""` when a native Steam sort option `1..11` is active, or a Sortium metric ID such as `"hltb_main"`) and `sortDirection`, matching Steam's shared `AppGridDisplaySettings` scope in `localStorage`.
  - **Collection View (Per-Collection Mode, `perCollectionSort: true`)**: Resolves `strCollectionId` from the ancestor Collection controller fiber (`Ue`/`Fe`) and stores `{ metric, sortDirection, nativeSortBy? }` in `collectionSortStates[strCollectionId]`. Navigating back to a collection with a saved `nativeSortBy` restores Steam's underlying `eSortBy` via `origOnChange`.
  - **Library Home Showcases**: Uses `showcaseSortStates[String(showcase.nShowcaseId)]` (`{ metric, sortDirection }`), matching Steam's per-showcase `ShowcaseStore` scope (`showcases.<nShowcaseId>`) so each shelf on Library Home keeps its own independent sort option and direction.
  - When a native Steam sort (`1..11`) is active in either scope, Steam's own `Fe()` or `ShowcaseStore.SetSortBy` persists the native `eSortBy` directly; when a Sortium metric is active, Steam's `eSortBy` is set to `1` (`Alphabetical`) to avoid `ComputeChildSectionName` assertion spam and keep Steam Cloud showcase storage valid across devices.

### Pillar 4: Native Virtual DOM Capsule Badging
- **Reference Target**: Module `66363`, export `TK` (`React.memo` wrapping MobX observer around internal function `sr`), and CSS class `LibraryItemBoxSubscript`.
- **Interception Mechanism**:
  - `mod66363.TK` is a `React.memo` object whose `.type` property is `{ writable: true, configurable: true }`, located once and cached at module scope.
  - `syncShowcaseGridElements` stamps `innerProps._sortiumMetric = activeMetric` onto each showcase capsule's `<TK>` props, while Collection View capsules (`props.bShowFriendsAsIcons === false`) resolve `activeCollectionMetric` (set synchronously during `SortingDropDown` render in per-collection mode) or `getSettings().lastUsedMetric` in global mode.
  - Patching `TK` via `afterPatch(cachedCapsuleMemo, 'type', ...)` splices `<div className={cachedSubscriptClass}>{metricText}</div>` directly into `vdom.props.children` at index `1` when an `activeMetric` is present for that capsule's view and `props.context === 1` (`InCollection`).
  - Because `eSortBy` is `1` (`Alphabetical`) when a Sortium metric is active, Steam naturally suppresses native `Last Played` / `Hours Played` subscripts without prop spoofing.
