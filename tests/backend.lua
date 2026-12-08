-- Automated backend regression suite for Sortium's Lua modules and IPC surface.

local tmpdir = "/tmp/sortium_backend_test_" .. tostring(os.time()) .. "_" .. tostring(math.random(100000))
assert(os.execute("mkdir -p " .. tmpdir), "failed to create temp test directory")

package.path = "backend/?.lua;" .. package.path

-- Self-contained JSON codec so tests run with stock Lua without luarocks/dkjson.
local json = {}

local function is_array(t)
	local n = 0
	for k in pairs(t) do
		if type(k) ~= "number" or k <= 0 or math.floor(k) ~= k then
			return false
		end
		if k > n then
			n = k
		end
	end
	return n > 0 and n == #t
end

function json.encode(v)
	local tv = type(v)
	if v == nil then
		return "null"
	elseif tv == "boolean" then
		return v and "true" or "false"
	elseif tv == "number" then
		return tostring(v)
	elseif tv == "string" then
		return string.format("%q", v):gsub("\\\n", "\\n")
	elseif tv == "table" then
		local out = {}
		if is_array(v) then
			for i = 1, #v do
				out[i] = json.encode(v[i])
			end
			return "[" .. table.concat(out, ",") .. "]"
		end
		for k, val in pairs(v) do
			out[#out + 1] = json.encode(tostring(k)) .. ":" .. json.encode(val)
		end
		return "{" .. table.concat(out, ",") .. "}"
	end
	error("unsupported JSON type: " .. tv)
end

function json.decode(s)
	local i = 1
	local function skip()
		i = s:find("[^ \t\r\n]", i) or (#s + 1)
	end
	local parse
	local function parse_str()
		i = i + 1
		local out = {}
		while i <= #s do
			local c = s:sub(i, i)
			if c == '"' then
				i = i + 1
				return table.concat(out)
			end
			if c == "\\" then
				i = i + 1
				local e = s:sub(i, i)
				out[#out + 1] = (e == "n" and "\n") or (e == "t" and "\t") or e
			else
				out[#out + 1] = c
			end
			i = i + 1
		end
		error("unterminated JSON string")
	end
	parse = function()
		skip()
		local c = s:sub(i, i)
		if c == '"' then
			return parse_str()
		elseif c == "{" then
			i = i + 1
			local obj = {}
			skip()
			if s:sub(i, i) == "}" then
				i = i + 1
				return obj
			end
			while true do
				skip()
				local k = parse_str()
				skip()
				assert(s:sub(i, i) == ":", "expected ':' in object")
				i = i + 1
				obj[k] = parse()
				skip()
				local sep = s:sub(i, i)
				i = i + 1
				if sep == "}" then
					return obj
				end
				assert(sep == ",", "expected ',' in object")
			end
		elseif c == "[" then
			i = i + 1
			local arr = {}
			skip()
			if s:sub(i, i) == "]" then
				i = i + 1
				return arr
			end
			while true do
				arr[#arr + 1] = parse()
				skip()
				local sep = s:sub(i, i)
				i = i + 1
				if sep == "]" then
					return arr
				end
				assert(sep == ",", "expected ',' in array")
			end
		elseif s:sub(i, i + 3) == "true" then
			i = i + 4
			return true
		elseif s:sub(i, i + 4) == "false" then
			i = i + 5
			return false
		elseif s:sub(i, i + 3) == "null" then
			i = i + 4
			return nil
		else
			local num = s:match("^-?%d+%.?%d*", i)
			assert(num, "unexpected token at index " .. i)
			i = i + #num
			return tonumber(num)
		end
	end
	return parse()
end

-- Millennium runtime mocks
local ready_called = false
local http_responder = function()
	return { status = 404, body = "", headers = {} }
end

package.preload["json"] = function()
	return json
end
package.preload["fs"] = function()
	return {
		join = function(a, b)
			return a .. "/" .. b
		end,
	}
end
package.preload["logger"] = function()
	return {
		info = function() end,
		warn = function() end,
		error = function(_, msg)
			error("unexpected logger:error: " .. tostring(msg))
		end,
	}
end
package.preload["millennium"] = function()
	return {
		get_install_path = function()
			return tmpdir
		end,
		version = function()
			return "3.6.3"
		end,
		ready = function()
			ready_called = true
		end,
	}
end
package.preload["http"] = function()
	return {
		request = function(url, opts)
			return http_responder(url, opts)
		end,
	}
end

local passed = 0
local function run_test(name, fn)
	fn()
	passed = passed + 1
	print("ok - " .. name)
end

local main = require("main")
local cache = require("cache")
local settings = require("settings")
local registry = require("streams.registry")
local hltb_match = require("streams.hltb_match")
local hltb_direct = require("streams.hltb_direct")

local ok, err = pcall(function()
	run_test("lifecycle hooks call millennium.ready", function()
		main.on_load()
		assert(ready_called, "on_load must call millennium.ready()")
		main.on_frontend_loaded()
	end)

	run_test("stream registry exposes native and supportsNonSteam metadata", function()
		local res = json.decode(GetAvailableStreams())
		assert(res.success and #res.data == 3)
		assert(res.data[1].id == "steam" and res.data[1].native == true)
		assert(res.data[2].id == "hltb" and res.data[2].native == false and res.data[2].supportsNonSteam == true)
		assert(res.data[3].id == "sh" and res.data[3].native == false and res.data[3].supportsNonSteam == false)
		assert(registry.by_id["hltb"] ~= nil and registry.by_id["sh"] ~= nil)
	end)

	run_test("settings defaults leave sortDirection empty and persist updates atomically", function()
		local initial = json.decode(GetSettings())
		assert(initial.success)
		assert(initial.data.sortDirection == "")
		assert(initial.data.lastUsedMetric == "")

		local saved = json.decode(SaveSettings(json.encode({
			enabledStreams = { steam = true, hltb = true, sh = false },
			enabledMetrics = initial.data.enabledMetrics,
			sortDirection = "desc",
			lastUsedMetric = "hltb_main",
			showcaseSortStates = { ["1"] = { metric = "hltb_main", sortDirection = "asc" } },
			softCacheDays = 15,
			hardCacheDays = 60,
			enableLogging = true,
		})))
		assert(saved.success)

		local reloaded = json.decode(GetSettings())
		assert(reloaded.data.sortDirection == "desc")
		assert(reloaded.data.lastUsedMetric == "hltb_main")
		assert(reloaded.data.showcaseSortStates["1"].sortDirection == "asc")
		assert(settings.merge_defaults({ sortDirection = "asc" }).sortDirection == "asc")
	end)

	run_test("HLTB stream computes all_styles average for full, partial, and empty payloads", function()
		http_responder = function(url, opts)
			assert(url == "https://api.augmentedsteam.com/app/440/v2")
			assert(opts.user_agent == "Sortium-Plugin")
			return { status = 200, body = json.encode({ hltb = { story = 600, extras = 900, complete = 1500 } }), headers = {} }
		end
		local full = json.decode(FetchStreamData(json.encode({ stream_id = "hltb", app_id = "440" })))
		assert(full.success and not full.result.error and full.result.data.all_styles == 1000)

		http_responder = function()
			return { status = 200, body = json.encode({ hltb = { story = 600, extras = 0 } }), headers = {} }
		end
		local partial = json.decode(FetchStreamData(json.encode({ stream_id = "hltb", app_id = "440" })))
		assert(partial.success and not partial.result.error and partial.result.data.all_styles == 600)

		http_responder = function()
			return { status = 200, body = json.encode({}), headers = {} }
		end
		local empty = json.decode(FetchStreamData(json.encode({ stream_id = "hltb", app_id = "440" })))
		assert(empty.success and not empty.result.error and empty.result.data == nil)
	end)

	run_test("SteamHunters stream parses metrics and HTTP helper forwards 429 Retry-After", function()
		http_responder = function(url)
			assert(url == "https://steamhunters.com/api/apps/620")
			return {
				status = 200,
				body = json.encode({
					medianCompletionTime = 500,
					fastestCompletionTime = 200,
					points = 1234,
					steamDbRating = 91.5,
					achievementCount = 42,
				}),
				headers = {},
			}
		end
		local sh = json.decode(FetchStreamData(json.encode({ stream_id = "sh", app_id = "620" })))
		assert(sh.success and not sh.result.error)
		assert(sh.result.data.median == 500 and sh.result.data.achievements == 42)

		http_responder = function()
			return { status = 429, body = "", headers = { ["Retry-After"] = "180" } }
		end
		local limited = json.decode(FetchStreamData(json.encode({ stream_id = "hltb", app_id = "620" })))
		assert(limited.success and limited.result.error)
		assert(limited.result.status == 429 and limited.result.retry_after == 180)
	end)

	run_test("cache merges non-destructively across errors and partial refreshes without stream coupling", function()
		assert(json.decode(AppendToCache(json.encode({
			stream_id = "hltb",
			new_data = {
				["440"] = { data = { story = 600, extras = 900, complete = 1500, all_styles = 1000 }, fetchedAt = 1000, error = false },
			},
		}))).success)

		-- Transient error must preserve prior data and advance fetchedAt.
		assert(json.decode(AppendToCache(json.encode({
			stream_id = "hltb",
			new_data = { ["440"] = { data = nil, fetchedAt = 2000, error = true } },
		}))).success)
		local after_err = json.decode(GetCacheBatch(json.encode({ stream_id = "hltb", app_ids = { "440" } })))
		assert(after_err.data["440"].error == false)
		assert(after_err.data["440"].fetchedAt == 2000)
		assert(after_err.data["440"].data.story == 600 and after_err.data["440"].data.complete == 1500)

		-- Partial update preserves positive fields when incoming has 0 or nil.
		assert(cache.save_batch("sh", {
			["620"] = { data = { median = 300, fastest = 120, points = 500 }, fetchedAt = 1000, error = false },
		}))
		assert(cache.save_batch("sh", {
			["620"] = { data = { median = 320, fastest = 0 }, fetchedAt = 2000, error = false },
		}))
		local sh_merged = cache.get_batch("sh", { "620" })["620"]
		assert(sh_merged.data.median == 320 and sh_merged.data.fastest == 120 and sh_merged.data.points == 500)
		assert(sh_merged.data.all_styles == nil)

		assert(json.decode(ClearCache()).success)
		local cleared = json.decode(GetCacheBatch(json.encode({ stream_id = "hltb", app_ids = { "440" } })))
		assert(cleared.data["440"] == nil)
	end)

	run_test("hltb_match sanitizes, simplifies edition suffixes, and rejects non-Steam false positives", function()
		assert(hltb_match.sanitize("Alan Wake™ Remastered®") == "Alan Wake Remastered")
		assert(hltb_match.sanitize("Tom Clancy\xe2\x80\x99s Ghost Recon") == "Tom Clancy's Ghost Recon")
		assert(hltb_match.simplify("Life is Strange Remastered") == "Life is Strange")
		assert(hltb_match.simplify("Death Stranding - Director's Cut (2022)") == "Death Stranding")
		assert(hltb_match.simplify("Baldur's Gate: Enhanced Edition - GOTY") == "Baldur's Gate")

		assert(hltb_match.is_acceptable_match("Dispatch", "Dispatch", 0) == true)
		assert(hltb_match.is_acceptable_match("Ghost Recon Breakpoint", "Tom Clancy's Ghost Recon Breakpoint", 13) == true)
		assert(hltb_match.is_acceptable_match("Discord", "Discord Times", 6) == false)
		assert(hltb_match.is_acceptable_match("My Custom Tool", "Custom Maid 3D", 10) == false)
	end)

	run_test("HLTB Option A routes non-Steam and empty Steam results to direct HLTB, never on 429", function()
		hltb_direct.reset_state()
		local calls = {}

		local function make_hltb_mock(search_handler)
			return function(url, opts)
				table.insert(calls, url)
				if url == "https://howlongtobeat.com/" then
					return {
						status = 200,
						body = '<script src="/_next/static/abc123/_buildManifest.js"></script>',
						headers = {},
					}
				elseif url == "https://howlongtobeat.com/_next/static/abc123/_buildManifest.js" then
					return {
						status = 200,
						body = '"/api/search/site","/api/search/site/init"',
						headers = {},
					}
				elseif url:find("^https://howlongtobeat%.com/api/search/site/init") then
					return {
						status = 200,
						body = json.encode({ token = "tok123", hpKey = "hp", hpVal = "val" }),
						headers = {},
					}
				elseif url == "https://howlongtobeat.com/api/search/site" then
					local req_body = json.decode(opts.data)
					assert(opts.headers["x-auth-token"] == "tok123")
					assert(opts.headers["x-hp-key"] == "hp" and req_body.hp == "val")
					return search_handler(table.concat(req_body.searchTerms, " "))
				end
				return { status = 404, body = "", headers = {} }
			end
		end

		-- 1. Non-Steam game skips Augmented Steam completely and matches via direct HLTB.
		local hltb_handler = make_hltb_mock(function(q)
			if q == "Ghost Recon Breakpoint" then
				return {
					status = 200,
					body = json.encode({
						data = {
							{ game_id = 67987, game_name = "Tom Clancy's Ghost Recon Breakpoint", comp_main = 84600, comp_plus = 199080, comp_100 = 356760, comp_all_count = 356 },
						},
					}),
					headers = {},
				}
			end
			return { status = 200, body = json.encode({ data = {} }), headers = {} }
		end)
		http_responder = hltb_handler

		local non_steam = json.decode(FetchStreamData(json.encode({
			stream_id = "hltb",
			app_id = "3500000001",
			display_name = "Ghost Recon Breakpoint",
			is_non_steam = true,
		})))
		assert(non_steam.success and not non_steam.result.error)
		assert(non_steam.result.data.story == 1410 and non_steam.result.data.extras == 3318)
		for _, u in ipairs(calls) do
			assert(not u:find("augmentedsteam"), "non-Steam shortcut must never hit Augmented Steam")
		end

		-- 2. Steam game with empty Augmented Steam response falls back and retries simplified title.
		calls = {}
		local base_mock = make_hltb_mock(function(q)
			if q == "Life is Strange Remastered" then
				return {
					status = 200,
					body = json.encode({
						data = {
							{ game_id = 102159, game_name = "Life is Strange Remastered Collection", comp_main = 73080, comp_plus = 84240, comp_100 = 94680, comp_all_count = 110 },
						},
					}),
					headers = {},
				}
			elseif q == "Life is Strange" then
				return {
					status = 200,
					body = json.encode({
						data = {
							{ game_id = 21702, game_name = "Life Is Strange", comp_main = 50760, comp_plus = 59040, comp_100 = 66600, comp_all_count = 6028 },
						},
					}),
					headers = {},
				}
			end
			return { status = 200, body = json.encode({ data = {} }), headers = {} }
		end)
		http_responder = function(url, opts)
			if url:find("augmentedsteam") then
				table.insert(calls, url)
				return { status = 200, body = json.encode({}), headers = {} }
			end
			return base_mock(url, opts)
		end

		local lis = json.decode(FetchStreamData(json.encode({
			stream_id = "hltb",
			app_id = "1265920",
			display_name = "Life is Strange Remastered",
			is_non_steam = false,
		})))
		assert(lis.success and not lis.result.error)
		assert(lis.result.data.story == 846, "simplified retry should resolve Life Is Strange (846 mins)")

		-- 3. Augmented Steam 429 must NEVER fall back to direct HLTB.
		calls = {}
		http_responder = function(url)
			table.insert(calls, url)
			return { status = 429, body = "", headers = { ["Retry-After"] = "240" } }
		end
		local rate_limited = json.decode(FetchStreamData(json.encode({
			stream_id = "hltb",
			app_id = "1265920",
			display_name = "Life is Strange Remastered",
			is_non_steam = false,
		})))
		assert(rate_limited.success and rate_limited.result.error and rate_limited.result.status == 429)
		assert(#calls == 1 and calls[1]:find("augmentedsteam"), "429 from Augmented Steam must not trigger HLTB fallback")

		-- 4. Direct HLTB 429 does not blind-retry and enforces cooldown.
		calls = {}
		http_responder = function(url)
			table.insert(calls, url)
			return { status = 429, body = "", headers = { ["Retry-After"] = "120" } }
		end
		local direct_429 = hltb_direct.fetch_by_name("Dispatch")
		assert(direct_429.error and direct_429.status == 429 and direct_429.retry_after == 120)
		assert(#calls == 1, "direct HLTB 429 must not blind-retry")

		local during_cooldown = hltb_direct.fetch_by_name("Dispatch")
		assert(during_cooldown.error and during_cooldown.status == 429 and #calls == 1, "cooldown must block extra requests")
		hltb_direct.reset_state()
	end)

	main.on_unload()
end)

os.execute("rm -rf " .. tmpdir)

if not ok then
	io.stderr:write("FAIL: " .. tostring(err) .. "\n")
	os.exit(1)
end

print(string.format("All %d backend tests passed.", passed))
