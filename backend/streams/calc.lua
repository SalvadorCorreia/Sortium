--- Defines an opt-in derived stream for arithmetic sorting metrics computed from Steam playtime, achievements, and cached stream data.
--- Disabled by default because estimates are approximate; performs no network requests of its own.
local M = {}

M.id = "calc"
M.name = "Arithmetic (Experimental)"
M.tag = "CALC"
M.description = "Approximate metrics computed from Steam playtime, Steam achievements, and cached HLTB / Steam Hunters data."
M.derived = true
M.defaultEnabled = false

M.metrics = {
	{
		id = "calc_story_remaining",
		name = "Main Story Remaining",
		description = "HLTB Main Story minus Steam playtime. Shows Done at 100% achievements, or Past avg when playtime exceeds the estimate.",
		type = "time_remaining",
		defaultDir = "asc",
		sourceStream = "hltb",
	},
	{
		id = "calc_complete_remaining",
		name = "Completionist Remaining",
		description = "Average of HLTB Completionist minus playtime and achievement-based time remaining. Shows Done at 100% achievements.",
		type = "time_remaining",
		defaultDir = "asc",
		sourceStream = "hltb",
	},
	{
		id = "calc_completion_progress",
		name = "Est. Completion Progress",
		description = "50/50 blend of Steam achievement % and playtime vs. HLTB Completionist (reaches 100% only when all achievements are unlocked).",
		type = "rating",
		defaultDir = "desc",
		sourceStream = "hltb",
	},
	{
		id = "calc_points_per_hour",
		name = "Hunter Points / Hour",
		description = "Steam Hunters total points divided by median completion time in hours.",
		type = "rate",
		defaultDir = "desc",
		sourceStream = "sh",
	},
	{
		id = "calc_achievements_per_hour",
		name = "Achievements / Hour",
		description = "Total Steam achievements divided by Steam Hunters median completion time in hours.",
		type = "rate_count",
		defaultDir = "desc",
		sourceStream = "sh",
	},
}

return M
