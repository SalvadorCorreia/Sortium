local json = require("json")
local logger = require("logger")

local ok_fs, fs = pcall(require, "fs")
local ok_millennium, millennium = pcall(require, "millennium")

local M = {}

local QUOTA_PATH = (ok_fs and ok_millennium and type(fs) == "table" and type(millennium) == "table" and type(millennium.get_install_path) == "function")
		and fs.join(millennium.get_install_path(), "quota.json")
	or nil

local state_cache = nil
local clock_fn = os.time
local EPSILON = 1e-6

local function load_state()
	if state_cache then
		return state_cache
	end

	if not QUOTA_PATH then
		state_cache = {}
		return state_cache
	end

	local file = io.open(QUOTA_PATH, "r")
	if not file then
		state_cache = {}
		return state_cache
	end

	local content = file:read("*a")
	file:close()

	local ok, parsed = pcall(json.decode, content)
	state_cache = (ok and type(parsed) == "table") and parsed or {}
	return state_cache
end

local function save_state(state)
	state_cache = state
	if not QUOTA_PATH then
		return true
	end

	local tmp_path = QUOTA_PATH .. ".tmp"
	local file, err = io.open(tmp_path, "w")
	if not file then
		logger:error("Failed to open Sortium quota file for writing: " .. tostring(err))
		return false
	end

	file:write(json.encode(state))
	file:close()

	-- Try atomic POSIX rename first; remove target and retry for Windows compatibility.
	local success, rename_err = os.rename(tmp_path, QUOTA_PATH)
	if not success then
		os.remove(QUOTA_PATH)
		success, rename_err = os.rename(tmp_path, QUOTA_PATH)
	end
	if not success then
		logger:error("Failed to rename temporary Sortium quota file: " .. tostring(rename_err))
		return false
	end

	return true
end

local function resolve_burst(cfg)
	local requests = math.max(1, tonumber(cfg.requests) or 1)
	local burst = tonumber(cfg.burst) or requests
	if burst >= requests then
		return math.max(1, math.floor(requests / 3))
	end
	return math.max(1, math.floor(burst))
end

--- Computes the steady-state refill interval in seconds for a stream quota configuration.
--- Consumes a quota table ({ requests, windowSeconds, burst }) and returns a positive integer interval in seconds.
function M.steady_interval(cfg)
	local requests = math.max(1, tonumber(cfg.requests) or 1)
	local window_seconds = math.max(1, tonumber(cfg.windowSeconds) or 3600)
	local burst = resolve_burst(cfg)
	local steady_budget = math.max(1, requests - burst)
	return math.max(1, math.ceil(window_seconds / steady_budget))
end

local function refill_entry(entry, burst, steady_secs, now)
	if type(entry.blocked_until) == "number" and now < entry.blocked_until then
		entry.tokens = 0
		return
	end

	if type(entry.blocked_until) == "number" and now >= entry.blocked_until then
		-- Grant one probe token at block expiry so Retry-After recovery proceeds immediately, then refill steadily.
		local elapsed_after_block = math.max(0, now - entry.blocked_until)
		entry.tokens = math.min(burst, 1 + (elapsed_after_block / steady_secs))
		entry.updated_at = now
		entry.blocked_until = nil
		return
	end

	local updated_at = tonumber(entry.updated_at) or now
	local elapsed = math.max(0, now - updated_at)
	local current_tokens = tonumber(entry.tokens)
	if current_tokens == nil then
		current_tokens = burst
	end

	entry.tokens = math.min(burst, current_tokens + (elapsed / steady_secs))
	entry.updated_at = now
end

--- Reserves one token from a stream's persistent token bucket before sending an HTTP request.
--- Consumes a stream ID, quota config, and options ({ background, delay_ms }), returning pacing and allowance metadata.
--- Persists updated token state to quota.json so restarts cannot bypass hourly provider limits.
function M.consume(stream_id, cfg, opts)
	opts = opts or {}
	local now = clock_fn()
	local burst = resolve_burst(cfg)
	local steady_secs = M.steady_interval(cfg)
	local fast_delay_ms = tonumber(opts.delay_ms) or 2000

	local state = load_state()
	local entry = state[stream_id]
	if type(entry) ~= "table" then
		entry = { tokens = burst, updated_at = now }
		state[stream_id] = entry
	end

	refill_entry(entry, burst, steady_secs, now)

	if entry.tokens + EPSILON < 1 then
		local wait_secs
		if type(entry.blocked_until) == "number" and entry.blocked_until > now then
			wait_secs = math.max(1, math.ceil(entry.blocked_until - now))
		else
			wait_secs = math.max(1, math.ceil((1 - entry.tokens) * steady_secs))
		end
		return {
			allowed = false,
			deferred = true,
			next_delay_ms = wait_secs * 1000,
			is_paced = true,
			steady_seconds = steady_secs,
		}
	end

	entry.tokens = math.max(0, entry.tokens - 1)
	entry.updated_at = now
	save_state(state)

	-- Background syncs wait a full steady interval so each spent token refills without draining the interactive burst.
	if opts.background == true then
		return {
			allowed = true,
			deferred = false,
			next_delay_ms = steady_secs * 1000,
			is_paced = true,
			steady_seconds = steady_secs,
		}
	end

	if entry.tokens + EPSILON >= 1 then
		return {
			allowed = true,
			deferred = false,
			next_delay_ms = fast_delay_ms,
			is_paced = false,
			steady_seconds = steady_secs,
		}
	end

	local wait_secs = math.max(1, math.ceil((1 - entry.tokens) * steady_secs))
	return {
		allowed = true,
		deferred = false,
		next_delay_ms = wait_secs * 1000,
		is_paced = true,
		steady_seconds = steady_secs,
	}
end

--- Drains a stream's token bucket and records an external rate-limit pause until Retry-After expires.
--- Consumes a stream ID and pause duration in seconds, persisting the updated state to disk.
function M.record_rate_limit(stream_id, retry_after_secs)
	local now = clock_fn()
	local wait_secs = math.max(1, tonumber(retry_after_secs) or 300)
	local state = load_state()
	state[stream_id] = {
		tokens = 0,
		updated_at = now,
		blocked_until = now + wait_secs,
	}
	save_state(state)
end

--- Resets in-memory quota state (and optionally clears disk state or overrides the clock) for testing.
function M.reset_state(opts)
	opts = opts or {}
	state_cache = nil
	if opts.clear_disk and QUOTA_PATH then
		os.remove(QUOTA_PATH)
	end
	clock_fn = type(opts.clock) == "function" and opts.clock or os.time
end

return M
