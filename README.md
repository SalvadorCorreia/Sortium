# Sortium

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A Millennium plugin that adds external completion/achievement sorting, dynamic collection filtering, and sidebar search sync to the Steam client.

## Features

*   **Native Dropdown, Shelf & Capsule Integration:** Sort collections and Library Home shelves directly from Steam's native **Sort By** dropdown menu with automatic section dividers (shelves), native capsule metric badges (`LibraryItemBoxSubscript`) with full click/hover/accessibility support, ascending/descending direction toggling for both custom and built-in Steam sorts, and the ability to hide unwanted default sort options.
*   **HowLongToBeat Sorting:** Sort visible games by Main Story, Main + Extras, Completionist, or All Styles timeframes, including non-Steam shortcuts. Primary lookups use the Augmented Steam API (`api.augmentedsteam.com`) with an automatic direct HowLongToBeat fallback for non-Steam games and titles missing from Augmented Steam (subject to HowLongToBeat anti-bot/rate-limit rules).
*   **Steam Hunters Sorting:** Sort visible games by Median Time, Fastest Time, Hunter Points, SteamDB Rating, or Achievement count.
*   **Arithmetic (Experimental, Opt-In):** Disabled by default in settings. Adds derived sorting metrics computed from your Steam playtime, Steam achievements, and cached HLTB / Steam Hunters data — Main Story Remaining, Completionist Remaining, Estimated Completion Progress, Hunter Points / Hour, and Achievements / Hour — with achievement counts and Done / Past Estimate states right on the capsules and shelves.
*   **Dynamic Collection Filtering:** Adds native-styled **Exclude collections**, **Include collections**, and **Sortium metrics** (`<`, `<=`, `>`, `>=`, `Has data`, `No data`) controls directly into Steam's **Library Filters** / Dynamic Collection editor, with cycle protection, native subheader filter pills, and clean Steam Cloud compatibility.
*   **Sidebar Search & Filter Sync:** Automatically filters the right-hand Collection View (including **Games**) to match your active left-sidebar search text or filters, pausing automatically while editing a dynamic collection.

## Usage

1. Navigate to any Collection or Library Home shelf in your Steam Library.
2. Open the native **Sort By** dropdown menu to select your preferred Sortium or Steam sort option.
3. Click the arrow icon next to the dropdown to toggle between ascending and descending order.
4. Open Steam's **Library Filters** pane (or edit any Dynamic Collection) to add **Exclude collections**, **Include collections**, or **Sortium metrics** rules, then click **Save as Dynamic Collection** to persist them.
5. Type in the left-sidebar search box or apply sidebar filters and click **Games** (or any collection) to view only the matching games in the main grid.

![Sortium Sort By Dropdown](screenshots/sort-dropdown.png)

![Sortium Library Home Shelves](screenshots/home-shelves.png)

![Sortium Arithmetic Collection View](screenshots/collection-arithmetic.png)

## Configuration Options

Sortium provides several customization options through the settings page. Users can customize:
*   **Data Streams & Metrics:** Enable or disable specific data providers (including Steam's native sort options and the opt-in **Arithmetic (Experimental)** stream) and their individual metrics. Streams with extra context expose collapsible details panels (such as HowLongToBeat sync/source details and Arithmetic calculation formulas).
*   **Sorting Behavior:** Optionally enable **Per-Collection Sort** so each Steam collection remembers its own sort option and direction independently instead of sharing one global sort.
*   **Collection Filtering:** Independently toggle **Sync Sidebar Search & Filters** and **Dynamic Collection Filtering** (both enabled by default).
*   **Data Management:** Adjust Soft and Hard cache expiration days to control background data fetching. You can also manually Force Sync the library or clear the local cache.
*   **Advanced & Debugging:** Toggle developer logging and view current internal states.

![Sortium Settings — Data Streams & Metrics](screenshots/settings-streams.png)

![Sortium Settings — Sorting Behavior](screenshots/settings-sorting-behavior.png)

## Prerequisites

*   Steam Desktop Client (compatible with the Steam ESM client update)
*   [Millennium Framework](https://steambrew.app/) (`v1.1.2+` for Steam ESM module hooks)

## Installation

1. Copy the plugin ID from the [Millennium plugins](https://steambrew.app/plugins) page.
2. Click `Plugins` and `Install a plugin` in the Millennium settings and paste the ID.
3. Restart Steam to allow the plugin to load.

### Manual Installation (Dev Build)

The GitHub repository contains source files rather than pre-built release bundles. To install directly from source (requires [Node.js](https://nodejs.org/) and `pnpm`):

1. Clone or download the repository from GitHub.
2. Run `pnpm install && pnpm run build` to compile the frontend bundle into `.millennium/Dist/`.
3. Copy the built plugin directory into your Millennium `plugins/` folder.
4. Enable the plugin in the Millennium settings and restart Steam.

## Sync Speeds, API Limits & Force Sync

Sortium paces each data stream independently based on the limits of its upstream provider:

*   **Uncapped streams** fetch continuously at a short fixed interval.
*   **Quota-managed streams** use a persistent token bucket so small collections sync quickly using a fast burst allowance, while larger collections automatically transition into slower steady pacing instead of hitting rate-limit blocks. **Force Sync** always runs in steady background mode, keeping your burst allowance charged if you open a smaller collection in the meantime.

### Current Built-in Stream Pacing

*   **HowLongToBeat (via Augmented Steam):** Augmented Steam enforces a 200 requests/hour IP limit (shared with its browser extension). Sortium caps itself at **180 requests/hour** with a **60-game fast burst** (`~2s/game`), then shifts smoothly to steady pacing (**~1 game every 30s**).
*   **Steam Hunters:** Uncapped steady sync at ~2 games per second (`500ms`).

For large libraries, you do not need to wait on a single collection page:

1. Open the Sortium settings and click **Force Sync**.
2. Leave the Steam client running while the background queue steadily fills your local cache (collections you open directly will jump ahead of background sync).
3. Avoid clearing your cache unnecessarily and keep **Hard cache expiration** set to a comfortable duration so your library sorts instantly on future launches.

## Documentation

*   [Two-Tier Cache & Queue Architecture](docs/ARCHITECTURE.md)
*   [Native Steam ESM & React Hooking Architecture](docs/ARCHITECTURE_NATIVE.md)
*   [Testing Guide](docs/TESTING.md)
*   [Style Guide & Millennium Compliance](docs/STYLEGUIDE.md)
*   [Contributing](docs/CONTRIBUTING.md)
