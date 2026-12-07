local stream_http = require("streams.http")

local M = {}

M.id = "hltb"
M.name = "HowLongToBeat"
M.tag = "HLTB"
M.delay = 2000

M.metrics = {
	{ id = "hltb_main", name = "Main Story", type = "time", defaultDir = "desc" },
	{ id = "hltb_main_extra", name = "Main + Extra", type = "time", defaultDir = "desc" },
	{ id = "hltb_completionist", name = "Completionist", type = "time", defaultDir = "desc" },
	{ id = "hltb_all_styles", name = "All Styles", type = "time", defaultDir = "desc" },
}

local function build_url(numeric_id)
	return "https://api.augmentedsteam.com/app/" .. tostring(numeric_id) .. "/v2"
end

--- Fetches completion time metrics for a given game from HowLongToBeat.
--- Consumes a Steam AppID and returns a table containing the parsed times or an error state.
--- Performs a blocking HTTP request to the Augmented Steam API.
function M.fetch(app_id)
	local body, err_res = stream_http.fetch_json(M.tag, app_id, build_url)
	if err_res then
		return err_res
	end

	local result_data = body.hltb

	if type(result_data) == "table" then
		local total = 0
		local count = 0

		for _, field in ipairs({ "story", "extras", "complete" }) do
			local val = result_data[field]
			if type(val) == "number" and val > 0 then
				total = total + val
				count = count + 1
			end
		end

		result_data.all_styles = count > 0 and math.floor(total / count) or nil
	end

	return { data = result_data, error = false, status = 200 }
end

return M
