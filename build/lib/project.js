"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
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
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var project_exports = {};
__export(project_exports, {
  needsProjectReimport: () => needsProjectReimport,
  projectNotice: () => projectNotice,
  taskerProjectDownloadUrl: () => taskerProjectDownloadUrl,
  taskerProjectVersion: () => taskerProjectVersion
});
module.exports = __toCommonJS(project_exports);
var import_project = __toESM(require("../../tasker/project.json"));
var import_protocol = require("./protocol");
const taskerProjectVersion = import_project.default.version;
const taskerProjectDownloadUrl = "/adapter/tasker/Tasker.prj.xml";
function projectNotice(hello, release) {
  if (hello.protocolVersion > import_protocol.protocolVersion) {
    return "adapter";
  }
  if (hello.protocolVersion < import_protocol.protocolVersion) {
    return "protocol";
  }
  if (release && hello.handlerVersion < release.version && hello.projectVersion < release.minProjectVersion) {
    return "handler";
  }
  if (hello.projectVersion < import_project.default.appUpdatesSince) {
    return "appUpdates";
  }
  return hello.projectVersion < taskerProjectVersion ? "update" : "";
}
function needsProjectReimport(notice) {
  return notice === "appUpdates" || notice === "handler" || notice === "protocol";
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  needsProjectReimport,
  projectNotice,
  taskerProjectDownloadUrl,
  taskerProjectVersion
});
//# sourceMappingURL=project.js.map
