local http = require("http")
local json = require("json")
local logger = require("logger")

local M = {}

local REQUEST_OPTIONS = {
	timeout = 10000,
	verify_ssl = true,
	user_agent = "Sortium-Plugin",
}

local function fail(tag, details, status, retry_after)
	logger:warn("[" .. tag .. "] " .. details)
	return nil, { data = nil, error = true, details = details, status = status or 0, retry_after = retry_after }
end

--- Extracts a positive numeric Retry-After delay in seconds from HTTP response headers.
--- Consumes a headers table and returns the delay in seconds, or nil if absent/invalid.
function M.parse_retry_after(headers)
	for k, v in pairs(headers or {}) do
		if string.lower(tostring(k)) == "retry-after" then
			local secs = tonumber(v)
			if secs and secs > 0 then
				return secs
			end
			return nil
		end
	end
	return nil
end

--- Performs a validated HTTP GET request and decodes the JSON response body for a stream.
--- Consumes a stream tag, raw AppID, and URL builder callback, returning the decoded body or an error table.
function M.fetch_json(tag, app_id, build_url)
	local numeric_id = tonumber(app_id)
	if not numeric_id then
		return fail(tag, "Invalid App ID", 400)
	end

	local ok, res = pcall(http.request, build_url(numeric_id), REQUEST_OPTIONS)
	if not ok or not res then
		return fail(tag, "HTTP request failed: " .. tostring(res), 0)
	end

	if res.status ~= 200 then
		return fail(
			tag,
			"HTTP Status " .. tostring(res.status) .. " for AppID " .. tostring(numeric_id),
			res.status,
			M.parse_retry_after(res.headers)
		)
	end

	local parsed_ok, body = pcall(json.decode, res.body)
	if not parsed_ok or type(body) ~= "table" then
		return fail(tag, "JSON decode failed: " .. tostring(body), res.status)
	end

	return body, nil
end

return M
