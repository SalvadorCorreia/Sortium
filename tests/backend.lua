-- Automated backend regression suite for Sortium's Lua modules and IPC surface.

local tmpdir = "/tmp/sortium_backend_test_" .. tostring(os.time()) .. "_" .. tostring(math.random(100000))
assert(os.execute("mkdir -p " .. tmpdir), "failed to create temp test directory")

package.path = "backend/?.lua;tests/?.lua;" .. package.path

local json = require("helpers.json")

-- Millennium runtime mocks
local ready_called = false
local allow_logger_errors = false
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
		rename = os.rename,
		remove = os.remove,
	}
end
package.preload["logger"] = function()
	return {
		info = function() end,
		warn = function() end,
		error = function(_, msg)
			if not allow_logger_errors then
				error("unexpected logger:error: " .. tostring(msg))
			end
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
local quota = require("streams.quota")
local hltb_match = require("streams.hltb.match")
local hltb_direct = require("streams.hltb.direct")

local ok, err = pcall(function()
	run_test("lifecycle hooks call millennium.ready", function()
		main.on_load()
		assert(ready_called, "on_load must call millennium.ready()")
		main.on_frontend_loaded()
	end)

	run_test("stream registry exposes native, derived, defaultEnabled, quota, detailsLabel, and supportsNonSteam metadata", function()
		local res = json.decode(GetAvailableStreams())
		assert(res.success and #res.data == 4)
		assert(res.data[1].id == "steam" and res.data[1].native == true and res.data[1].defaultEnabled == true)
		assert(res.data[2].id == "hltb" and res.data[2].native == false and res.data[2].supportsNonSteam == true)
		assert(res.data[2].detailsLabel == "Show sync & source details")
		assert(type(res.data[2].description) == "string" and #res.data[2].description > 0)
		assert(res.data[2].quota.requests == 180 and res.data[2].quota.windowSeconds == 3600 and res.data[2].quota.burst == 60 and res.data[2].quota.steadySeconds == 30)
		assert(res.data[3].id == "sh" and res.data[3].native == false and res.data[3].supportsNonSteam == false and res.data[3].quota == nil)
		assert(res.data[4].id == "calc" and res.data[4].derived == true and res.data[4].defaultEnabled == false)
		assert(res.data[4].detailsLabel == "Show calculation details")
		assert(res.data[4].metrics[1].sourceStream == "hltb")
		assert(type(res.data[4].metrics[1].description) == "string" and #res.data[4].metrics[1].description > 0)
		assert(registry.by_id["hltb"] ~= nil and registry.by_id["sh"] ~= nil and registry.by_id["calc"] ~= nil)
	end)

	run_test("settings defaults leave sortDirection empty, disable opt-in streams, and persist updates atomically", function()
		local initial = json.decode(GetSettings())
		assert(initial.success)
		assert(initial.data.sortDirection == "")
		assert(initial.data.lastUsedMetric == "")
		assert(initial.data.perCollectionSort == false)
		assert(initial.data.enabledStreams.hltb == true)
		assert(initial.data.enabledStreams.calc == false)
		assert(initial.data.syncSidebarFilter == true)
		assert(initial.data.enableCollectionFiltering == true)
		assert(type(initial.data.collectionSortStates) == "table")
		assert(type(initial.data.collectionFilterRules) == "table")

		local saved = json.decode(SaveSettings(json.encode({
			enabledStreams = { steam = true, hltb = true, sh = false },
			enabledMetrics = initial.data.enabledMetrics,
			sortDirection = "desc",
			lastUsedMetric = "hltb_main",
			perCollectionSort = true,
			collectionSortStates = {
				["uc-backlog"] = { metric = "hltb_main", sortDirection = "asc" },
				["type-games"] = { metric = "", sortDirection = "desc", nativeSortBy = 5 },
			},
			showcaseSortStates = { ["1"] = { metric = "hltb_main", sortDirection = "asc" } },
			syncSidebarFilter = false,
			enableCollectionFiltering = true,
			collectionFilterRules = {
				["uc-short"] = {
					include = { "uc-backlog" },
					exclude = { "uc-done" },
					metrics = { { metric = "hltb_main", op = "lt", value = 10 } },
				},
			},
			softCacheDays = 15,
			hardCacheDays = 60,
			enableLogging = true,
		})))
		assert(saved.success)

		local reloaded = json.decode(GetSettings())
		assert(reloaded.data.sortDirection == "desc")
		assert(reloaded.data.lastUsedMetric == "hltb_main")
		assert(reloaded.data.perCollectionSort == true)
		assert(reloaded.data.syncSidebarFilter == false)
		assert(reloaded.data.enableCollectionFiltering == true)
		assert(reloaded.data.collectionSortStates["uc-backlog"].metric == "hltb_main")
		assert(reloaded.data.collectionSortStates["type-games"].nativeSortBy == 5)
		assert(reloaded.data.showcaseSortStates["1"].sortDirection == "asc")
		assert(reloaded.data.collectionFilterRules["uc-short"].include[1] == "uc-backlog")
		assert(reloaded.data.collectionFilterRules["uc-short"].exclude[1] == "uc-done")
		assert(reloaded.data.collectionFilterRules["uc-short"].metrics[1].metric == "hltb_main")
		assert(reloaded.data.collectionFilterRules["uc-short"].metrics[1].value == 10)
		assert(settings.merge_defaults({ sortDirection = "asc" }).sortDirection == "asc")
		assert(settings.merge_defaults({}).syncSidebarFilter == true)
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
		quota.reset_state({ clear_disk = true })
	end)

	run_test("token-bucket quota enforces 60 burst + 30s steady pacing, persists across restarts, preserves burst on background sync, and survives ClearCache", function()
		local fake_now = 100000
		local cfg = { requests = 180, windowSeconds = 3600, burst = 60 }
		quota.reset_state({ clear_disk = true, clock = function() return fake_now end })

		assert(quota.steady_interval(cfg) == 30)

		-- First 59 interactive requests run in fast burst mode; 60th transitions into steady pacing.
		for i = 1, 59 do
			local lease = quota.consume("hltb", cfg, { delay_ms = 2000 })
			assert(lease.allowed and not lease.deferred and not lease.is_paced and lease.next_delay_ms == 2000, "burst req " .. i)
		end
		local sixtieth = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(sixtieth.allowed and not sixtieth.deferred and sixtieth.is_paced and sixtieth.next_delay_ms == 30000)

		-- 61st immediate request defers without firing HTTP, even across a simulated Steam restart (reload from quota.json).
		quota.reset_state({ clear_disk = false, clock = function() return fake_now end })
		local deferred = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(not deferred.allowed and deferred.deferred and deferred.is_paced and deferred.next_delay_ms == 30000)

		-- ClearCache must never wipe quota.json.
		assert(json.decode(ClearCache()).success)
		quota.reset_state({ clear_disk = false, clock = function() return fake_now end })
		local still_deferred = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(not still_deferred.allowed and still_deferred.deferred)

		-- After 30s, exactly 1 token refills and allows steady progress.
		fake_now = fake_now + 30
		local refilled = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(refilled.allowed and refilled.is_paced and refilled.next_delay_ms == 30000)

		-- Background sync on a full bucket waits 30s so each spent token refills without draining the 60-token interactive burst.
		quota.reset_state({ clear_disk = true, clock = function() return fake_now end })
		local bg1 = quota.consume("hltb", cfg, { delay_ms = 2000, background = true })
		assert(bg1.allowed and bg1.is_paced and bg1.next_delay_ms == 30000)
		fake_now = fake_now + 30
		for i = 1, 59 do
			local burst_after_bg = quota.consume("hltb", cfg, { delay_ms = 2000 })
			assert(burst_after_bg.allowed and not burst_after_bg.is_paced, "interactive burst preserved after bg sync #" .. i)
		end

		-- External 429 empties bucket, defers until Retry-After expires, then grants 1 immediate probe token and enters steady pacing.
		quota.record_rate_limit("hltb", 120)
		local blocked = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(not blocked.allowed and blocked.deferred and blocked.next_delay_ms == 120000)
		fake_now = fake_now + 120
		local probe = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(probe.allowed and probe.is_paced and probe.next_delay_ms == 30000)
		local post_probe = quota.consume("hltb", cfg, { delay_ms = 2000 })
		assert(not post_probe.allowed and post_probe.deferred and post_probe.next_delay_ms == 30000)

		quota.reset_state({ clear_disk = true })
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

	run_test("HLTB routes non-Steam and empty Steam results to honest-UA direct HLTB, cools down on bot challenges, and never falls back on 429", function()
		hltb_direct.reset_state()
		quota.reset_state({ clear_disk = true })
		local calls = {}

		local function make_hltb_mock(search_handler)
			return function(url, opts)
				table.insert(calls, url)
				if url:find("^https://howlongtobeat%.com") then
					assert(opts.user_agent and opts.user_agent:find("^Sortium%-Plugin"), "direct HLTB must send honest Sortium User-Agent")
					assert(opts.headers["User-Agent"] == nil, "direct HLTB must not send duplicate User-Agent headers")
				end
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
							{ game_id = 67987, game_name = "Tom Clancy's Ghost Recon Breakpoint", comp_main = 84600, comp_plus = 199080, comp_100 = 356760, comp_all = 99999, comp_all_count = 356 },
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
		assert(non_steam.result.data.all_styles == 3558, "direct HLTB all_styles must match Augmented Steam's plain average")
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

		-- 4. Direct HLTB 429 does not blind-retry, enforces isolated cooldown, and never pauses Augmented Steam.
		calls = {}
		http_responder = function(url)
			table.insert(calls, url)
			return { status = 429, body = "", headers = { ["Retry-After"] = "120" } }
		end
		local direct_429 = hltb_direct.fetch_by_name("Dispatch")
		assert(direct_429.error and direct_429.status == 429 and direct_429.retry_after == 120 and direct_429.isolated_rate_limit == true)
		assert(#calls == 1, "direct HLTB 429 must not blind-retry")

		local during_cooldown = hltb_direct.fetch_by_name("Dispatch")
		assert(during_cooldown.error and during_cooldown.status == 429 and during_cooldown.isolated_rate_limit == true and #calls == 1, "cooldown must block extra requests")

		-- 5. Fastly Client Challenge triggers isolated discovery cooldown (status=0, non_network=true, no repeated homepage hits, Augmented Steam unaffected).
		hltb_direct.reset_state()
		quota.reset_state({ clear_disk = true })
		calls = {}
		http_responder = function(url)
			table.insert(calls, url)
			if url:find("augmentedsteam") then
				return { status = 200, body = json.encode({ hltb = { story = 180 } }), headers = {} }
			end
			return { status = 200, body = "<html><head><title>Client Challenge</title></head></html>", headers = {} }
		end
		local challenged = hltb_direct.fetch_by_name("Dispatch")
		assert(challenged.error and challenged.status == 0 and challenged.non_network == true and challenged.details:find("challenge"))
		assert(#calls == 1)

		local second_attempt = hltb_direct.fetch_by_name("Alan Wake")
		assert(second_attempt.error and second_attempt.status == 0 and second_attempt.non_network == true and #calls == 1, "discovery cooldown must skip repeated homepage fetches")

		local steam_ok = json.decode(FetchStreamData(json.encode({ stream_id = "hltb", app_id = "400", is_non_steam = false })))
		assert(steam_ok.success and not steam_ok.result.error and steam_ok.result.data.story == 180)

		-- 6. Homepage network outage (status=0, non_network=nil) must NOT trip 30-min discovery cooldown so recovery works immediately once online.
		hltb_direct.reset_state()
		calls = {}
		http_responder = function(url)
			table.insert(calls, url)
			error("simulated dns failure")
		end
		local net_fail = hltb_direct.fetch_by_name("Dispatch")
		assert(net_fail.error and net_fail.status == 0 and net_fail.non_network == nil and #calls == 1)
		local net_retry = hltb_direct.fetch_by_name("Portal")
		assert(net_retry.error and net_retry.status == 0 and net_retry.non_network == nil and #calls == 2, "offline transport errors must not trip 30m discovery cooldown")

		-- 7. Changed HLTB HTML (missing endpoint pair) marks non_network=true and trips discovery cooldown so queue does not loop offline forever.
		hltb_direct.reset_state()
		calls = {}
		http_responder = function(url)
			table.insert(calls, url)
			return { status = 200, body = "<html><body>no scripts</body></html>", headers = {} }
		end
		local html_changed = hltb_direct.fetch_by_name("Dispatch")
		assert(html_changed.error and html_changed.status == 0 and html_changed.non_network == true and #calls == 1)
		local html_cooled = hltb_direct.fetch_by_name("Portal")
		assert(html_cooled.error and html_cooled.status == 0 and html_cooled.non_network == true and #calls == 1)

		hltb_direct.reset_state()
		quota.reset_state({ clear_disk = true })
	end)

	run_test("IPC endpoints reject non-object JSON payloads cleanly without throwing", function()
		allow_logger_errors = true
		for _, bad_json in ipairs({ "null", "123", '"hello"' }) do
			assert(not json.decode(GetCacheBatch(bad_json)).success)
			assert(not json.decode(AppendToCache(bad_json)).success)
			assert(not json.decode(FetchStreamData(bad_json)).success)
			assert(not json.decode(SaveSettings(bad_json)).success)
		end
		allow_logger_errors = false
	end)

	main.on_unload()
end)

os.execute("rm -rf " .. tmpdir)

if not ok then
	io.stderr:write("FAIL: " .. tostring(err) .. "\n")
	os.exit(1)
end

print(string.format("All %d backend tests passed.", passed))
