local steam = require("streams.steam")
local hltb = require("streams.hltb")
local sh = require("streams.sh")
local calc = require("streams.calc")
local quota = require("streams.quota")

-- The array order dictates the order streams appear in the frontend settings
local registry = {
	steam,
	hltb,
	sh,
	calc,
}

registry.by_id = {}
registry.serialized = {}

for _, stream in ipairs(registry) do
	registry.by_id[stream.id] = stream

	local safe_metrics = {}
	for _, metric in ipairs(stream.metrics) do
		table.insert(safe_metrics, {
			id = metric.id,
			name = metric.name,
			description = metric.description,
			type = metric.type or "time",
			defaultDir = metric.defaultDir or "desc",
			sourceStream = metric.sourceStream,
		})
	end

	local safe_quota = nil
	if type(stream.quota) == "table" then
		safe_quota = {
			requests = stream.quota.requests,
			windowSeconds = stream.quota.windowSeconds,
			burst = stream.quota.burst,
			steadySeconds = quota.steady_interval(stream.quota),
		}
	end

	table.insert(registry.serialized, {
		id = stream.id,
		name = stream.name,
		tag = stream.tag or stream.name,
		description = stream.description,
		detailsLabel = stream.detailsLabel,
		delay = stream.delay or 500,
		quota = safe_quota,
		native = stream.native == true,
		derived = stream.derived == true,
		defaultEnabled = stream.defaultEnabled ~= false,
		supportsNonSteam = stream.supportsNonSteam == true,
		metrics = safe_metrics,
	})
end

return registry
