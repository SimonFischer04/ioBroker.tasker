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
var device_management_exports = {};
__export(device_management_exports, {
  TaskerDeviceManagement: () => TaskerDeviceManagement
});
module.exports = __toCommonJS(device_management_exports);
var import_dm_utils = require("@iobroker/dm-utils");
var import_app_updates = require("./app-updates");
var import_project = require("./project");
var import_protocol = require("./protocol");
const tr = (en, de) => ({ en, de });
const projectReasons = {
  update: tr("A newer Tasker project is available.", "Ein neueres Tasker-Projekt ist verf\xFCgbar."),
  appUpdates: tr(
    "Reimport to enable app version reporting and update checks. Existing task controls continue to work.",
    "F\xFCr App-Version und Update-Check neu importieren. Die bestehende Task-Steuerung funktioniert weiterhin."
  ),
  handler: tr(
    "The bundled handler requires a newer project.",
    "Der mitgelieferte Handler ben\xF6tigt ein neueres Projekt."
  ),
  protocol: tr(
    "The installed project uses an older protocol.",
    "Das installierte Projekt verwendet ein \xE4lteres Protokoll."
  ),
  adapter: tr("Update the ioBroker.tasker adapter first.", "Zuerst den Adapter ioBroker.tasker aktualisieren.")
};
class TaskerDeviceManagement extends import_dm_utils.DeviceManagement {
  get log() {
    const log = super.log;
    return {
      ...log,
      // Form submissions can contain the device token.
      debug: (message) => {
        if (!message.startsWith("DeviceManagement received:")) {
          log.debug(message);
        }
      }
    };
  }
  getInstanceInfo() {
    return {
      apiVersion: "v3",
      actions: [
        {
          id: "newDevice",
          title: "",
          description: tr("Add Tasker device", "Tasker-Ger\xE4t hinzuf\xFCgen"),
          handler: async (ctx) => ({
            refresh: await this.perform(ctx, async () => {
              const result = await this.connectionForm(ctx);
              if (result) {
                await this.adapter.addDevice(result.endpoint, result.name);
              }
            })
          })
        },
        {
          id: "checkTaskerAppUpdates",
          icon: "update",
          description: tr("Check for Tasker app updates", "Tasker-App auf Updates pr\xFCfen"),
          handler: async (ctx) => ({
            refresh: await this.perform(ctx, async () => {
              const { version } = await this.adapter.checkTaskerAppUpdates();
              await ctx.showMessage(
                tr(
                  `Latest stable Tasker direct version: ${version}`,
                  `Aktuelle stabile Tasker-Direktversion: ${version}`
                )
              );
            })
          })
        }
      ]
    };
  }
  loadDevices(context) {
    const devices = this.adapter.managedDevices;
    context.setTotalDevices(devices.length);
    for (const { id, settings, app, address } of devices) {
      const path = `${this.adapter.namespace}.devices.${id}`;
      const info = (state, label) => ({
        type: "state",
        foreign: true,
        oid: `${path}.info.${state}`,
        label
      });
      const items = {
        taskerVersion: info("taskerVersion", tr("Installed Tasker app", "Installierte Tasker-App")),
        projectVersion: info("projectVersion", tr("Installed Tasker project", "Installiertes Tasker-Projekt")),
        projectLatestVersion: info(
          "projectLatestVersion",
          tr("Bundled Tasker project", "Mitgeliefertes Tasker-Projekt")
        ),
        lastError: info("lastError", tr("Last error", "Letzter Fehler"))
      };
      if ((app == null ? void 0 : app.edition) === "direct") {
        items.taskerLatestVersion = info(
          "taskerLatestVersion",
          tr("Latest stable direct version", "Aktuelle stabile Direktversion")
        );
      }
      const controls = [];
      if (settings.displayOn && settings.displayOff) {
        items.display = { type: "state", foreign: true, oid: `${path}.status.display`, label: "Display" };
        if (settings.enabled) {
          controls.push({
            id: "display",
            type: "switch",
            label: "Display",
            stateId: `${path}.status.display`,
            getStateHandler: () => this.controlState(`${path}.status.display`),
            handler: async (_id, _control, value) => {
              if (typeof value !== "boolean") {
                return { error: { code: 400, message: "Expected a boolean display command." } };
              }
              await this.adapter.setForeignStateAsync(`${path}.control.display`, value, false);
              return this.controlState(`${path}.status.display`);
            }
          });
        }
      }
      if (settings.enabled) {
        for (const task of settings.tasks) {
          const key = (0, import_protocol.taskId)(task);
          const state = `${path}.tasks.${key}`;
          controls.push({
            id: key,
            type: "button",
            label: task.slice(import_protocol.taskPrefix.length),
            getStateHandler: () => this.controlState(state),
            handler: async () => {
              await this.adapter.setForeignStateAsync(state, true, false);
              return this.controlState(state);
            }
          });
        }
      }
      context.addDevice({
        id,
        name: settings.name,
        identifier: address,
        enabled: settings.enabled,
        status: {
          connection: {
            stateId: `${path}.info.online`,
            mapping: { true: "connected", false: "disconnected" }
          }
        },
        update: {
          available: { stateId: `${path}.info.updateAvailable` },
          version: { stateId: `${path}.info.handlerVersion` },
          newVersion: this.adapter.availableHandlerVersion
        },
        customInfo: { id, schema: { type: "panel", items } },
        indicators: [
          {
            id: "taskerProjectNotice",
            value: { stateId: `${path}.info.projectNotice` },
            color: "warning",
            icon: "update",
            text: tr("Project", "Projekt"),
            tooltip: tr("Tasker project update information", "Update-Hinweis zum Tasker-Projekt"),
            actionId: "showTaskerProject",
            levels: Object.entries(projectReasons).map(([value, tooltip]) => ({ value, tooltip }))
          },
          {
            id: "taskerAppUpdateAvailable",
            value: { stateId: `${path}.info.taskerUpdateAvailable` },
            color: "warning",
            icon: "update",
            tooltip: tr("Tasker app update available", "Update f\xFCr die Tasker-App verf\xFCgbar"),
            ...(app == null ? void 0 : app.edition) === "direct" && { actionId: "downloadTaskerApp" }
          }
        ],
        controls,
        actions: [
          {
            id: "showTaskerProject",
            description: tr("Tasker project update", "Tasker-Projekt aktualisieren"),
            handler: (_device, ctx) => this.refresh(ctx, () => this.showProject(ctx, id), "none")
          },
          ...(app == null ? void 0 : app.edition) === "direct" ? [
            {
              id: "downloadTaskerApp",
              description: tr(
                "Open official Tasker APK download",
                "Offiziellen Tasker-APK-Download \xF6ffnen"
              ),
              handler: async (_device, ctx) => {
                var _a;
                const release = this.adapter.latestTaskerAppRelease;
                await this.showDownload(
                  ctx,
                  tr("Tasker direct download", "Tasker-Direktdownload"),
                  (_a = release == null ? void 0 : release.url) != null ? _a : import_app_updates.directReleaseIndex,
                  release ? `Tasker ${release.version} APK` : tr("Official release archive", "Offizielles Versionsarchiv")
                );
                return { refresh: "none" };
              }
            }
          ] : [],
          {
            id: "settings",
            description: tr("Edit connection", "Verbindung bearbeiten"),
            handler: (_device, ctx) => this.refresh(ctx, async () => {
              const result = await this.connectionForm(ctx, { name: settings.name, address });
              if (result) {
                await this.adapter.editDevice(id, result.endpoint, result.name);
              }
            })
          },
          {
            id: "testConnection",
            title: tr("Test connection", "Verbindung testen"),
            description: tr("Test connection", "Verbindung testen"),
            handler: (_device, ctx) => this.refresh(ctx, async () => {
              const version = await this.adapter.testDevice(id);
              await ctx.showMessage(version ? `Tasker \u2713 \xB7 Handler ${version}` : "Tasker \u2713");
            })
          },
          {
            id: "tasks",
            title: tr("Load tasks", "Tasks laden"),
            description: tr(
              "Select approved tasks and display actions",
              "Freigegebene Tasks und Display-Aktionen ausw\xE4hlen"
            ),
            handler: (_device, ctx) => this.refresh(ctx, () => this.taskForm(ctx, id, settings))
          },
          {
            id: import_dm_utils.ACTIONS.ENABLE_DISABLE,
            description: tr("Enable or disable device", "Ger\xE4t aktivieren oder deaktivieren"),
            handler: (_device, ctx) => this.refresh(ctx, () => this.adapter.toggleDevice(id))
          },
          {
            id: "update",
            description: tr("Retry handler update", "Handler-Update erneut versuchen"),
            handler: (_device, ctx) => this.refresh(ctx, () => this.adapter.retryUpdate(id))
          },
          {
            id: "delete",
            description: tr("Remove device", "Ger\xE4t entfernen"),
            handler: async (_device, ctx) => {
              if (!await ctx.showConfirmation(
                tr(
                  `Remove ${settings.name} and its data points?`,
                  `${settings.name} und seine Datenpunkte entfernen?`
                )
              )) {
                return { refresh: "none" };
              }
              return await this.perform(ctx, () => this.adapter.removeDevice(id)) ? { delete: id } : { refresh: "none" };
            }
          }
        ]
      });
    }
  }
  async controlState(id) {
    var _a;
    return (_a = await this.adapter.getForeignStateAsync(id)) != null ? _a : {
      val: null,
      ack: true,
      ts: Date.now(),
      lc: Date.now(),
      from: `system.adapter.${this.adapter.namespace}`
    };
  }
  async connectionForm(ctx, previous) {
    var _a, _b, _c, _d, _e, _f;
    const separator = (_a = previous == null ? void 0 : previous.address.lastIndexOf(":")) != null ? _a : -1;
    const data = await ctx.showForm(
      {
        type: "panel",
        items: {
          name: { type: "text", label: tr("Device name", "Ger\xE4tename") },
          host: { type: "text", label: tr("Hostname or IP address", "Hostname oder IP-Adresse") },
          port: { type: "number", min: 1, max: 65535, label: "Port" },
          token: {
            type: "password",
            label: previous ? tr("New token (optional)", "Neuer Token (optional)") : "Token"
          }
        }
      },
      {
        title: previous ? tr("Edit Tasker device", "Tasker-Ger\xE4t bearbeiten") : tr("Add Tasker device", "Tasker-Ger\xE4t hinzuf\xFCgen"),
        data: {
          name: (_b = previous == null ? void 0 : previous.name) != null ? _b : "",
          host: (_c = previous == null ? void 0 : previous.address.slice(0, separator)) != null ? _c : "",
          port: previous ? Number(previous.address.slice(separator + 1)) : 1821,
          token: ""
        }
      }
    );
    if (!data) {
      return;
    }
    const host = String((_d = data.host) != null ? _d : "").trim();
    const port = Number(data.port);
    const token = String((_e = data.token) != null ? _e : "").trim();
    (0, import_protocol.deviceUrl)(host, port);
    if ((!previous || token) && !import_protocol.tokenPattern.test(token)) {
      throw new Error("Enter the 64-character token from Tasker.");
    }
    return { name: String((_f = data.name) != null ? _f : "").trim() || host, endpoint: { host, port, token } };
  }
  async taskForm(ctx, id, settings) {
    var _a, _b;
    const tasks = await this.adapter.listTasks(id);
    const options = [
      { label: tr("None", "Keiner"), value: "" },
      ...tasks.map((task) => ({ label: task, value: task }))
    ];
    const items = {
      note: {
        type: "staticText",
        text: tr(
          "Only tasks with the ioBroker: prefix are listed.",
          "Zur Auswahl stehen Tasks mit dem Namenspr\xE4fix ioBroker: \u2026"
        )
      },
      displayOn: { type: "select", options, label: tr("Task for display on", "Task f\xFCr Display an") },
      displayOff: { type: "select", options, label: tr("Task for display off", "Task f\xFCr Display aus") }
    };
    const selection = {
      displayOn: tasks.includes(settings.displayOn) ? settings.displayOn : "",
      displayOff: tasks.includes(settings.displayOff) ? settings.displayOff : ""
    };
    for (const name of tasks) {
      const key = `task_${(0, import_protocol.taskId)(name)}`;
      items[key] = { type: "checkbox", label: name, newLine: true };
      selection[key] = settings.tasks.includes(name);
    }
    const data = await ctx.showForm(
      { type: "panel", items },
      { data: selection, title: tr("Configure tasks", "Tasks konfigurieren") }
    );
    if (data) {
      await this.adapter.configureTasks(
        id,
        tasks.filter((name) => data[`task_${(0, import_protocol.taskId)(name)}`] === true),
        String((_a = data.displayOn) != null ? _a : ""),
        String((_b = data.displayOff) != null ? _b : "")
      );
    }
  }
  async showProject(ctx, id) {
    const project = this.adapter.getProjectStatus(id);
    if (!(project == null ? void 0 : project.notice) || project.notice === "adapter") {
      await ctx.showMessage(
        (project == null ? void 0 : project.notice) === "adapter" ? projectReasons.adapter : project ? tr("The project is current.", "Das Tasker-Projekt ist aktuell.") : tr(
          "Waiting for the device to report its project version.",
          "Das Ger\xE4t muss seine Projektversion noch melden."
        )
      );
      return;
    }
    const reason = projectReasons[project.notice];
    await this.showDownload(
      ctx,
      tr("Tasker project update", "Tasker-Projekt aktualisieren"),
      import_project.taskerProjectDownloadUrl,
      `Tasker.prj.xml \xB7 v${import_project.taskerProjectVersion}`,
      tr(
        `Installed project v${project.version}, bundled v${import_project.taskerProjectVersion}. ${reason.en} Import the XML and replace the ioBroker project.`,
        `Installiertes Projekt v${project.version}, mitgeliefert v${import_project.taskerProjectVersion}. ${reason.de} Die XML-Datei importieren und das ioBroker-Projekt ersetzen.`
      )
    );
  }
  async showDownload(ctx, title, href, label, reason) {
    await ctx.showForm(
      {
        type: "panel",
        items: {
          ...reason && { reason: { type: "staticText", text: reason } },
          download: { type: "staticLink", href, label }
        }
      },
      { title, buttons: ["close"] }
    );
  }
  async perform(ctx, action) {
    try {
      await action();
      return true;
    } catch (error) {
      await ctx.showMessage(error instanceof Error ? error.message : String(error));
      return false;
    }
  }
  async refresh(ctx, action, refresh = "devices") {
    return { refresh: await this.perform(ctx, action) ? refresh : "none" };
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  TaskerDeviceManagement
});
//# sourceMappingURL=device-management.js.map
