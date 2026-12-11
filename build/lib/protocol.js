"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var protocol_exports = {};
__export(protocol_exports, {
  TaskerClient: () => TaskerClient,
  deviceIdPattern: () => deviceIdPattern,
  deviceUrl: () => deviceUrl,
  isRecord: () => isRecord,
  loadRelease: () => loadRelease,
  protocolVersion: () => protocolVersion,
  taskId: () => taskId,
  taskPrefix: () => taskPrefix,
  tokenPattern: () => tokenPattern
});
module.exports = __toCommonJS(protocol_exports);
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");
var import_node_net = require("node:net");
var import_node_path = require("node:path");
const protocolVersion = 1;
const deviceIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tokenPattern = /^[a-f0-9]{64}$/;
const taskPrefix = "ioBroker: ";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isVersion(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
}
function taskId(task) {
  return (0, import_node_crypto.createHash)("sha256").update(task).digest("hex").slice(0, 24);
}
function deviceUrl(host, port) {
  const address = host.trim();
  const ip = (0, import_node_net.isIP)(address);
  if (!ip && !/^(?=.{1,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/i.test(address)) {
    throw new Error("Enter a hostname or IP address without a scheme or path.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Enter a port between 1 and 65535.");
  }
  return `http://${ip === 6 ? `[${address}]` : address}:${port}/iobroker`;
}
function loadRelease(directory) {
  const data = JSON.parse((0, import_node_fs.readFileSync)((0, import_node_path.join)(directory, "handler-release.json"), "utf8"));
  if (!isRecord(data) || typeof data.manifest !== "string" || typeof data.signature !== "string" || typeof data.script !== "string") {
    throw new Error("Invalid Tasker handler package.");
  }
  const source = Buffer.from(data.script, "base64");
  const manifest = JSON.parse(data.manifest);
  if (!isRecord(manifest) || manifest.protocolVersion !== protocolVersion || !isVersion(manifest.version) || manifest.version < 1 || !isVersion(manifest.minProjectVersion) || manifest.minProjectVersion < 1 || source.length < 1 || source.length > 65536 || manifest.size !== source.length || manifest.sha256 !== (0, import_node_crypto.createHash)("sha256").update(source).digest("hex") || !(0, import_node_crypto.verify)(
    "sha256",
    Buffer.from(data.manifest),
    (0, import_node_fs.readFileSync)((0, import_node_path.join)(directory, "release-public.pem")),
    Buffer.from(data.signature, "base64")
  )) {
    throw new Error("Invalid Tasker handler signature or manifest.");
  }
  return {
    manifest: data.manifest,
    signature: data.signature,
    script: data.script,
    version: manifest.version,
    minProjectVersion: manifest.minProjectVersion
  };
}
class TaskerClient {
  constructor(endpoint, signal) {
    this.endpoint = endpoint;
    this.signal = signal;
    this.url = deviceUrl(endpoint.host, endpoint.port);
    if (!tokenPattern.test(endpoint.token)) {
      throw new Error("Enter the 64-character token from Tasker.");
    }
  }
  url;
  async request(op, input = {}, timeout = 6e3) {
    var _a;
    const deadline = AbortSignal.timeout(timeout);
    let response;
    let result;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.endpoint.token}` },
        body: JSON.stringify({ ...input, op }),
        signal: this.signal ? AbortSignal.any([this.signal, deadline]) : deadline,
        redirect: "error"
      });
      if (response.status === 401) {
        await ((_a = response.body) == null ? void 0 : _a.cancel());
        throw new Error("Tasker rejected the device token.");
      }
      result = await response.json();
    } catch (error) {
      if (deadline.aborted) {
        throw new Error(`Tasker ${op} timed out.`);
      }
      if (error instanceof TypeError) {
        throw new Error("Could not connect to the Tasker HTTP profile.");
      }
      if (error instanceof SyntaxError) {
        throw new Error(`Tasker ${op} returned an invalid response.`);
      }
      throw error;
    }
    if (!response.ok || !isRecord(result) || result.ok !== true) {
      const detail = isRecord(result) && typeof result.error === "string" ? result.error.slice(0, 160) : "";
      const safeDetail = detail.replaceAll(this.endpoint.token, "[redacted]");
      throw new Error(`Tasker ${op} (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : ""}`);
    }
    return result;
  }
  async hello() {
    const {
      deviceId,
      protocolVersion: protocol,
      projectVersion,
      handlerVersion,
      taskerApp
    } = await this.request("hello");
    if (typeof deviceId !== "string" || !deviceIdPattern.test(deviceId) || !isVersion(protocol) || !isVersion(projectVersion) || !isVersion(handlerVersion)) {
      throw new Error("The endpoint did not return a valid Tasker device identity.");
    }
    const edition = isRecord(taskerApp) ? taskerApp.edition : void 0;
    const app = isRecord(taskerApp) && typeof taskerApp.version === "string" && /^[a-z0-9.+_-]{1,48}$/i.test(taskerApp.version) ? {
      version: taskerApp.version,
      edition: edition === "direct" || edition === "play" ? edition : "unknown"
    } : void 0;
    return { deviceId, protocolVersion: protocol, projectVersion, handlerVersion, taskerApp: app };
  }
  async install({ manifest, signature, script }) {
    await this.request("update", { manifest, signature, script }, 25e3);
  }
  async status() {
    const { display } = await this.request("status");
    if (typeof display !== "boolean") {
      throw new Error("Tasker did not return a display state.");
    }
    return display;
  }
  async listTasks() {
    const { tasks } = await this.request("listTasks");
    if (!Array.isArray(tasks) || !tasks.every(
      (task) => typeof task === "string" && task.startsWith(taskPrefix) && task.length > taskPrefix.length
    )) {
      throw new Error("Tasker returned an invalid task list.");
    }
    return Array.from(new Set(tasks)).sort((a, b) => a.localeCompare(b));
  }
  async run(task) {
    await this.request("run", { task }, 35e3);
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  TaskerClient,
  deviceIdPattern,
  deviceUrl,
  isRecord,
  loadRelease,
  protocolVersion,
  taskId,
  taskPrefix,
  tokenPattern
});
//# sourceMappingURL=protocol.js.map
