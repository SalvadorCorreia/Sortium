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
		assert(res.data[2].id == "hltb" and res.data[2].native == false and res.data[2].supportsNonSteam == false)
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

	main.on_unload()
end)

os.execute("rm -rf " .. tmpdir)

if not ok then
	io.stderr:write("FAIL: " .. tostring(err) .. "\n")
	os.exit(1)
end

print(string.format("All %d backend tests passed.", passed))
