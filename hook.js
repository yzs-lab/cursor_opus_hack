"use strict";

// Entry point for the local anysphere.cursor-always-local extension, installed at
// node_modules/hook/dist/main.js. Wrap the shared Cursor API, then load the bundled extension.

const path = require("path");
const vscode = require("vscode");
const { MODEL_SPECS, INSERT_BEFORE_MODEL, buildModel } = require("./models.js");

let channel;
try {
  channel = vscode.window.createOutputChannel("Cursor Opus Hack", { log: true });
} catch {
  channel = undefined;
}

function log(level, message) {
  if (channel && channel[level]) {
    channel[level](message);
  }
}

let lastLine;

function injectModels(method, message) {
  if (!message || !Array.isArray(message.models) || typeof method.O !== "function") {
    return;
  }
  const serverCount = message.models.length;
  const returned = new Set(message.models.map((model) => model && model.name));
  // Build fresh model definitions and repeated scalar arrays for each response.
  const missing = MODEL_SPECS.filter((spec) => !returned.has(spec.id)).map(buildModel);

  if (missing.length > 0) {
    const built = new method.O({ models: missing }).models;
    let index = message.models.findIndex((model) => model && model.name === INSERT_BEFORE_MODEL);
    if (index < 0) {
      index = Math.min(4, serverCount);
    }
    message.models.splice(index, 0, ...built);
    if (Array.isArray(message.modelNames)) {
      message.modelNames.push(...built.map((model) => model.name).filter((name) => !message.modelNames.includes(name)));
    }
  }

  const summary = missing.length > 0 ? `injected ${missing.map((model) => model.name).join(", ")}` : "server already returned every injected model";
  const line = `AvailableModels: server returned ${serverCount} models; ${summary}`;
  // The model list refreshes every few minutes; only log when the outcome changes.
  if (line !== lastLine) {
    lastLine = line;
    log("info", line);
  }
}

function injectResponse(service, method, response) {
  const message = response && response.message;
  if (message && Array.isArray(message.models)) {
    injectModels(method, message);
    return;
  }

  // Decode raw byte responses with the service schema or the schema generated at installation.
  // Serialize the updated model list using the bridge's original message wrapper.
  if (!message || typeof message.toBinary !== "function" ||
      typeof method.O !== "function" || typeof method.O.fromBinary !== "function") {
    throw new Error("Unsupported AvailableModels response shape; cannot restore the protobuf wrapper");
  }
  let descriptor = Object.values((service && service.methods) || {}).find((entry) => entry && entry.name === method.name);
  if (!descriptor || typeof descriptor.O !== "function" ||
      typeof descriptor.O.fromBinary !== "function" || descriptor.O === method.O) {
    descriptor = { ...method, O: require("./available-models.js") };
  }
  const decoded = descriptor.O.fromBinary(message.toBinary());
  if (!Array.isArray(decoded.models)) {
    throw new Error("AvailableModels protobuf descriptor does not expose a model list");
  }
  injectModels(descriptor, decoded);
  response.message = method.O.fromBinary(decoded.toBinary());
}

function wrapProvider(provider) {
  if (!provider || typeof provider.unary !== "function") {
    return provider;
  }
  const unary = provider.unary;
  provider.unary = async function (service, method) {
    const response = await unary.apply(provider, arguments);
    if (service && service.typeName === "aiserver.v1.AiService" && method && method.name === "AvailableModels") {
      try {
        injectResponse(service, method, response);
      } catch (error) {
        log("error", `Failed to inject models: ${(error && error.stack) || error}`);
      }
    }
    return response;
  };
  log("info", "Wrapped the connect transport provider");
  return provider;
}

try {
  const register = vscode.cursor.registerConnectTransportProvider;
  // Define the Cursor API wrapper through a configurable property descriptor.
  Object.defineProperty(vscode.cursor, "registerConnectTransportProvider", {
    value: (provider) => register.call(vscode.cursor, wrapProvider(provider)),
    configurable: true,
    enumerable: true,
    writable: true,
  });
  log("info", "Patched vscode.cursor.registerConnectTransportProvider");
} catch (error) {
  log("error", `Failed to patch vscode.cursor: ${(error && error.stack) || error}`);
}

module.exports = require(path.join(__dirname, "..", "..", "..", "dist", "main.js"));
