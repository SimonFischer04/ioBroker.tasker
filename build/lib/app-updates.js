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
var app_updates_exports = {};
__export(app_updates_exports, {
  directReleaseIndex: () => directReleaseIndex,
  fetchDirectRelease: () => fetchDirectRelease,
  hasNewerTaskerApp: () => hasNewerTaskerApp,
  parseDirectReleases: () => parseDirectReleases
});
module.exports = __toCommonJS(app_updates_exports);
const directReleaseIndex = "https://tasker.joaoapps.com/releases/direct/";
function versionParts(version) {
  var _a;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?([a-z_-][a-z\d._-]*)?$/i.exec(version);
  return match && [Number(match[1]), Number(match[2]), Number((_a = match[3]) != null ? _a : 0), match[4] ? 0 : 1] || void 0;
}
function hasNewerTaskerApp(current, latest) {
  const installed = versionParts(current);
  const available = versionParts(latest);
  if (!installed || !available) {
    return false;
  }
  const difference = available.map((part, index) => part - installed[index]).find((part) => part !== 0);
  return difference !== void 0 && difference > 0;
}
function parseDirectReleases(html) {
  let latest;
  for (const match of html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
    const path = /^(?:https:\/\/tasker\.joaoapps\.com\/releases\/direct\/|\/releases\/direct\/|\.\/)?Tasker\.(\d+\.\d+(?:\.\d+)?)\.apk$/i.exec(
      match[1]
    );
    if (path && (!latest || hasNewerTaskerApp(latest.version, path[1]))) {
      latest = { version: path[1], url: new URL(match[1], directReleaseIndex).href };
    }
  }
  if (!latest) {
    throw new Error("No stable Tasker APK was found in the direct-download archive.");
  }
  return latest;
}
async function fetchDirectRelease(signal) {
  const response = await fetch(directReleaseIndex, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(1e4)]),
    redirect: "error"
  });
  if (!response.ok) {
    throw new Error(`Tasker release archive returned HTTP ${response.status}.`);
  }
  return parseDirectReleases(await response.text());
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  directReleaseIndex,
  fetchDirectRelease,
  hasNewerTaskerApp,
  parseDirectReleases
});
//# sourceMappingURL=app-updates.js.map
