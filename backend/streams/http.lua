local http = require("http")
local json = require("json")
local logger = require("logger")
local quota = require("streams.quota")

local M = {}

local REQUEST_OPTIONS = {
	timeout = 10000,
	verify_ssl = true,
	user_agent = "Sortium-Plugin",
}

local function attach_pacing(target, pacing)
	if type(target) == "table" and type(pacing) == "table" then
		target.next_delay_ms = pacing.next_delay_ms
		target.is_paced = pacing.is_paced
		target.steady_seconds = pacing.steady_seconds
	end
	return target
end

local function fail(tag, details, status, retry_after, pacing)
	logger:warn("[" .. tag .. "] " .. details)
	return nil, attach_pacing({ data = nil, error = true, details = details, status = status or 0, retry_after = retry_after }, pacing), pacing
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
--- Consumes a stream tag, raw AppID, URL builder callback, and optional quota options, returning the decoded body, error table, and pacing metadata.
function M.fetch_json(tag, app_id, build_url, quota_opts)
	local numeric_id = tonumber(app_id)
	if not numeric_id then
		return fail(tag, "Invalid App ID", 400)
	end

	local pacing = nil
	if type(quota_opts) == "table" and type(quota_opts.quota) == "table" and quota_opts.stream_id then
		local lease = quota.consume(quota_opts.stream_id, quota_opts.quota, quota_opts)
		pacing = {
			next_delay_ms = lease.next_delay_ms,
			is_paced = lease.is_paced,
			steady_seconds = lease.steady_seconds,
		}
		if not lease.allowed then
			return nil, attach_pacing({ data = nil, error = false, deferred = true, status = 200 }, pacing), pacing
		end
	end

	local ok, res = pcall(http.request, build_url(numeric_id), REQUEST_OPTIONS)
	if not ok or not res then
		return fail(tag, "HTTP request failed: " .. tostring(res), 0, nil, pacing)
	end

	if res.status ~= 200 then
		local retry_after = M.parse_retry_after(res.headers)
		if (res.status == 429 or res.status == 503) and type(quota_opts) == "table" and quota_opts.stream_id and type(quota_opts.quota) == "table" then
			quota.record_rate_limit(quota_opts.stream_id, retry_after or 300)
		end
		return fail(
			tag,
			"HTTP Status " .. tostring(res.status) .. " for AppID " .. tostring(numeric_id),
			res.status,
			retry_after,
			pacing
		)
	end

	local parsed_ok, body = pcall(json.decode, res.body)
	if not parsed_ok or type(body) ~= "table" then
		return fail(tag, "JSON decode failed: " .. tostring(body), res.status, nil, pacing)
	end

	return body, nil, pacing
end

--- Attaches optional token-bucket pacing metadata onto a stream result table.
--- Consumes a target result table and optional pacing table, returning the mutated result table.
M.attach_pacing = attach_pacing

return M
