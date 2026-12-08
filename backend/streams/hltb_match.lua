local M = {}

M.RETRY_DISTANCE_RATIO = 0.2
M.RETRY_DISTANCE_MIN = 5
M.MIN_SIMILARITY = 0.65
M.MIN_SUBSTRING_RATIO = 0.6

local SUFFIX_PATTERNS = {
	"%s+%d+[snrt][tdh]%s+[Aa]nniversary%s+[Ee]dition$",
	"%s+[-:]%s*[Aa]nniversary%s+[Ee]dition$",
	"%s+[Aa]nniversary%s+[Ee]dition$",
	"%s+[-:]%s*[Ee]nhanced%s+[Ee]dition$",
	"%s+[Ee]nhanced%s+[Ee]dition$",
	"%s+[-:]%s*[Cc]omplete%s+[Ee]dition$",
	"%s+[Cc]omplete%s+[Ee]dition$",
	"%s+[-:]%s*[Dd]efinitive%s+[Ee]dition$",
	"%s+[Dd]efinitive%s+[Ee]dition$",
	"%s+[-:]%s*[Uu]ltimate%s+[Ee]dition$",
	"%s+[Uu]ltimate%s+[Ee]dition$",
	"%s+[-:]%s*[Ss]pecial%s+[Ee]dition$",
	"%s+[Ss]pecial%s+[Ee]dition$",
	"%s+[-:]%s*[Ll]egacy%s+[Ee]dition$",
	"%s+[Ll]egacy%s+[Ee]dition$",
	"%s+[-:]%s*[Mm]aximum%s+[Ee]dition$",
	"%s+[Mm]aximum%s+[Ee]dition$",
	"%s+[-:]%s*GOTY%s+[Ee]dition$",
	"%s+[-:]%s*GOTY$",
	"%s+GOTY%s+[Ee]dition$",
	"%s+GOTY$",
	"%s+[-:]%s*[Gg]ame%s+of%s+the%s+[Yy]ear%s+[Ee]dition$",
	"%s+[-:]%s*[Gg]ame%s+of%s+the%s+[Yy]ear$",
	"%s+[Gg]ame%s+of%s+the%s+[Yy]ear%s+[Ee]dition$",
	"%s+[Gg]ame%s+of%s+the%s+[Yy]ear$",
	"%s+[-:]%s*[Dd]eluxe%s+[Ee]dition$",
	"%s+[Dd]eluxe%s+[Ee]dition$",
	"%s+[-:]%s*[Pp]remium%s+[Oo]nline%s+[Ee]dition$",
	"%s+[Pp]remium%s+[Oo]nline%s+[Ee]dition$",
	"%s+[-:]%s*[Pp]remium%s+[Ee]dition$",
	"%s+[Pp]remium%s+[Ee]dition$",
	"%s+[Ss]team%s+[Ee]dition$",
	"%s+[-:]%s*[Rr]emastered$",
	"%s+[Rr]emastered$",
	"%s+%([3Dd]+%s*[Rr]emake%)$",
	"%s+[-:]%s*[Rr]emake$",
	"%s+[Rr]emake$",
	"%s+[-:]%s*[Dd]irector'?s?%s+[Cc]ut$",
	"%s+[Dd]irector'?s?%s+[Cc]ut$",
	"%s+[Cc]ollection$",
	"%s+%([Ll]egacy%)$",
	"%s+[-:]%s*[Cc]lassic$",
	"%s+[Cc]lassic$",
	"%s+%(CLASSIC%)$",
	"%s+HD$",
	"%s+[Ee]nhanced$",
	"%s+[-:]%s*[Ss]ingle%s+[Pp]layer$",
	"%s+[Ss]ingle%s+[Pp]layer$",
	"%s+[-:]%s*[Ss]eason%s+%d+$",
	"%s+[Ss]eason%s+%d+$",
	"%s+[Oo]nline$",
	"%s+%([12][09]%d%d%)$",
	"%s*[-:]%s*$",
}

--- Strips trademark/copyright symbols, normalizes smart quotes, and collapses whitespace.
--- Consumes a raw game title string and returns the sanitized string.
function M.sanitize(name)
	if type(name) ~= "string" then
		return ""
	end
	name = name:gsub("™", "")
	name = name:gsub("®", "")
	name = name:gsub("©", "")
	name = name:gsub("\xe2\x80\x98", "'")
	name = name:gsub("\xe2\x80\x99", "'")
	name = name:gsub("%(TM%)", "")
	name = name:gsub("%(R%)", "")
	name = name:gsub("%s+", " ")
	return name:match("^%s*(.-)%s*$") or ""
end

--- Iteratively strips common edition, remaster, and year suffixes for fallback HLTB searches.
--- Consumes a game title string and returns the simplified base title.
function M.simplify(name)
	if type(name) ~= "string" then
		return ""
	end
	name = name:gsub("–", "-")
	name = name:gsub("—", "-")

	-- Loop to peel stacked suffixes such as "Enhanced Edition - Director's Cut".
	local prev
	repeat
		prev = name
		for _, pattern in ipairs(SUFFIX_PATTERNS) do
			name = name:gsub(pattern, "")
		end
	until name == prev

	name = name:gsub("%s+", " ")
	return name:match("^%s*(.-)%s*$") or ""
end

--- Computes the Levenshtein edit distance between two strings.
--- Consumes two strings and returns a non-negative integer edit count.
function M.levenshtein(s1, s2)
	local len1, len2 = #s1, #s2
	if len1 == 0 then
		return len2
	end
	if len2 == 0 then
		return len1
	end

	local prev = {}
	for j = 0, len2 do
		prev[j] = j
	end

	for i = 1, len1 do
		local curr = { [0] = i }
		local c1 = s1:byte(i)
		for j = 1, len2 do
			local cost = (c1 == s2:byte(j)) and 0 or 1
			curr[j] = math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
		end
		prev = curr
	end

	return prev[len2]
end

--- Determines whether a match's edit distance is poor enough to warrant retrying with a simplified title.
--- Consumes the best edit distance and query length, returning a boolean.
function M.should_retry_simplified(distance, query_len)
	local threshold = math.max(M.RETRY_DISTANCE_MIN, math.floor(query_len * M.RETRY_DISTANCE_RATIO))
	return distance > threshold
end

local function is_word_aligned_substring(needle, haystack)
	local padded_h = " " .. haystack .. " "
	local padded_n = " " .. needle .. " "
	return padded_h:find(padded_n, 1, true) ~= nil
end

--- Validates that a matched HLTB title is close enough to the query to avoid non-Steam false positives.
--- Consumes the query title, candidate HLTB title, and Levenshtein distance, returning a boolean.
function M.is_acceptable_match(query, candidate, distance)
	local q = M.sanitize(query):lower()
	local c = M.sanitize(candidate):lower()
	if q == "" or c == "" then
		return false
	end
	if distance == 0 or q == c then
		return true
	end

	local shorter, longer = q, c
	if #shorter > #longer then
		shorter, longer = c, q
	end

	-- Allow multi-word franchise-prefixed titles (e.g. "Ghost Recon Breakpoint" in "Tom Clancy's Ghost Recon Breakpoint")
	-- while rejecting single generic words (e.g. "Discord" in "Discord Times").
	local ratio = #shorter / #longer
	if ratio >= M.MIN_SUBSTRING_RATIO and shorter:find(" ", 1, true) and is_word_aligned_substring(shorter, longer) then
		return true
	end

	local similarity = 1 - (distance / #longer)
	return similarity >= M.MIN_SIMILARITY
end

--- Selects the best candidate from an HLTB search result list for a given query title.
--- Consumes the query string and HLTB result array, returning the best item and its edit distance.
function M.pick_best(query, items)
	if type(items) ~= "table" or #items == 0 then
		return nil, nil
	end

	local norm_query = M.sanitize(query):lower()
	local best_item = nil
	local best_dist = math.huge
	local best_count = -1

	for _, item in ipairs(items) do
		if type(item.game_name) == "string" then
			local norm_name = M.sanitize(item.game_name):lower()
			if norm_name == norm_query then
				return item, 0
			end

			local dist = M.levenshtein(norm_query, norm_name)
			local count = type(item.comp_all_count) == "number" and item.comp_all_count or 0
			if dist < best_dist or (dist == best_dist and count > best_count) then
				best_item = item
				best_dist = dist
				best_count = count
			end
		end
	end

	return best_item, best_dist
end

return M
