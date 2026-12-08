local stream_http = require("streams.http")
local hltb_direct = require("streams.hltb_direct")

local M = {}

M.id = "hltb"
M.name = "HowLongToBeat"
M.tag = "HLTB"
M.delay = 2000
M.supportsNonSteam = true

M.metrics = {
	{ id = "hltb_main", name = "Main Story", type = "time", defaultDir = "desc" },
	{ id = "hltb_main_extra", name = "Main + Extra", type = "time", defaultDir = "desc" },
	{ id = "hltb_completionist", name = "Completionist", type = "time", defaultDir = "desc" },
	{ id = "hltb_all_styles", name = "All Styles", type = "time", defaultDir = "desc" },
}

local function build_url(numeric_id)
	return "https://api.augmentedsteam.com/app/" .. tostring(numeric_id) .. "/v2"
end

local function normalize_augmented_hltb(result_data)
	if type(result_data) ~= "table" then
		return nil
	end

	local total = 0
	local count = 0
	for _, field in ipairs({ "story", "extras", "complete" }) do
		local val = result_data[field]
		if type(val) == "number" and val > 0 then
			total = total + val
			count = count + 1
		end
	end

	if count == 0 then
		return nil
	end

	result_data.all_styles = math.floor(total / count)
	return result_data
end

--- Fetches completion time metrics for a game via Augmented Steam with direct HLTB fallback.
--- Consumes a Steam AppID and optional context ({ display_name, is_non_steam }), returning parsed times or an error state.
--- Skips Augmented Steam for non-Steam shortcuts and falls back to HLTB search only when Steam data is missing (never on 429/503).
function M.fetch(app_id, context)
	local display_name = type(context) == "table" and context.display_name or nil
	local is_non_steam = type(context) == "table" and context.is_non_steam == true

	if is_non_steam then
		if type(display_name) == "string" and display_name ~= "" then
			return hltb_direct.fetch_by_name(display_name)
		end
		return { data = nil, error = false, status = 200 }
	end

	local body, err_res = stream_http.fetch_json(M.tag, app_id, build_url)
	if err_res then
		-- Never shift rate-limited or transient failures onto HLTB search during bulk syncs.
		if err_res.status == 404 and type(display_name) == "string" and display_name ~= "" then
			return hltb_direct.fetch_by_name(display_name)
		end
		return err_res
	end

	local result_data = normalize_augmented_hltb(body.hltb)
	if result_data then
		return { data = result_data, error = false, status = 200 }
	end

	if type(display_name) == "string" and display_name ~= "" then
		return hltb_direct.fetch_by_name(display_name)
	end

	return { data = nil, error = false, status = 200 }
end

return M
