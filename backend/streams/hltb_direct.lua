local http = require("http")
local json = require("json")
local logger = require("logger")
local matcher = require("streams.hltb_match")

local M = {}

local BASE_URL = "https://howlongtobeat.com/"
local USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
local TIMEOUT_MS = 10000
local TOKEN_TTL = 300
local DEFAULT_RATE_LIMIT_SECONDS = 300
local SEARCH_SIZE = 10

local cached_search_url = nil
local cached_auth = nil
local auth_expires_at = 0
local cooldown_until = 0

local function parse_retry_after(headers)
	for k, v in pairs(headers or {}) do
		if string.lower(tostring(k)) == "retry-after" then
			local secs = tonumber(v)
			if secs and secs > 0 then
				return secs
			end
		end
	end
	return nil
end

local function base_headers()
	return {
		["User-Agent"] = USER_AGENT,
		["Referer"] = BASE_URL,
	}
end

local function http_get(url)
	local ok, res = pcall(http.request, url, {
		method = "GET",
		headers = base_headers(),
		timeout = TIMEOUT_MS,
		verify_ssl = true,
	})
	if not ok then
		return nil, tostring(res)
	end
	return res, nil
end

local function collect_api_paths(body, paths)
	paths = paths or {}
	-- Omit closing quote so template literals like `/api/search/site/init?t=${...}` match.
	for api_path in body:gmatch('["\'`](/api/[a-zA-Z0-9_/%-]+)') do
		paths[api_path] = true
	end
	return paths
end

local function find_search_pair(paths)
	local candidates = {}
	for api_path in pairs(paths) do
		if api_path:sub(-5) ~= "/init" and paths[api_path .. "/init"] then
			table.insert(candidates, api_path)
		end
	end
	table.sort(candidates)
	return candidates[1]
end

local function discover_search_url()
	if cached_search_url then
		return cached_search_url, nil
	end

	local home_res, err = http_get(BASE_URL)
	if not home_res then
		return nil, { status = 0, details = "HLTB homepage failed: " .. tostring(err) }
	end
	if home_res.status ~= 200 or type(home_res.body) ~= "string" then
		return nil, {
			status = home_res.status or 0,
			retry_after = parse_retry_after(home_res.headers),
			details = "HLTB homepage HTTP " .. tostring(home_res.status),
		}
	end

	local manifest_src = home_res.body:match('["\'](/_next/static/[^"\']+/_buildManifest%.js)["\']')
	if manifest_src then
		local manifest_res = http_get(BASE_URL .. manifest_src:sub(2))
		if manifest_res and manifest_res.status == 200 and type(manifest_res.body) == "string" then
			local path = find_search_pair(collect_api_paths(manifest_res.body))
			if path then
				cached_search_url = BASE_URL .. path:sub(2)
				return cached_search_url, nil
			end
		end
	end

	local seen = {}
	local chunk_urls = {}
	for src in home_res.body:gmatch('["\'](/_next/static/chunks/[^"\']+%.js)["\']') do
		if not seen[src] then
			seen[src] = true
			table.insert(chunk_urls, src)
		end
	end
	table.sort(chunk_urls)

	local api_paths = {}
	for _, src in ipairs(chunk_urls) do
		local chunk_res = http_get(BASE_URL .. src:sub(2))
		if chunk_res and chunk_res.status == 200 and type(chunk_res.body) == "string" then
			collect_api_paths(chunk_res.body, api_paths)
			local path = find_search_pair(api_paths)
			if path then
				cached_search_url = BASE_URL .. path:sub(2)
				return cached_search_url, nil
			end
		end
	end

	return nil, { status = 0, details = "HLTB search endpoint discovery failed" }
end

local function invalidate_discovery()
	cached_search_url = nil
	cached_auth = nil
	auth_expires_at = 0
end

local function fetch_auth(force_refresh)
	local now = os.time()
	if not force_refresh and cached_auth and now < auth_expires_at then
		return cached_auth, nil
	end

	local search_url, disc_err = discover_search_url()
	if not search_url then
		return nil, disc_err
	end

	local init_url = search_url .. "/init?t=" .. tostring(now * 1000)
	local res, err = http_get(init_url)
	if not res then
		return nil, { status = 0, details = "HLTB auth request failed: " .. tostring(err) }
	end
	if res.status == 404 then
		-- Endpoint may have rotated mid-session; re-discover once.
		invalidate_discovery()
		search_url, disc_err = discover_search_url()
		if not search_url then
			return nil, disc_err
		end
		res, err = http_get(search_url .. "/init?t=" .. tostring(os.time() * 1000))
		if not res then
			return nil, { status = 0, details = "HLTB auth retry failed: " .. tostring(err) }
		end
	end
	if res.status ~= 200 then
		return nil, {
			status = res.status,
			retry_after = parse_retry_after(res.headers),
			details = "HLTB auth HTTP " .. tostring(res.status),
		}
	end

	local ok, body = pcall(json.decode, res.body)
	if not ok or type(body) ~= "table" or not body.token then
		return nil, { status = 0, details = "HLTB auth response missing token" }
	end

	cached_auth = {
		token = body.token,
		key = body.hpKey,
		value = body.hpVal,
	}
	auth_expires_at = now + TOKEN_TTL
	return cached_auth, nil
end

local function build_search_payload(query, auth)
	local terms = {}
	for word in query:gmatch("%S+") do
		table.insert(terms, word)
	end

	local payload = {
		searchType = "games",
		searchTerms = terms,
		searchPage = 1,
		size = SEARCH_SIZE,
		searchOptions = {
			games = {
				userId = 0,
				platform = "",
				sortCategory = "popular",
				rangeCategory = "main",
				rangeTime = { min = 0, max = 0 },
				gameplay = { perspective = "", flow = "", genre = "", difficulty = "" },
				rangeYear = { max = "", min = "" },
				modifier = "",
			},
			users = { sortCategory = "postcount" },
			lists = { sortCategory = "follows" },
			filter = "",
			sort = 0,
			randomizer = 0,
		},
		useCache = true,
	}

	if auth.key and auth.value then
		payload[tostring(auth.key)] = auth.value
	end
	return json.encode(payload)
end

local function search_once(query, force_auth)
	local auth, auth_err = fetch_auth(force_auth)
	if not auth then
		return nil, auth_err
	end

	local search_url, disc_err = discover_search_url()
	if not search_url then
		return nil, disc_err
	end

	local headers = {
		["Content-Type"] = "application/json",
		["Origin"] = "https://howlongtobeat.com",
		["Referer"] = BASE_URL,
		["User-Agent"] = USER_AGENT,
		["x-auth-token"] = auth.token,
	}
	if auth.key then
		headers["x-hp-key"] = tostring(auth.key)
	end
	if auth.value then
		headers["x-hp-val"] = tostring(auth.value)
	end

	local ok, res = pcall(http.request, search_url, {
		method = "POST",
		headers = headers,
		data = build_search_payload(query, auth),
		timeout = TIMEOUT_MS,
		verify_ssl = true,
	})
	if not ok or not res then
		return nil, { status = 0, details = "HLTB search request failed: " .. tostring(res) }
	end
	if res.status ~= 200 then
		return nil, {
			status = res.status,
			retry_after = parse_retry_after(res.headers),
			details = "HLTB search HTTP " .. tostring(res.status),
		}
	end

	local parsed_ok, body = pcall(json.decode, res.body)
	if not parsed_ok or type(body) ~= "table" or type(body.data) ~= "table" then
		return nil, { status = 0, details = "HLTB search returned invalid JSON" }
	end

	return body.data, nil
end

local function search_with_recovery(query)
	local items, err = search_once(query, false)
	if not err then
		return items, nil
	end

	-- Never blind-retry on rate limits; let QueueService honor Retry-After.
	if err.status == 429 or err.status == 503 then
		local wait_secs = err.retry_after or DEFAULT_RATE_LIMIT_SECONDS
		cooldown_until = os.time() + wait_secs
		err.retry_after = wait_secs
		return nil, err
	end

	if err.status == 403 then
		cached_auth = nil
		auth_expires_at = 0
		return search_once(query, true)
	end

	if err.status == 404 then
		invalidate_discovery()
		return search_once(query, true)
	end

	return nil, err
end

local function seconds_to_minutes(seconds)
	if type(seconds) ~= "number" or seconds <= 0 then
		return nil
	end
	return math.floor(seconds / 60 + 0.5)
end

local function normalize_item(item)
	local story = seconds_to_minutes(item.comp_main)
	local extras = seconds_to_minutes(item.comp_plus)
	local complete = seconds_to_minutes(item.comp_100)
	local all_styles = seconds_to_minutes(item.comp_all)

	if not all_styles then
		local total, count = 0, 0
		for _, val in ipairs({ story, extras, complete }) do
			if val and val > 0 then
				total = total + val
				count = count + 1
			end
		end
		all_styles = count > 0 and math.floor(total / count) or nil
	end

	if not story and not extras and not complete and not all_styles then
		return nil
	end

	return {
		story = story,
		extras = extras,
		complete = complete,
		all_styles = all_styles,
	}
end

--- Queries HowLongToBeat directly by game title with two-step suffix simplification and match validation.
--- Consumes a display name string and returns a Sortium stream result table ({ data, error, status, retry_after }).
function M.fetch_by_name(display_name)
	local query = matcher.sanitize(display_name)
	if query == "" then
		return { data = nil, error = false, status = 200 }
	end

	local now = os.time()
	if now < cooldown_until then
		return {
			data = nil,
			error = true,
			status = 429,
			retry_after = cooldown_until - now,
			details = "HLTB direct fallback cooling down",
		}
	end

	local items, err = search_with_recovery(query)
	if err then
		logger:warn("[HLTB-Direct] " .. tostring(err.details))
		return {
			data = nil,
			error = true,
			status = err.status or 0,
			retry_after = err.retry_after,
			details = err.details,
		}
	end

	local best_item, best_dist = matcher.pick_best(query, items)
	local matched_query = query

	local simplified = matcher.simplify(query)
	local should_retry = simplified ~= ""
		and simplified ~= query
		and (best_item == nil or matcher.should_retry_simplified(best_dist, #query))

	if should_retry then
		local retry_items, retry_err = search_with_recovery(simplified)
		if retry_err then
			if retry_err.status == 429 or retry_err.status == 503 then
				logger:warn("[HLTB-Direct] " .. tostring(retry_err.details))
				return {
					data = nil,
					error = true,
					status = retry_err.status,
					retry_after = retry_err.retry_after,
					details = retry_err.details,
				}
			end
		else
			local retry_item, retry_dist = matcher.pick_best(simplified, retry_items)
			if retry_item and (best_item == nil or retry_dist < best_dist) then
				best_item = retry_item
				best_dist = retry_dist
				matched_query = simplified
			end
		end
	end

	if not best_item or not matcher.is_acceptable_match(matched_query, best_item.game_name, best_dist) then
		return { data = nil, error = false, status = 200 }
	end

	return { data = normalize_item(best_item), error = false, status = 200 }
end

--- Resets cached HLTB discovery, auth token, and rate-limit cooldown state.
function M.reset_state()
	invalidate_discovery()
	cooldown_until = 0
end

return M
