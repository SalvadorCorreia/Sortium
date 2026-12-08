-- Self-contained JSON codec for zero-dependency Lua test suites.
local M = {}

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

--- Encodes a Lua value (primitives, arrays, or string-keyed tables) as a JSON string.
function M.encode(v)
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
				out[i] = M.encode(v[i])
			end
			return "[" .. table.concat(out, ",") .. "]"
		end
		for k, val in pairs(v) do
			out[#out + 1] = M.encode(tostring(k)) .. ":" .. M.encode(val)
		end
		return "{" .. table.concat(out, ",") .. "}"
	end
	error("unsupported JSON type: " .. tv)
end

local function codepoint_to_utf8(cp)
	if cp < 0x80 then
		return string.char(cp)
	elseif cp < 0x800 then
		return string.char(0xC0 + math.floor(cp / 0x40), 0x80 + (cp % 0x40))
	end
	return string.char(
		0xE0 + math.floor(cp / 0x1000),
		0x80 + (math.floor(cp / 0x40) % 0x40),
		0x80 + (cp % 0x40)
	)
end

--- Decodes a JSON string into Lua tables and primitives.
function M.decode(s)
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
				if e == "n" then
					out[#out + 1] = "\n"
				elseif e == "r" then
					out[#out + 1] = "\r"
				elseif e == "t" then
					out[#out + 1] = "\t"
				elseif e == "u" then
					local hex = s:sub(i + 1, i + 4)
					local cp = tonumber(hex, 16)
					assert(cp, "invalid unicode escape at index " .. i)
					out[#out + 1] = codepoint_to_utf8(cp)
					i = i + 4
				else
					out[#out + 1] = e
				end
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
			local num = s:match("^-?%d+%.?%d*[eE]?[+-]?%d*", i)
			assert(num and #num > 0, "unexpected token at index " .. i)
			i = i + #num
			return tonumber(num)
		end
	end
	return parse()
end

return M
