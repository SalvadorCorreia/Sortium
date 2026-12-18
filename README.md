# Sortium

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A Millennium plugin that adds advanced collection sorting for the Steam client.

## Features

*   **Native Dropdown, Shelf & Capsule Integration:** Sort collections and Library Home shelves directly from Steam's native **Sort By** dropdown menu with automatic section dividers (shelves), native capsule metric badges (`LibraryItemBoxSubscript`) with full click/hover/accessibility support, ascending/descending direction toggling for both custom and built-in Steam sorts, and the ability to hide unwanted default sort options.
*   **HowLongToBeat Sorting:** Sort visible games by Main Story, Main + Extras, Completionist, or All Styles timeframes, including non-Steam shortcuts. Primary lookups use the Augmented Steam API (`api.augmentedsteam.com`) with an automatic direct HowLongToBeat fallback for non-Steam games and titles missing from Augmented Steam (subject to HowLongToBeat anti-bot/rate-limit rules).
*   **Steam Hunters Sorting:** Sort visible games by Median Time, Fastest Time, Hunter Points, SteamDB Rating, or Achievement count.
*   **Arithmetic (Experimental, Opt-In):** Disabled by default in settings. Adds derived sorting metrics computed from your Steam playtime, Steam achievements, and cached HLTB / Steam Hunters data — Main Story Remaining, Completionist Remaining, Estimated Completion Progress, Hunter Points / Hour, and Achievements / Hour — with achievement counts and Done / Past Estimate states right on the capsules and shelves.

## Usage

1. Navigate to any Collection or Library Home shelf in your Steam Library.
2. Open the native **Sort By** dropdown menu to select your preferred Sortium or Steam sort option.
3. Click the arrow icon next to the dropdown to toggle between ascending and descending order.

![Sortium Sort By Dropdown](screenshots/sort-dropdown.png)

![Sortium Library Home Shelves](screenshots/home-shelves.png)

![Sortium Arithmetic Collection View](screenshots/collection-arithmetic.png)

## Configuration Options

Sortium provides several customization options through the settings page. Users can customize:
*   **Data Streams & Metrics:** Enable or disable specific data providers (including Steam's native sort options and the opt-in **Arithmetic (Experimental)** stream) and their individual metrics. Streams with extra context expose collapsible details panels (such as HowLongToBeat sync/source details and Arithmetic calculation formulas).
*   **Sorting Behavior:** Optionally enable **Per-Collection Sort** so each Steam collection remembers its own sort option and direction independently instead of sharing one global sort.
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

Different data providers enforce different API limits, so streams naturally sync at different speeds:

*   **HowLongToBeat (via Augmented Steam):** Augmented Steam limits each IP to 200 requests/hour (shared with the Augmented Steam browser extension). Sortium enforces a persistent **180 requests/hour** token bucket: small collections (up to **60 games**) load quickly at ~2 seconds per game, after which larger views smoothly shift into steady pacing (~1 game every 30 seconds) so syncing keeps making progress without hitting rate-limit blocks.
*   **Steam Hunters:** Syncs continuously at ~2 games per second (`500ms`).

For large libraries, you do not need to wait on a single collection page:

1. Open the Sortium settings and click **Force Sync**.
2. Leave the Steam client running while the background queue steadily fills your local cache (interactive collections can still use your fast burst allowance in the meantime).
3. Avoid clearing your cache unnecessarily and keep **Hard cache expiration** set to a comfortable duration so your library sorts instantly on future launches.

## Documentation

*   [Two-Tier Cache & Queue Architecture](docs/ARCHITECTURE.md)
*   [Native Steam ESM & React Hooking Architecture](docs/ARCHITECTURE_NATIVE.md)
*   [Testing Guide](docs/TESTING.md)
*   [Style Guide & Millennium Compliance](docs/STYLEGUIDE.md)
*   [Contributing](docs/CONTRIBUTING.md)
