--- Defines an opt-in derived stream for arithmetic sorting metrics computed from Steam playtime, achievements, and cached stream data.
--- Disabled by default because estimates are approximate; performs no network requests of its own.
local M = {}

M.id = "calc"
M.name = "Arithmetic (Experimental)"
M.tag = "CALC"
M.detailsLabel = "Show calculation details"
M.description = "Approximate metrics computed from Steam playtime, Steam achievements, and cached HLTB / Steam Hunters data."
M.derived = true
M.defaultEnabled = false

M.metrics = {
	{
		id = "calc_story_remaining",
		name = "Main Story Remaining",
		description = "Formula: HLTB Main Story − Steam playtime. If 100% of Steam achievements are unlocked, marks ★ Done (Completed). If playtime ≥ HLTB Main Story without 100% achievements, marks Past avg (Past Estimate) instead of 0 mins.",
		type = "time_remaining",
		defaultDir = "asc",
		sourceStream = "hltb",
	},
	{
		id = "calc_complete_remaining",
		name = "Completionist Remaining",
		description = "Formula: avg(max(0, HLTB Completionist − playtime), HLTB Completionist × (1 − achievement%)). Falls back to HLTB Completionist − playtime when a game has no achievements. Marks ★ Done (Completed) at 100% achievements, or Past avg when over estimate with no achievements.",
		type = "time_remaining",
		defaultDir = "asc",
		sourceStream = "hltb",
	},
	{
		id = "calc_completion_progress",
		name = "Est. Completion Progress",
		description = "Formula: (Steam achievement% + min(100, playtime / HLTB Completionist × 100)) / 2 (falls back to HLTB Main Story if Completionist is missing, or playtime% alone when a game has no achievements). Capped at 99.9% until all Steam achievements are unlocked, which marks ★ 100% (Completed).",
		type = "progress",
		defaultDir = "desc",
		sourceStream = "hltb",
	},
	{
		id = "calc_points_per_hour",
		name = "Hunter Points / Hour",
		description = "Formula: Steam Hunters total points ÷ (Steam Hunters median completion minutes ÷ 60). Requires positive points and median time.",
		type = "rate",
		defaultDir = "desc",
		sourceStream = "sh",
	},
	{
		id = "calc_achievements_per_hour",
		name = "Achievements / Hour",
		description = "Formula: Steam Hunters total achievements ÷ (Steam Hunters median completion minutes ÷ 60). Requires positive achievements and median time.",
		type = "rate_count",
		defaultDir = "desc",
		sourceStream = "sh",
	},
}

return M
