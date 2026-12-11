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
var adapter_exports = {};
__export(adapter_exports, {
  Tasker: () => Tasker
});
module.exports = __toCommonJS(adapter_exports);
var utils = __toESM(require("@iobroker/adapter-core"));
var import_node_path = require("node:path");
var import_device_management = require("./device-management");
var import_help = require("./help");
var import_app_updates = require("./app-updates");
var import_project = require("./project");
var import_protocol = require("./protocol");
const devicePath = (id) => `devices.${id}`;
const errorMessage = (error) => error instanceof Error ? error.message : String(error);
const diagnostics = {
  online: { name: "Online", type: "boolean", role: "indicator.connected" },
  lastSeen: { name: "Last successful connection", type: "number", role: "value.time" },
  lastError: { name: "Last error", type: "string", role: "text" },
  handlerVersion: { name: "Installed handler version", type: "string", role: "text" },
  updateAvailable: { name: "Handler update available", type: "boolean", role: "indicator" },
  projectVersion: { name: "Installed Tasker project revision", type: "string", role: "text" },
  projectLatestVersion: { name: "Bundled Tasker project revision", type: "string", role: "text" },
  projectUpdateAvailable: { name: "Tasker project update available", type: "boolean", role: "indicator" },
  projectReimportRequired: { name: "Tasker project reimport required", type: "boolean", role: "indicator" },
  projectNotice: { name: "Tasker project update reason", type: "string", role: "text" },
  taskerVersion: { name: "Installed Tasker app version", type: "string", role: "text" },
  taskerLatestVersion: { name: "Latest stable Tasker direct version", type: "string", role: "text" },
  taskerUpdateAvailable: { name: "Tasker app update available", type: "boolean", role: "indicator" },
  taskerDownloadUrl: { name: "Official Tasker APK download", type: "string", role: "text.url" }
};
class Tasker extends utils.Adapter {
  devices = /* @__PURE__ */ new Map();
  adding = /* @__PURE__ */ new Set();
  abort = new AbortController();
  initialized = false;
  timer;
  release;
  appRelease;
  appCheck;
  nextAppCheck = 0;
  connectionWrite = Promise.resolve();
  constructor(options = {}) {
    super({ ...options, name: "tasker" });
    new import_device_management.TaskerDeviceManagement(this);
    this.on("ready", () => void this.onReady().catch((error) => this.log.error(errorMessage(error))));
    this.on(
      "stateChange",
      (id, state) => void this.onStateChange(id, state).catch((error) => this.log.error(errorMessage(error)))
    );
    this.on("unload", (callback) => void this.onUnload(callback));
    this.on("message", (message) => {
      if ((message == null ? void 0 : message.command) === "help" && message.callback) {
        this.sendTo(
          message.from,
          message.command,
          (0, import_help.getAdapterHelp)(this.namespace, this.pollInterval),
          message.callback
        );
      }
    });
  }
  get pollInterval() {
    var _a;
    const interval = (_a = this.config) == null ? void 0 : _a.pollInterval;
    return typeof interval === "number" && Number.isFinite(interval) ? Math.min(3600, Math.max(5, interval)) : 30;
  }
  get availableHandlerVersion() {
    var _a;
    return (_a = this.release) == null ? void 0 : _a.version.toString();
  }
  get latestTaskerAppRelease() {
    return this.appRelease;
  }
  get managedDevices() {
    return [...this.devices.values()].map(({ id, endpoint, settings, app }) => ({
      id,
      settings,
      app,
      address: `${endpoint.host}:${endpoint.port}`
    }));
  }
  async onReady() {
    await this.setStateAsync("info.connection", false, true);
    await this.setObjectNotExistsAsync("devices", {
      type: "folder",
      common: { name: "Tasker devices" },
      native: {}
    });
    try {
      this.release = (0, import_protocol.loadRelease)((0, import_node_path.join)(__dirname, "..", "..", "tasker"));
    } catch (error) {
      this.log.error(`Could not load the bundled handler: ${errorMessage(error)}`);
    }
    const objects = await this.getAdapterObjectsAsync();
    const devicePrefix = `${this.namespace}.devices.`;
    for (const [fullId, object] of Object.entries(objects)) {
      const id = fullId.slice(devicePrefix.length);
      if (object.type !== "device" || !fullId.startsWith(devicePrefix) || !import_protocol.deviceIdPattern.test(id)) {
        continue;
      }
      try {
        const device = this.restoreDevice(id, object);
        await this.createDeviceStates(device);
        await this.syncControls(device, objects);
        await this.write(`${devicePath(id)}.info.online`, false);
        this.devices.set(id, device);
      } catch {
        this.log.warn(`Could not restore Tasker device ${id}. Check its connection settings.`);
      }
    }
    if (this.abort.signal.aborted) {
      return;
    }
    await Promise.all([
      this.subscribeStatesAsync("devices.*.control.display"),
      this.subscribeStatesAsync("devices.*.tasks.*")
    ]);
    if (this.abort.signal.aborted) {
      return;
    }
    this.initialized = true;
    this.timer = this.setInterval(() => this.pollDevices(), this.pollInterval * 1e3);
    this.pollDevices();
  }
  restoreDevice(id, object) {
    const { host, port, encryptedToken, enabled, tasks, displayOn, displayOff } = object.native;
    if (typeof host !== "string" || typeof port !== "number" || typeof encryptedToken !== "string") {
      throw new Error("Invalid stored device address.");
    }
    const token = this.decrypt(encryptedToken);
    const endpoint = { host, port, token };
    new import_protocol.TaskerClient(endpoint);
    const isTask = (value) => typeof value === "string" && value.startsWith(import_protocol.taskPrefix);
    return this.makeDevice(id, endpoint, {
      name: typeof object.common.name === "string" ? object.common.name : host,
      enabled: enabled !== false,
      tasks: Array.isArray(tasks) ? tasks.filter(isTask) : [],
      displayOn: isTask(displayOn) ? displayOn : "",
      displayOff: isTask(displayOff) ? displayOff : ""
    });
  }
  makeDevice(id, endpoint, settings) {
    return {
      id,
      endpoint,
      settings,
      online: false,
      queue: Promise.resolve(),
      abort: new AbortController(),
      refreshing: false,
      nextHandlerCheck: 0
    };
  }
  getDevice(id) {
    const device = this.devices.get(id);
    if (!device) {
      throw new Error("This Tasker device is no longer configured.");
    }
    return device;
  }
  enqueue(device, operation) {
    const result = device.queue.then(() => {
      if (this.abort.signal.aborted || device.abort.signal.aborted) {
        throw new Error("The Tasker device is no longer available.");
      }
      return operation();
    });
    device.queue = result.then(
      () => void 0,
      () => void 0
    );
    return result;
  }
  client(device) {
    return new import_protocol.TaskerClient(device.endpoint, device.abort.signal);
  }
  validateProtocol(hello) {
    if (hello.protocolVersion !== import_protocol.protocolVersion) {
      throw new Error(
        hello.protocolVersion > import_protocol.protocolVersion ? "This Tasker project requires a newer ioBroker.tasker adapter." : "The Tasker project uses an incompatible protocol. Import the current project."
      );
    }
  }
  async readHello(device) {
    var _a;
    const hello = await this.client(device).hello();
    if (hello.deviceId !== device.id) {
      throw new Error("This address belongs to a different Tasker device.");
    }
    const path = `${devicePath(device.id)}.info`;
    const notice = (0, import_project.projectNotice)(hello, this.release);
    if (((_a = device.project) == null ? void 0 : _a.version) !== hello.projectVersion || device.project.notice !== notice) {
      await Promise.all([
        this.write(`${path}.projectVersion`, String(hello.projectVersion)),
        this.write(`${path}.projectUpdateAvailable`, hello.projectVersion < import_project.taskerProjectVersion),
        this.write(`${path}.projectReimportRequired`, (0, import_project.needsProjectReimport)(notice)),
        this.write(`${path}.projectNotice`, notice)
      ]);
      device.project = { version: hello.projectVersion, notice };
    }
    this.validateProtocol(hello);
    return hello;
  }
  getProjectStatus(id) {
    return this.getDevice(id).project;
  }
  async saveDevice(device) {
    const { id, endpoint, settings } = device;
    const path = devicePath(id);
    const object = await this.getObjectAsync(path);
    const existing = (object == null ? void 0 : object.type) === "device" ? object : void 0;
    await this.setObjectAsync(path, {
      ...existing,
      type: "device",
      common: { ...existing == null ? void 0 : existing.common, name: settings.name },
      native: {
        ...existing == null ? void 0 : existing.native,
        host: endpoint.host,
        port: endpoint.port,
        encryptedToken: this.encrypt(endpoint.token),
        enabled: settings.enabled,
        tasks: settings.tasks,
        displayOn: settings.displayOn,
        displayOff: settings.displayOff
      }
    });
  }
  async addDevice(endpoint, name) {
    if (!this.initialized || this.abort.signal.aborted) {
      throw new Error("The adapter is not ready.");
    }
    const hello = await new import_protocol.TaskerClient(endpoint, this.abort.signal).hello();
    this.validateProtocol(hello);
    const id = hello.deviceId;
    if (this.devices.has(id) || this.adding.has(id)) {
      throw new Error("This Tasker device is already configured.");
    }
    const device = this.makeDevice(id, endpoint, { name, enabled: true, tasks: [], displayOn: "", displayOff: "" });
    this.adding.add(id);
    try {
      await this.saveDevice(device);
      await this.createDeviceStates(device);
      this.devices.set(id, device);
      this.pollDevice(device);
    } catch (error) {
      await this.delObjectAsync(devicePath(id), { recursive: true }).catch(
        (reason) => this.log.warn(errorMessage(reason))
      );
      throw error;
    } finally {
      this.adding.delete(id);
    }
  }
  async editDevice(id, endpoint, name) {
    const device = this.getDevice(id);
    await this.enqueue(device, async () => {
      const next = { ...endpoint, token: endpoint.token || device.endpoint.token };
      const old = device.endpoint;
      if (old.host !== next.host || old.port !== next.port || old.token !== next.token) {
        const hello = await new import_protocol.TaskerClient(next, device.abort.signal).hello();
        if (hello.deviceId !== id) {
          throw new Error("This address belongs to a different Tasker device.");
        }
        this.validateProtocol(hello);
      }
      const settings = { ...device.settings, name };
      await this.saveDevice({ ...device, endpoint: next, settings });
      device.endpoint = next;
      device.settings = settings;
      device.nextHandlerCheck = 0;
    });
    this.pollDevice(device);
  }
  async toggleDevice(id) {
    const device = this.getDevice(id);
    await this.enqueue(device, async () => {
      const settings = { ...device.settings, enabled: !device.settings.enabled };
      await this.saveDevice({ ...device, settings });
      device.settings = settings;
      if (!settings.enabled) {
        await this.setOnline(device, false);
      }
    });
    this.pollDevice(device);
  }
  async removeDevice(id) {
    const device = this.getDevice(id);
    await this.enqueue(device, async () => {
      await this.delObjectAsync(devicePath(id), { recursive: true });
      device.abort.abort();
      this.devices.delete(id);
      await this.updateConnection();
    });
  }
  async testDevice(id) {
    const device = this.getDevice(id);
    return this.enqueue(device, async () => {
      try {
        const hello = await this.readHello(device);
        await this.recordHello(device, hello);
        return hello.handlerVersion;
      } catch (error) {
        await this.setOnline(device, false);
        await this.recordError(device, error);
        throw error;
      }
    });
  }
  async retryUpdate(id) {
    const device = this.getDevice(id);
    await this.enqueue(device, () => this.refresh(device, true));
  }
  async listTasks(id) {
    const device = this.getDevice(id);
    return this.enqueue(device, async () => {
      if (!device.settings.enabled) {
        throw new Error("Enable the device first.");
      }
      const hello = await this.readHello(device);
      if (hello.handlerVersion === 0) {
        await this.refresh(device, true);
      }
      return this.client(device).listTasks();
    });
  }
  async configureTasks(id, tasks, displayOn, displayOff) {
    const device = this.getDevice(id);
    await this.enqueue(device, async () => {
      await this.readHello(device);
      const available = new Set(await this.client(device).listTasks());
      if ([...tasks, displayOn, displayOff].some((task) => task && !available.has(task))) {
        throw new Error("The approved task list changed. Load the tasks again.");
      }
      const settings = { ...device.settings, tasks: [...new Set(tasks)], displayOn, displayOff };
      await this.saveDevice({ ...device, settings });
      device.settings = settings;
      await this.syncControls(device, await this.getAdapterObjectsAsync());
    });
  }
  async setStateObject(id, common) {
    await this.extendObjectAsync(id, { type: "state", common, native: {} });
  }
  async createDeviceStates(device) {
    const path = devicePath(device.id);
    for (const [id, name] of [
      ["info", "Device diagnostics"],
      ["status", "Observed status"],
      ["control", "Commands"],
      ["tasks", "Tasker tasks"]
    ]) {
      await this.setObjectNotExistsAsync(`${path}.${id}`, { type: "channel", common: { name }, native: {} });
    }
    await Promise.all([
      ...Object.entries(diagnostics).map(
        ([id, common]) => this.setStateObject(`${path}.info.${id}`, { ...common, read: true, write: false })
      ),
      this.setStateObject(`${path}.status.display`, {
        name: "Actual screen state",
        role: "indicator",
        type: "boolean",
        read: true,
        write: false
      })
    ]);
    await this.write(`${path}.info.projectLatestVersion`, String(import_project.taskerProjectVersion));
  }
  async syncControls(device, objects) {
    const path = devicePath(device.id);
    const prefix = `${this.namespace}.${path}.`;
    const display = Boolean(device.settings.displayOn && device.settings.displayOff);
    const taskIds = new Set(device.settings.tasks.map(import_protocol.taskId));
    const obsolete = Object.keys(objects).filter((id) => {
      if (!id.startsWith(prefix)) {
        return false;
      }
      const relative = id.slice(prefix.length);
      return relative === "control.display" ? !display : relative.startsWith("tasks.") && !taskIds.has(relative.slice(6));
    });
    await Promise.all([
      ...obsolete.map((id) => this.delObjectAsync(id)),
      ...device.settings.tasks.map(
        (task) => this.setStateObject(`${path}.tasks.${(0, import_protocol.taskId)(task)}`, {
          name: task.slice(import_protocol.taskPrefix.length),
          role: "button",
          type: "boolean",
          read: false,
          write: true
        })
      ),
      ...display ? [
        this.setStateObject(`${path}.control.display`, {
          name: "Set display",
          role: "switch",
          type: "boolean",
          read: true,
          write: true
        })
      ] : []
    ]);
  }
  write(id, value) {
    return this.setStateChangedAsync(id, value, true);
  }
  async setOnline(device, online) {
    const changed = device.online !== online;
    device.online = online;
    await this.write(`${devicePath(device.id)}.info.online`, online);
    if (changed) {
      await this.updateConnection();
    }
  }
  updateConnection() {
    const operation = this.connectionWrite.then(
      () => this.write(
        "info.connection",
        [...this.devices.values()].some((device) => device.online)
      )
    );
    this.connectionWrite = operation.catch(() => void 0);
    return operation;
  }
  async recordHello(device, hello) {
    var _a;
    const path = `${devicePath(device.id)}.info`;
    await this.setOnline(device, device.settings.enabled);
    await Promise.all([
      this.setStateAsync(`${path}.lastSeen`, Date.now(), true),
      this.write(`${path}.handlerVersion`, hello.handlerVersion ? String(hello.handlerVersion) : ""),
      this.write(`${path}.updateAvailable`, Boolean(this.release && this.release.version > hello.handlerVersion))
    ]);
    device.app = hello.taskerApp;
    await this.writeAppStates(device);
    if (((_a = device.app) == null ? void 0 : _a.edition) === "direct" && Date.now() >= this.nextAppCheck && !this.appCheck && !this.abort.signal.aborted) {
      void this.checkTaskerAppUpdates().catch(
        (error) => this.log.debug(`Tasker update check: ${errorMessage(error)}`)
      );
    }
  }
  async writeAppStates(device) {
    var _a, _b, _c, _d, _e;
    const path = `${devicePath(device.id)}.info`;
    const release = ((_a = device.app) == null ? void 0 : _a.edition) === "direct" ? this.appRelease : void 0;
    const update = release && device.app ? (0, import_app_updates.hasNewerTaskerApp)(device.app.version, release.version) : null;
    await Promise.all([
      this.write(`${path}.taskerVersion`, (_c = (_b = device.app) == null ? void 0 : _b.version) != null ? _c : ""),
      this.write(`${path}.taskerLatestVersion`, (_d = release == null ? void 0 : release.version) != null ? _d : ""),
      this.write(`${path}.taskerUpdateAvailable`, update),
      this.write(`${path}.taskerDownloadUrl`, update ? (_e = release == null ? void 0 : release.url) != null ? _e : "" : "")
    ]);
  }
  checkTaskerAppUpdates() {
    var _a;
    (_a = this.appCheck) != null ? _a : this.appCheck = this.fetchAppRelease().finally(() => {
      this.appCheck = void 0;
    });
    return this.appCheck;
  }
  async fetchAppRelease() {
    this.nextAppCheck = Date.now() + 60 * 60 * 1e3;
    const release = await (0, import_app_updates.fetchDirectRelease)(this.abort.signal);
    this.appRelease = release;
    this.nextAppCheck = Date.now() + 24 * 60 * 60 * 1e3;
    await Promise.all(
      [...this.devices.values()].map(
        (device) => this.enqueue(device, () => this.writeAppStates(device)).catch((error) => {
          if (!device.abort.signal.aborted && !this.abort.signal.aborted) {
            this.log.warn(errorMessage(error));
          }
        })
      )
    );
    return release;
  }
  pollDevices() {
    for (const device of this.devices.values()) {
      this.pollDevice(device);
    }
  }
  pollDevice(device) {
    if (device.refreshing || !device.settings.enabled || this.abort.signal.aborted) {
      return;
    }
    device.refreshing = true;
    void this.enqueue(device, () => this.refresh(device)).catch((error) => this.recordError(device, error)).catch((error) => this.log.warn(errorMessage(error))).finally(() => {
      device.refreshing = false;
    });
  }
  async refresh(device, force = false) {
    if (!device.settings.enabled) {
      if (force) {
        throw new Error("Enable the device first.");
      }
      return;
    }
    let hello;
    try {
      hello = await this.readHello(device);
    } catch (error) {
      await this.setOnline(device, false);
      throw error;
    }
    const reconnected = !device.online;
    await this.recordHello(device, hello);
    const release = this.release;
    const client = this.client(device);
    let updateError;
    if (release && hello.handlerVersion < release.version) {
      if (hello.projectVersion < release.minProjectVersion) {
        updateError = new Error("Import the current Tasker project before installing its handler.");
      } else if (reconnected || force || Date.now() >= device.nextHandlerCheck) {
        device.nextHandlerCheck = Date.now() + 3e5;
        try {
          await client.install(release);
          hello = await this.readHello(device);
          await this.recordHello(device, hello);
          if (hello.handlerVersion !== release.version) {
            throw new Error("Tasker did not activate the requested handler version.");
          }
        } catch (error) {
          updateError = error instanceof Error ? error : new Error(errorMessage(error));
        }
      }
    }
    if (hello.handlerVersion) {
      await this.write(`${devicePath(device.id)}.status.display`, await client.status());
    }
    if (updateError) {
      await this.recordError(device, updateError);
      throw updateError;
    }
    if (!hello.handlerVersion) {
      throw new Error("No Tasker handler is installed.");
    }
    if (!release || hello.handlerVersion >= release.version) {
      await this.write(`${devicePath(device.id)}.info.lastError`, "");
    }
  }
  async recordError(device, error) {
    if (!this.abort.signal.aborted && !device.abort.signal.aborted) {
      await this.write(`${devicePath(device.id)}.info.lastError`, errorMessage(error));
    }
  }
  async onStateChange(id, state) {
    if (!state || state.ack || typeof state.val !== "boolean") {
      return;
    }
    const [root, deviceId, channel, action, extra] = id.slice(this.namespace.length + 1).split(".");
    const device = this.devices.get(deviceId);
    if (root !== "devices" || extra || !(device == null ? void 0 : device.settings.enabled)) {
      return;
    }
    const isDisplay = channel === "control" && action === "display";
    try {
      await this.enqueue(device, async () => {
        const settings = device.settings;
        const task = isDisplay && settings.displayOn && settings.displayOff ? state.val ? settings.displayOn : settings.displayOff : channel === "tasks" && state.val === true ? settings.tasks.find((name) => (0, import_protocol.taskId)(name) === action) : void 0;
        if (!settings.enabled || !task) {
          return;
        }
        await this.readHello(device);
        const client = this.client(device);
        await client.run(task);
        const current = await this.getForeignStateAsync(id);
        if (current && !current.ack && current.val === state.val && current.ts === state.ts && current.from === state.from) {
          await this.setForeignStateAsync(id, state.val, true);
        }
        if (isDisplay) {
          await this.write(`${devicePath(device.id)}.status.display`, await client.status());
        }
      });
    } catch (error) {
      await this.recordError(device, error);
    }
  }
  async onUnload(callback) {
    this.abort.abort();
    if (this.timer) {
      this.clearInterval(this.timer);
    }
    try {
      for (const device of this.devices.values()) {
        device.abort.abort();
      }
      await Promise.allSettled([...this.devices.values()].map((device) => device.queue));
      await Promise.allSettled([...this.devices.values()].map((device) => this.setOnline(device, false)));
      await this.setStateAsync("info.connection", false, true);
    } finally {
      callback();
    }
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  Tasker
});
//# sourceMappingURL=adapter.js.map
