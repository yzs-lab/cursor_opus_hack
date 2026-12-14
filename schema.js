"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const RESPONSE_TYPE = "aiserver.v1.AvailableModelsResponse";

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function canPrecedeRegex(source, index) {
  let i = index - 1;
  while (i >= 0 && /\s/.test(source[i])) i--;
  if (i < 0) return true;
  const char = source[i];
  if (char === ")" || char === "]" || char === '"' || char === "'" || char === "`") return false;
  if (char === "+" && source[i - 1] === "+") return false;
  if (char === "-" && source[i - 1] === "-") return false;
  if (/[\w$]/.test(char)) {
    let start = i;
    while (start > 0 && /[\w$]/.test(source[start - 1])) start--;
    return REGEX_PREFIX_KEYWORDS.has(source.slice(start, i + 1));
  }
  return true;
}

// Scan a balanced block (e.g. `{ ... }`) while skipping strings, template literals,
// comments, and regex literals so embedded braces never break module extraction.
function scanBalanced(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const char = source[i];
    if (char === '"' || char === "'") {
      for (i++; i < source.length && source[i] !== char; i++) {
        if (source[i] === "\\") i++;
      }
      continue;
    }
    if (char === "`") {
      for (i++; i < source.length && source[i] !== "`"; i++) {
        if (source[i] === "\\") {
          i++;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          const exprEnd = scanBalanced(source, i + 1, "{", "}");
          if (exprEnd < 0) return -1;
          i = exprEnd - 1;
        }
      }
      continue;
    }
    if (char === "/" && source[i + 1] === "/") {
      i = source.indexOf("\n", i + 2);
      if (i < 0) return -1;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2);
      if (i < 0) return -1;
      i++;
      continue;
    }
    if (char === "/" && canPrecedeRegex(source, i)) {
      let inClass = false;
      for (i++; i < source.length; i++) {
        if (source[i] === "\\") {
          i++;
          continue;
        }
        if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "/" && !inClass) break;
      }
      continue;
    }
    if (char === openChar) depth++;
    else if (char === closeChar && --depth === 0) return i + 1;
  }
  return -1;
}

// Skip to the end of a non-block property value (comma or closing brace at depth 0).
function scanPropertyValueEnd(source, startIndex, limit) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = startIndex; i < limit; i++) {
    const char = source[i];
    if (char === '"' || char === "'") {
      for (i++; i < limit && source[i] !== char; i++) {
        if (source[i] === "\\") i++;
      }
      continue;
    }
    if (char === "`") {
      for (i++; i < limit && source[i] !== "`"; i++) {
        if (source[i] === "\\") {
          i++;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          const exprEnd = scanBalanced(source, i + 1, "{", "}");
          if (exprEnd < 0 || exprEnd > limit) return -1;
          i = exprEnd - 1;
        }
      }
      continue;
    }
    if (char === "/" && source[i + 1] === "/") {
      i = source.indexOf("\n", i + 2);
      if (i < 0 || i >= limit) return limit;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2);
      if (i < 0 || i >= limit) return -1;
      i++;
      continue;
    }
    if (char === "/" && canPrecedeRegex(source, i)) {
      let inClass = false;
      for (i++; i < limit; i++) {
        if (source[i] === "\\") {
          i++;
          continue;
        }
        if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "/" && !inClass) break;
      }
      continue;
    }
    if (char === "(") parenDepth++;
    else if (char === ")") parenDepth--;
    else if (char === "[") bracketDepth++;
    else if (char === "]") bracketDepth--;
    else if (char === "{") braceDepth++;
    else if (char === "}") {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return i;
      braceDepth--;
    } else if (char === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return i;
    }
  }
  return limit;
}

// Extract only the @bufbuild/protobuf proto3 CommonJS module closure from a Cursor
// webpack bundle without executing the bundle itself.
function extractProto3Runtime(source) {
  const header = /\(\(\)=>\{(?:"use strict";)?(?:var|const|let)\s+[\w$]+=\{/.exec(source);
  if (!header) throw new Error("Cursor webpack module table not found");
  const tableStart = header.index + header[0].length - 1;
  const tableEnd = scanBalanced(source, tableStart, "{", "}");
  if (tableEnd < 0) throw new Error("Unterminated Cursor webpack module table");

  const modules = new Map();
  const blockEntry = /(?:(\d+)|"([^"]+)"|'([^']+)')\s*(?::\s*(?:function\s*)?(?:\(([^)]*)\)|([\w$]+))\s*(?:=>\s*)?\{|\(([^)]*)\)\s*\{)/y;
  const keyOnly = /(?:(\d+)|"([^"]+)"|'([^']+)'|([\w$]+))\s*:/y;
  let pos = tableStart + 1;
  while (pos < tableEnd - 1) {
    while (pos < tableEnd - 1 && /[\s,]/.test(source[pos])) pos++;
    if (pos >= tableEnd - 1) break;
    blockEntry.lastIndex = pos;
    const match = blockEntry.exec(source);
    if (match) {
      const id = match[1] || match[2] || match[3];
      const rawParams = match[4] ?? match[5] ?? match[6] ?? "";
      const params = rawParams.split(",").map((param) => param.trim()).filter(Boolean);
      const bodyOpen = pos + match[0].length - 1;
      const bodyEnd = scanBalanced(source, bodyOpen, "{", "}");
      if (bodyEnd < 0 || bodyEnd > tableEnd - 1) {
        throw new Error(`Unterminated Cursor webpack module: ${id}`);
      }
      modules.set(id, { id, params, code: source.slice(pos, bodyEnd) });
      pos = bodyEnd;
      continue;
    }
    keyOnly.lastIndex = pos;
    const fallback = keyOnly.exec(source);
    if (!fallback) throw new Error(`Unexpected webpack module table syntax at offset ${pos}`);
    const valueEnd = scanPropertyValueEnd(source, pos + fallback[0].length, tableEnd - 1);
    if (valueEnd < 0) throw new Error(`Unterminated webpack module entry at offset ${pos}`);
    pos = valueEnd;
  }

  const root = [...modules.values()].find((entry) =>
    /\.proto3\s*=\s*(?:\(0,)?[\w$.]+\.makeProtoRuntime\)?\("proto3",/.test(entry.code)
  );
  if (!root) throw new Error("Cursor proto3 runtime module not found");

  const collected = new Map();
  function collect(id) {
    if (collected.has(id)) return;
    const entry = modules.get(id);
    if (!entry) throw new Error(`Cursor proto3 runtime dependency not found: ${id}`);
    collected.set(id, entry.code);
    const req = entry.params[2];
    if (!req) return;
    const refRe = new RegExp(`(?<![\\w$.])${escapeRegExp(req)}\\((?:(\\d+)|"([^"]+)"|'([^']+)')\\)`, "g");
    for (const reference of entry.code.matchAll(refRe)) {
      collect(reference[1] || reference[2] || reference[3]);
    }
  }
  collect(root.id);
  return { rootId: root.id, modules: [...collected.values()] };
}

function buildProto3RuntimeBinding(appRoot, runtimeSymbol) {
  const runtimePath = path.join(appRoot, "node_modules/@bufbuild/protobuf");
  try {
    require.resolve(runtimePath);
    return `const { proto3: ${runtimeSymbol} } = require(${JSON.stringify(runtimePath)});`;
  } catch {
    // Newer Cursor builds bundle @bufbuild/protobuf instead of shipping it in node_modules.
  }

  const candidates = [
    "extensions/cursor-always-local/dist/main.js",
    "extensions/cursor-retrieval/dist/main.js",
    "extensions/cursor-mcp/dist/main.js",
  ];
  const errors = [];
  for (const filename of candidates) {
    try {
      const runtime = extractProto3Runtime(fs.readFileSync(path.join(appRoot, filename), "utf8"));
      return [
        `const ${runtimeSymbol} = (() => {`,
        "  const modules = {",
        ...runtime.modules.map((moduleCode) => `    ${moduleCode},`),
        "  };",
        "  const cache = {};",
        "  function requireModule(id) {",
        "    if (Object.prototype.hasOwnProperty.call(cache, id)) return cache[id].exports;",
        "    const mod = (cache[id] = { exports: {} });",
        "    modules[id](mod, mod.exports, requireModule);",
        "    return mod.exports;",
        "  }",
        `  return requireModule(${JSON.stringify(runtime.rootId)}).proto3;`,
        "})();",
      ].join("\n");
    } catch (error) {
      errors.push(`${filename}: ${error.message}`);
    }
  }
  throw new Error(`Cannot locate Cursor proto3 runtime (${runtimePath} missing):\n${errors.join("\n")}`);
}

// Extract only generated protobuf constructors and their referenced types. Never load the
// workbench or extension host itself: either bundle has application startup side effects.
function extractResponseSchema(source) {
  const root = source.match(/([\w$]+)=([\w$]+)\.makeMessageType\("aiserver\.v1\.AvailableModelsResponse"/);
  if (!root) throw new Error("Cursor AvailableModelsResponse schema not found");
  const declarations = new Map();
  function collect(symbol) {
    if (declarations.has(symbol)) return;
    const match = new RegExp(`(?<![\\w$])${escapeRegExp(symbol)}=${escapeRegExp(root[2])}\\.make(?:MessageType|Enum)\\(`).exec(source);
    if (!match) throw new Error(`Cursor schema dependency not found: ${symbol}`);
    const start = match.index;
    let depth = 1;
    let quote;
    let end = start + match[0].length;
    for (; end < source.length && depth > 0; end++) {
      const char = source[end];
      if (quote) {
        if (char === "\\") end++;
        else if (char === quote) quote = undefined;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === "(") depth++;
      else if (char === ")") depth--;
    }
    if (depth !== 0) throw new Error(`Unterminated schema declaration: ${symbol}`);
    const declaration = source.slice(start, end);
    declarations.set(symbol, declaration);
    const references = declaration.matchAll(/\bT:([a-zA-Z_$][\w$]*)(?=[,}])|\.getEnumType\(([a-zA-Z_$][\w$]*)\)/g);
    for (const reference of references) collect(reference[1] || reference[2]);
  }
  collect(root[1]);
  return { runtime: root[2], root: root[1], declarations: [...declarations.values()] };
}

function loadResponseModule(content) {
  const moduleObject = { exports: {} };
  const wrapper = `(function(require, module, exports) {\n${content}\n})`;
  const compiled = vm.runInThisContext(wrapper, { timeout: 1000, filename: "available-models.js" });
  compiled(require, moduleObject, moduleObject.exports);
  const Response = moduleObject.exports;
  if (Response.typeName !== RESPONSE_TYPE) throw new Error("Unexpected Cursor model response type");
  const sample = new Response({ models: [{ name: "schema-check" }], modelNames: ["schema-check"] });
  const decoded = Response.fromBinary(sample.toBinary());
  if (decoded.models[0]?.name !== "schema-check" || decoded.modelNames[0] !== "schema-check") {
    throw new Error("Cursor model schema failed its binary round-trip check");
  }
  return Response;
}

function generateResponseModule(appRoot) {
  // Read the AvailableModels schema from the renderer, with the extension host as an
  // additional source for supported Cursor builds.
  const candidates = [
    "out/vs/workbench/workbench.glass.main.js",
    "out/vs/workbench/workbench.desktop.main.js",
    "out/vs/workbench/api/node/extensionHostProcess.js",
  ];
  const errors = [];
  for (const filename of candidates) {
    try {
      const schema = extractResponseSchema(fs.readFileSync(path.join(appRoot, filename), "utf8"));
      const runtimeBinding = buildProto3RuntimeBinding(appRoot, schema.runtime);
      const version = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8")).version;
      const content = [
        '"use strict";',
        `// Generated from Cursor ${version}; regenerated by install.sh after updates.`,
        runtimeBinding,
        ...schema.declarations.map((declaration) => `var ${declaration};`),
        `module.exports = ${schema.root};`,
        "",
      ].join("\n");
      loadResponseModule(content);
      return content;
    } catch (error) {
      errors.push(`${filename}: ${error.message}`);
    }
  }
  throw new Error(`Cannot generate Cursor model schema; installation left unchanged:\n${errors.join("\n")}`);
}

module.exports = { extractProto3Runtime, extractResponseSchema, generateResponseModule, loadResponseModule };
