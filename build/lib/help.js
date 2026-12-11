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
var help_exports = {};
__export(help_exports, {
  getAdapterHelp: () => getAdapterHelp
});
module.exports = __toCommonJS(help_exports);
function getAdapterHelp(namespace, interval) {
  return {
    commands: [{ command: "help", write: false }],
    help: `ioBroker.tasker monitors and controls configured Android devices through Tasker over local HTTP.

Use sendTo('${namespace}', 'help', {}, callback) for this read-only help. Admin's dm:* messages implement the Device Manager protocol.

Find devices under ${namespace}.devices and match their object names and IDs to the intended device. The device state paths below are relative to ${namespace}.devices.<deviceId>.
- ${namespace}.info.connection is true when at least one enabled device is reachable.
- info.online shows per-device reachability. info.lastSeen is the last successful contact in Unix milliseconds. Check info.lastError for errors.
- status.display shows the screen state and the configured status polling interval is ${interval} seconds. The adapter also reads the screen after a display command.
- tasks.<actionId> is a write-only boolean button for a configured task. Write true with ack false. Each press can start the task again.
- control.display accepts a boolean with ack false when both display tasks are assigned. true requests on and false requests off. Confirm the result in status.display.
- info.handlerVersion and info.updateAvailable report the installed signed handler and whether a newer revision is bundled. Compatible devices get the handler automatically.
- info.projectVersion, info.projectLatestVersion and info.projectUpdateAvailable track the Tasker project. info.projectReimportRequired and info.projectNotice report the need and reason for a manual import. Use Device Manager for the download.
- info.taskerVersion reports the installed Android app. For the direct-download edition, info.taskerLatestVersion, info.taskerUpdateAvailable and info.taskerDownloadUrl report the latest stable APK and its official link on update. This APK must be installed manually.

Check that the target device is online and the requested state is writable before sending a command. Check acknowledgment, error state and actual device status afterwards. A timeout can leave task execution uncertain, so verify before pressing again.`
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  getAdapterHelp
});
//# sourceMappingURL=help.js.map
