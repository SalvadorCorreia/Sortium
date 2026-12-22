-- Live endpoint health check for Sortium's Hybrid HLTB stream (Augmented Steam + direct HLTB fallback).
-- Intended for manual checks and scheduled CI monitoring, not offline unit tests.

package.path = "backend/?.lua;tests/?.lua;" .. package.path

local json = require("helpers.json")
local tmpdir = "/tmp/sortium_hltb_live_" .. tostring(os.time()) .. "_" .. tostring(math.random(100000))
assert(os.execute("mkdir -p " .. tmpdir), "failed to create temp directory")

local function shell_quote(s)
	return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local req_counter = 0
local function curl_request(url, opts)
	opts = opts or {}
	req_counter = req_counter + 1
	local hdr_file = tmpdir .. "/hdr_" .. req_counter
	local body_file = tmpdir .. "/body_" .. req_counter
	local data_file = tmpdir .. "/data_" .. req_counter

	local parts = {
		"curl -sS -L",
		"-m " .. tostring(math.ceil((opts.timeout or 10000) / 1000)),
		"-X " .. shell_quote(opts.method or "GET"),
		"-D " .. shell_quote(hdr_file),
		"-o " .. shell_quote(body_file),
		"-w '%{http_code}'",
	}

	if opts.user_agent then
		parts[#parts + 1] = "-A " .. shell_quote(opts.user_agent)
	end
	for k, v in pairs(opts.headers or {}) do
		parts[#parts + 1] = "-H " .. shell_quote(tostring(k) .. ": " .. tostring(v))
	end
	if opts.data ~= nil then
		local f = assert(io.open(data_file, "wb"))
		f:write(opts.data)
		f:close()
		parts[#parts + 1] = "--data-binary @" .. shell_quote(data_file)
	end
	parts[#parts + 1] = shell_quote(url)

	local pipe = assert(io.popen(table.concat(parts, " "), "r"))
	local status_str = pipe:read("*a")
	pipe:close()

	local body = ""
	local bf = io.open(body_file, "rb")
	if bf then
		body = bf:read("*a") or ""
		bf:close()
	end

	local headers = {}
	local hf = io.open(hdr_file, "rb")
	if hf then
		for line in hf:lines() do
			local k, v = line:match("^([^:]+):%s*(.-)%s*$")
			if k and v then
				headers[k] = v
			end
		end
		hf:close()
	end

	return {
		status = tonumber(status_str) or 0,
		body = body,
		headers = headers,
	}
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
package.preload["millennium"] = function()
	return {
		get_install_path = function()
			return tmpdir
		end,
	}
end
package.preload["http"] = function()
	return { request = curl_request }
end
package.preload["logger"] = function()
	return {
		info = function(_, msg)
			print("[INFO] " .. tostring(msg))
		end,
		warn = function(_, msg)
			io.stderr:write("[WARN] " .. tostring(msg) .. "\n")
		end,
		error = function(_, msg)
			io.stderr:write("[ERROR] " .. tostring(msg) .. "\n")
		end,
	}
end

local hltb = require("streams.hltb")

local ok, err = pcall(function()
	local portal = hltb.fetch("400", { display_name = "Portal", is_non_steam = false })
	assert(not portal.error and portal.data and portal.data.story and portal.data.story > 0, "Augmented Steam lookup failed for Portal (400)")
	print(string.format("ok - Augmented Steam primary: Portal story=%d mins", portal.data.story))

	local direct_fallback = hltb.fetch("2592160", { display_name = "Dispatch", is_non_steam = false })
	assert(not direct_fallback.error and direct_fallback.data and direct_fallback.data.story and direct_fallback.data.story > 0, "Direct HLTB fallback failed for Dispatch (2592160)")
	print(string.format("ok - Direct HLTB Steam fallback: Dispatch story=%d mins", direct_fallback.data.story))

	local non_steam = hltb.fetch("3500000001", { display_name = "Alan Wake Remastered", is_non_steam = true })
	assert(not non_steam.error and non_steam.data and non_steam.data.story and non_steam.data.story > 0, "Direct HLTB non-Steam lookup failed for Alan Wake Remastered")
	print(string.format("ok - Direct HLTB non-Steam shortcut: Alan Wake Remastered story=%d mins", non_steam.data.story))

	local noise = hltb.fetch("3500000002", { display_name = "Discord", is_non_steam = true })
	assert(not noise.error and noise.data == nil, "Non-game shortcut 'Discord' should be rejected")
	print("ok - Non-game shortcut rejection: Discord -> nil")
end)

os.execute("rm -rf " .. tmpdir)

if not ok then
	io.stderr:write("FAIL: " .. tostring(err) .. "\n")
	os.exit(1)
end

print("All live HLTB endpoint checks passed.")
