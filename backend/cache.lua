local fs = require("fs")
local json = require("json")
local logger = require("logger")
local millennium = require("millennium")
local registry = require("streams.registry")

local M = {}

local NUM_CHUNKS = 100
local INSTALL_PATH = millennium.get_install_path()
local memory_cache = {}

local function is_valid_stream(stream_id)
	return registry.by_id[stream_id] ~= nil
end

local function get_chunk_id(app_id)
	local num = tonumber(app_id)
	return num and (num % NUM_CHUNKS) or 0
end

local function get_chunk_path(stream_id, chunk_id)
	return fs.join(INSTALL_PATH, string.format("cache_%s_chunk_%02d.json", stream_id, chunk_id))
end

local function load_chunk(stream_id, chunk_id)
	local stream_mem = memory_cache[stream_id]
	if not stream_mem then
		stream_mem = {}
		memory_cache[stream_id] = stream_mem
	end
	if stream_mem[chunk_id] then
		return stream_mem[chunk_id]
	end

	local file = io.open(get_chunk_path(stream_id, chunk_id), "r")
	if not file then
		stream_mem[chunk_id] = {}
		return stream_mem[chunk_id]
	end

	local content = file:read("*a")
	file:close()

	local ok, parsed = pcall(json.decode, content)
	if not ok or type(parsed) ~= "table" then
		logger:info("Sortium: Cache chunk file for " .. stream_id .. " (" .. chunk_id .. ") is invalid or missing, resetting.")
		parsed = {}
	end

	stream_mem[chunk_id] = parsed
	return parsed
end

local function save_chunk(stream_id, chunk_id, data)
	local path = get_chunk_path(stream_id, chunk_id)
	local tmp_path = path .. ".tmp"

	local file, err = io.open(tmp_path, "w")
	if not file then
		logger:error("Failed to open cache chunk file for writing: " .. tostring(err))
		return false
	end

	file:write(json.encode(data))
	file:close()

	-- Try atomic POSIX rename first; remove target and retry for Windows compatibility.
	local success, rename_err = os.rename(tmp_path, path)
	if not success then
		os.remove(path)
		success, rename_err = os.rename(tmp_path, path)
	end
	if not success then
		logger:error("Failed to rename temporary cache chunk file: " .. tostring(rename_err))
		return false
	end

	return true
end

--- Retrieves cached data for a batch of AppIDs within a specific stream.
--- Consumes a stream ID and array of AppIDs, and returns a dictionary of parsed JSON entries.
--- Serves from in-memory chunk cache and lazily loads unvisited chunks from disk.
function M.get_batch(stream_id, app_ids)
	if not is_valid_stream(stream_id) then
		return {}
	end

	local chunk_requests = {}
	for _, app_id in ipairs(app_ids) do
		local chunk_id = get_chunk_id(app_id)
		chunk_requests[chunk_id] = chunk_requests[chunk_id] or {}
		table.insert(chunk_requests[chunk_id], tostring(app_id))
	end

	local result = {}
	for chunk_id, ids in pairs(chunk_requests) do
		local chunk_data = load_chunk(stream_id, chunk_id)
		for _, id in ipairs(ids) do
			if chunk_data[id] then
				result[id] = chunk_data[id]
			end
		end
	end

	return result
end

local function has_valid_metric_data(data)
	if type(data) ~= "table" then
		return false
	end
	for _, v in pairs(data) do
		if type(v) == "number" and v > 0 then
			return true
		end
	end
	return false
end

local function merge_entry(existing, incoming)
	if type(existing) ~= "table" or type(incoming) ~= "table" then
		return incoming
	end

	local old_data = existing.data
	if not has_valid_metric_data(old_data) then
		return incoming
	end

	-- Keep previously cached metrics intact if a background refresh errors or returns an empty payload.
	if incoming.error or type(incoming.data) ~= "table" then
		return {
			data = old_data,
			fetchedAt = incoming.fetchedAt or existing.fetchedAt,
			error = false,
		}
	end

	local merged_data = {}
	for k, v in pairs(incoming.data) do
		merged_data[k] = v
	end
	for k, old_val in pairs(old_data) do
		local new_val = merged_data[k]
		if type(old_val) == "number" and old_val > 0 and (type(new_val) ~= "number" or new_val <= 0) then
			merged_data[k] = old_val
		end
	end

	return {
		data = merged_data,
		fetchedAt = incoming.fetchedAt or existing.fetchedAt,
		error = false,
	}
end

--- Persists a batch of updated cache entries to memory and the local filesystem.
--- Consumes a stream ID and a dictionary of new data payloads.
--- Returns true on complete success, performing atomic disk writes to prevent corruption.
function M.save_batch(stream_id, new_data)
	if not is_valid_stream(stream_id) then
		logger:error("Sortium: Invalid stream ID provided to save_batch: " .. tostring(stream_id))
		return false
	end

	local chunk_updates = {}
	for app_id, entry_payload in pairs(new_data) do
		local chunk_id = get_chunk_id(app_id)
		chunk_updates[chunk_id] = chunk_updates[chunk_id] or {}
		chunk_updates[chunk_id][tostring(app_id)] = entry_payload
	end

	local all_success = true
	for chunk_id, updates in pairs(chunk_updates) do
		local chunk_data = load_chunk(stream_id, chunk_id)
		for id, entry_payload in pairs(updates) do
			chunk_data[id] = merge_entry(chunk_data[id], entry_payload)
		end
		if not save_chunk(stream_id, chunk_id, chunk_data) then
			all_success = false
		end
	end

	return all_success
end

--- Deletes all cached data chunks associated with a specific stream in memory and on disk.
--- Consumes a stream ID and returns true if the cleanup was initiated.
--- Modifies the local filesystem by removing up to 100 chunk files and legacy caches.
function M.clear_stream(stream_id)
	if not is_valid_stream(stream_id) then
		logger:error("Sortium: Invalid stream ID provided to clear_stream: " .. tostring(stream_id))
		return false
	end

	memory_cache[stream_id] = nil
	for i = 0, NUM_CHUNKS - 1 do
		os.remove(get_chunk_path(stream_id, i))
	end
	os.remove(fs.join(INSTALL_PATH, "cache_" .. stream_id .. ".json"))

	logger:info("Sortium: Cleared chunked cache for stream " .. stream_id)
	return true
end

return M
