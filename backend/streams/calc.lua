--- Defines an opt-in derived stream for arithmetic sorting metrics computed from Steam playtime and cached stream data.
--- Disabled by default because estimates are approximate; performs no network requests of its own.
local M = {}

M.id = "calc"
M.name = "Arithmetic (Experimental)"
M.tag = "CALC"
M.description = "Approximate metrics computed from Steam playtime and cached HLTB / Steam Hunters data."
M.derived = true
M.defaultEnabled = false

M.metrics = {
	{ id = "calc_story_remaining", name = "Main Story Remaining", type = "time", defaultDir = "asc", sourceStream = "hltb" },
	{ id = "calc_complete_remaining", name = "Completionist Remaining", type = "time", defaultDir = "asc", sourceStream = "hltb" },
	{ id = "calc_story_progress", name = "Est. Story Progress", type = "rating", defaultDir = "desc", sourceStream = "hltb" },
	{ id = "calc_points_per_hour", name = "Hunter Points / Hour", type = "rate", defaultDir = "desc", sourceStream = "sh" },
	{ id = "calc_achievements_per_hour", name = "Achievements / Hour", type = "rate_count", defaultDir = "desc", sourceStream = "sh" },
}

return M
