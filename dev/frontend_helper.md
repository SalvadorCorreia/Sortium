# Steam ESM & Millennium DevTools Helper Functions

This document contains JavaScript helper functions intended to be executed in the `SharedJSContext` DevTools console (`http://localhost:8080/json`). They inspect Steam's ESM chunks and CSS class maps via `window.MILLENNIUM_API`.

> [!NOTE]
> Steam migrated from Webpack (`window.webpackChunksteamui`) to ES module chunks loaded through Millennium's module registry (`window.MILLENNIUM_API.modules` and `window.MILLENNIUM_API.classMapList`). All helpers below scan `MILLENNIUM_API` directly.

---

### Helper: `_getSteamModules` (Shared Prelude)

Paste this once in the console before using the scanners below (or inline it):

```javascript
window._getSteamModules = function(includeClassMaps = true) {
    const api = window.MILLENNIUM_API;
    if (!api) {
        throw new Error('[Scanner] window.MILLENNIUM_API not found. Make sure you are attached to SharedJSContext.');
    }

    const seen = new Set();
    const list = [];
    const add = (label, mod) => {
        if (!mod || (typeof mod !== 'object' && typeof mod !== 'function') || seen.has(mod)) return;
        seen.add(mod);
        list.push({ label, mod });
    };

    if (includeClassMaps && Array.isArray(api.classMapList)) {
        api.classMapList.forEach((m, i) => add(`classMap[${i}]`, m));
    }
    if (api.modules instanceof Map) {
        for (const [name, mod] of api.modules.entries()) {
            add(name, mod);
        }
    }
    return list;
};
```

---

### FindSteamHash

Searches Steam CSS class maps and module exports for specific exported class hash values.

*   **Input:** One or more strings (or arrays of strings) representing target hashes.
*   **Output:** An object mapping each target hash to an array of matching module data.
*   **Notes:** Automatically formats and prints a copy-paste summary in the developer console.

```javascript
window.FindSteamHash = function(...targetHashes) {
    const hashesToFind = targetHashes
        .flat()
        .flatMap(arg => typeof arg === 'string' ? arg.split(/\s+/) : arg)
        .filter(hash => hash && hash.trim() !== '');

    const foundMatches = {};
    hashesToFind.forEach(hash => { foundMatches[hash] = []; });

    for (const { label, mod } of window._getSteamModules(true)) {
        for (const propName of Object.keys(mod)) {
            let value;
            try { value = mod[propName]; } catch { continue; }

            if (typeof value === 'string' && hashesToFind.includes(value)) {
                foundMatches[value].push({
                    source: label,
                    module: mod,
                    readableName: propName
                });
            }
        }
    }

    let summaryText = '';

    hashesToFind.forEach(hash => {
        const matches = foundMatches[hash];
        if (matches.length > 0) {
            console.log(`%c[Scanner] Found ${matches.length} match(es) for hash '${hash}':`, 'color: #00ffff; font-weight: bold;');
            matches.forEach(match => {
                console.log(`-> Readable Name: %c${match.readableName}%c (${match.source})`, 'color: #ffff00; font-weight: bold;', 'color: gray;', '\nFull Module:', match.module);
            });

            const names = [...new Set(matches.map(m => m.readableName))].join(', ');
            summaryText += `"${names}": "${hash}",\n`;
        } else {
            console.error(`[Scanner] Could not find any module exporting the hash '${hash}'.`);
            summaryText += `"UNKNOWN": "${hash}",\n`;
        }
    });

    console.log('%c--- COPY/PASTE SUMMARY ---', 'color: #00ff00; font-weight: bold; font-size: 14px;');
    console.log(`{\n${summaryText.trim()}\n}`);

    return foundMatches;
};
```

---

### FindSteamClass

Searches Steam CSS class maps and ESM modules for specific class or property names.

*   **Input:** One or more strings (or arrays of strings) representing target property names.
*   **Output:** An object mapping target properties to an array of matching module data and their corresponding hashes.
*   **Notes:** Useful for finding CSS class hashes and verifying `findModule` predicates in live Steam.

```javascript
window.FindSteamClass = function(...targetProperties) {
    const propsToFind = targetProperties
        .flat()
        .flatMap(arg => typeof arg === 'string' ? arg.split(/\s+/) : arg)
        .filter(prop => prop && prop.trim() !== '');

    const foundMatches = {};
    propsToFind.forEach(prop => { foundMatches[prop] = []; });

    for (const { label, mod } of window._getSteamModules(true)) {
        propsToFind.forEach(prop => {
            let value;
            try { value = mod[prop]; } catch { return; }
            if (value !== undefined) {
                foundMatches[prop].push({
                    source: label,
                    hash: value,
                    module: mod
                });
            }
        });
    }

    let summaryText = '';

    propsToFind.forEach(prop => {
        const matches = foundMatches[prop];
        if (matches.length > 0) {
            console.log(`%c[Scanner] Found ${matches.length} module(s) containing '${prop}':`, 'color: #00ff00; font-weight: bold;');
            matches.forEach((match, index) => {
                console.log(`%c-> Match ${index + 1}: Hash = ${match.hash}%c (${match.source})`, 'color: #ffff00; font-weight: bold;', 'color: gray;', '\nFull Module:', match.module);
            });

            const hashes = matches.map(m => m.hash).join(', ');
            summaryText += `"${prop}": "${hashes}",\n`;
        } else {
            console.error(`[Scanner] Could not find any module containing '${prop}'. Are you sure the UI element is currently loaded?`);
            summaryText += `"${prop}": "NOT_FOUND",\n`;
        }
    });

    console.log('%c--- COPY/PASTE SUMMARY ---', 'color: #00ff00; font-weight: bold; font-size: 14px;');
    console.log(`{\n${summaryText.trim()}\n}`);

    return foundMatches;
};
```

---

### OptimizeModuleQueries

Analyzes Steam CSS class maps containing target hashes and generates minimal unique `findModule` predicates.

*   **Input:** One or more strings (or arrays of strings) representing target CSS hashes.
*   **Output:** Prints optimal `findModule` query strings to the console (returns `undefined`).
*   **Notes:** Calculates globally unique keys or key pairs across `MILLENNIUM_API.classMapList` so plugins never hardcode minified CSS hashes.

```javascript
window.OptimizeModuleQueries = function(...targetHashes) {
    const hashesToFind = targetHashes
        .flat()
        .flatMap(arg => typeof arg === 'string' ? arg.split(/\s+/) : arg)
        .filter(hash => hash && hash.trim() !== '');

    const allModules = window.MILLENNIUM_API?.classMapList || [];
    const propFrequency = {};
    const requiredModules = new Map();

    allModules.forEach(mod => {
        if (!mod || typeof mod !== 'object') return;
        const keys = Object.keys(mod);
        keys.forEach(propName => {
            propFrequency[propName] = (propFrequency[propName] || 0) + 1;
        });

        const providedHashes = [];
        for (const propName of keys) {
            if (hashesToFind.includes(mod[propName])) {
                providedHashes.push({ hash: mod[propName], prop: propName });
            }
        }
        if (providedHashes.length > 0) {
            requiredModules.set(mod, { provided: providedHashes, allKeys: keys });
        }
    });

    console.log(`%c[Optimizer] Found ${requiredModules.size} class map(s) covering the requested hashes.`, 'color: #00ffff; font-weight: bold;');

    let moduleIndex = 1;
    requiredModules.forEach((data) => {
        console.log(`%c--- Class Map ${moduleIndex} ---`, 'color: #00ff00; font-weight: bold;');
        const coverage = data.provided.map(item => item.prop).join(', ');
        console.log(`Provides properties: [${coverage}]`);

        const uniqueKeys = data.allKeys.filter(key => propFrequency[key] === 1);

        if (uniqueKeys.length > 0) {
            const targetUnique = uniqueKeys.find(key => data.provided.some(p => p.prop === key));
            const selectedKey = targetUnique || uniqueKeys[0];
            console.log(`%cOptimal Query (Unique Key): %cfindModule(m => m.${selectedKey})`, 'color: #ffff00; font-weight: bold;', 'color: white;');
        } else {
            let foundPair = false;
            for (let i = 0; i < data.allKeys.length && !foundPair; i++) {
                for (let j = i + 1; j < data.allKeys.length && !foundPair; j++) {
                    const key1 = data.allKeys[i];
                    const key2 = data.allKeys[j];
                    let pairCount = 0;
                    for (const m of allModules) {
                        if (m?.[key1] !== undefined && m?.[key2] !== undefined) pairCount++;
                        if (pairCount > 1) break;
                    }
                    if (pairCount === 1) {
                        console.log(`%cOptimal Query (Key Pair): %cfindModule(m => m.${key1} && m.${key2})`, 'color: #ffff00; font-weight: bold;', 'color: white;');
                        foundPair = true;
                    }
                }
            }
            if (!foundPair) {
                console.log('%cOptimal Query: %cRequires 3+ keys (Manual inspection needed)', 'color: red; font-weight: bold;', 'color: white;');
            }
        }
        moduleIndex++;
    });
};
```

---

### FindSteamMethods

Searches Steam ESM chunk exports, class prototypes, and `__millennium_internal_*` hooks for specific method or symbol keywords.

*   **Input:** One or more strings (or arrays of strings) representing target keywords.
*   **Output:** An object mapping target keywords to an array of matching function/component references and chunk metadata.
*   **Notes:** Case-insensitive search across top-level exports, class `.prototype` methods, and object properties.

```javascript
window.FindSteamMethods = function(...targetKeywords) {
    const keywordsToFind = targetKeywords
        .flat()
        .flatMap(arg => typeof arg === 'string' ? arg.split(/\s+/) : arg)
        .filter(kw => kw && kw.trim() !== '')
        .map(kw => kw.toLowerCase());

    const foundMatches = {};
    keywordsToFind.forEach(kw => { foundMatches[kw] = []; });

    const checkAndAdd = (name, targetFunc, source, parentModule) => {
        if (typeof targetFunc !== 'function') return;
        const funcNameLower = (targetFunc.name || '').toLowerCase();
        const propNameLower = (name || '').toLowerCase();

        keywordsToFind.forEach(kw => {
            if (funcNameLower.includes(kw) || propNameLower.includes(kw)) {
                if (!foundMatches[kw].some(m => m.func === targetFunc)) {
                    foundMatches[kw].push({
                        source,
                        module: parentModule,
                        propName: name,
                        funcName: targetFunc.name || '(anonymous)',
                        func: targetFunc
                    });
                }
            }
        });
    };

    for (const { label, mod } of window._getSteamModules(false)) {
        for (const propName of Object.keys(mod)) {
            let value;
            try { value = mod[propName]; } catch { continue; }

            checkAndAdd(propName, value, label, mod);

            if (typeof value === 'function' && value.prototype) {
                try {
                    for (const protoKey of Object.getOwnPropertyNames(value.prototype)) {
                        if (protoKey === 'constructor' || protoKey.startsWith('__')) continue;
                        const desc = Object.getOwnPropertyDescriptor(value.prototype, protoKey);
                        const fn = desc && (typeof desc.value === 'function' ? desc.value : desc.get);
                        if (typeof fn === 'function') {
                            checkAndAdd(`${propName}.prototype.${protoKey}`, fn, label, mod);
                        }
                    }
                } catch {}
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                try {
                    const proto = Object.getPrototypeOf(value);
                    const source = proto && proto !== Object.prototype ? proto : value;
                    for (const subProp of Object.getOwnPropertyNames(source)) {
                        if (subProp === 'constructor' || subProp.startsWith('__')) continue;
                        const desc = Object.getOwnPropertyDescriptor(source, subProp);
                        if (desc && typeof desc.value === 'function') {
                            checkAndAdd(`${propName}.${subProp}`, desc.value, label, mod);
                        }
                    }
                } catch {}
            }
        }
    }

    let summaryText = '';

    keywordsToFind.forEach(kw => {
        const matches = foundMatches[kw];
        if (matches.length > 0) {
            console.log(`%c[Scanner] Found ${matches.length} method(s) matching '${kw}':`, 'color: #00ff00; font-weight: bold;');
            matches.forEach((match, index) => {
                console.log(`%c-> Match ${index + 1}: ${match.propName}()%c (${match.source})`, 'color: #ffff00; font-weight: bold;', 'color: gray;', '\nFunction Reference:', match.func);
            });

            const names = matches.map(m => m.propName).join(', ');
            summaryText += `"${kw}": "${names}",\n`;
        } else {
            console.error(`[Scanner] Could not find any method matching '${kw}'.`);
            summaryText += `"${kw}": "NOT_FOUND",\n`;
        }
    });

    console.log('%c--- COPY/PASTE SUMMARY ---', 'color: #00ff00; font-weight: bold; font-size: 14px;');
    console.log(`{\n${summaryText.trim()}\n}`);

    return foundMatches;
};
```

---

### ListMillenniumInternals

Lists all AST-matched `__millennium_internal_*` hooks exposed across loaded Steam ESM chunks (for example, `__millennium_internal_LibraryItemSortMetric` and `__millennium_internal_LibraryContextMenu`).

```javascript
window.ListMillenniumInternals = function() {
    const internals = [];
    for (const { label, mod } of window._getSteamModules(false)) {
        for (const key of Object.keys(mod)) {
            if (key.startsWith('__millennium_internal_')) {
                internals.push({ name: key.slice(22), exportKey: key, chunk: label, ref: mod[key] });
            }
        }
    }
    console.table(internals.map(({ name, exportKey, chunk }) => ({ name, exportKey, chunk })));
    return internals;
};
```

---

### InspectSteamDescriptors

Inspects property descriptors on **both** a live Steam object instance and its prototype chain before patching or wrapping methods. Catches Steam's getter-only `@bind` prototype accessors (`{ get, set: undefined }`) and pre-boot non-configurable own properties (`{ writable: false, configurable: false }`) that cause `afterPatch` or direct `wrapper[prop] = ...` assignments to throw in strict mode.

```javascript
window.InspectSteamDescriptors = function(instanceOrProto, ...propNames) {
    const isInstance = instanceOrProto && Object.getPrototypeOf(instanceOrProto) !== Object.prototype;
    const proto = isInstance ? Object.getPrototypeOf(instanceOrProto) : instanceOrProto;
    const summarize = (d) =>
        d ? { hasValue: 'value' in d, writable: Boolean(d.writable), hasGet: typeof d.get === 'function', hasSet: typeof d.set === 'function', configurable: Boolean(d.configurable) } : null;

    const rows = propNames.flat().map((prop) => {
        const own = isInstance ? summarize(Object.getOwnPropertyDescriptor(instanceOrProto, prop)) : null;
        const onProto = proto ? summarize(Object.getOwnPropertyDescriptor(proto, prop)) : null;
        const getterOnlyOnProto = Boolean(onProto?.hasGet && !onProto?.hasSet);
        const lockedOnInstance = Boolean(own && !own.writable && !own.configurable);
        return { prop, own, onProto, getterOnlyOnProto, lockedOnInstance };
    });
    console.table(rows.map(({ prop, getterOnlyOnProto, lockedOnInstance, onProto, own }) => ({
        prop,
        protoGetterOnly: getterOnlyOnProto,
        protoWritable: onProto?.writable ?? null,
        protoConfigurable: onProto?.configurable ?? null,
        ownLocked: lockedOnInstance,
        hasOwn: Boolean(own),
    })));
    return rows;
};
```

---

### InspectNativeStyleChain

Run in the `Steam` window DevTools console on a native sibling element (e.g. a native dropdown or text input) before building injected UI. Prints the ancestor class chain and computed styles so you reuse Steam's real styling wrapper classes (such as `FilterBucket` + `DropDownContainer`) instead of rendering unstyled or mismatched controls.

```javascript
window.InspectNativeStyleChain = function(el, depth = 5) {
    const rows = [];
    let cur = el;
    for (let i = 0; cur && i < depth; i++, cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        const r = cur.getBoundingClientRect();
        rows.push({
            level: i,
            tag: cur.tagName,
            className: cur.className,
            bg: cs.backgroundColor,
            color: cs.color,
            fontSize: cs.fontSize,
            minWidth: cs.minWidth,
            rect: `${Math.round(r.width)}x${Math.round(r.height)}`,
        });
    }
    console.table(rows);
    return rows;
};
```
