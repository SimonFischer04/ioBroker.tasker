import * as utils from '@iobroker/adapter-core';
import type { Server } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {} from './adapter-config';
import { TaskerDeviceManagement } from './device-management';
import { getAdapterHelp } from './help';
import {
    createPhoneReceiver,
    formatEventDefinitions,
    matchesPhoneToken,
    parseEventDefinitions,
    type EventDefinition,
    type PhoneRequest,
} from './phone-events';
import { fetchDirectRelease, hasNewerTaskerApp, type TaskerAppRelease } from './app-updates';
import {
    minProjectVersionForTasks,
    needsProjectReimport,
    projectNotice,
    TaskerProjectImportRequiredError,
    taskerProjectVersion,
    type ProjectNotice,
} from './project';
import {
    deviceIdPattern,
    isRecord,
    isTaskName,
    loadRelease,
    protocolVersion,
    TaskerClient,
    TaskerConnectionError,
    taskId,
} from './protocol';
import type { Endpoint, Hello, Release, ReleaseVariant, TaskerApp } from './protocol';

type DeviceSettings = {
    name: string;
    enabled: boolean;
    tasks: string[];
    events: EventDefinition[];
    recoverAddress: boolean;
};

type Device = {
    id: string;
    endpoint: Endpoint;
    settings: DeviceSettings;
    online: boolean;
    queues: { commands: Promise<void>; events: Promise<void> };
    checkIns: { lastReceived: number; lastAccepted: number };
    abort: AbortController;
    refreshing: boolean;
    handlerVersion?: number;
    project?: { version: number; notice: ProjectNotice };
    app?: TaskerApp;
};

const devicePath = (id: string): string => `devices.${id}`;
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
// Some Tasker devices reset an HTTP request sent immediately after their previous response.
const taskerRequestPauseMs = 500;

const diagnostics = {
    online: { name: 'Online', type: 'boolean', role: 'indicator.connected' },
    lastSeen: { name: 'Last successful connection', type: 'number', role: 'value.time' },
    lastError: { name: 'Device or handler update error', type: 'string', role: 'text' },
    lastCommandError: { name: 'Last failed command', type: 'string', role: 'text' },
    handlerVersion: { name: 'Installed handler version', type: 'string', role: 'text' },
    updateAvailable: { name: 'Handler update available', type: 'boolean', role: 'indicator' },
    projectVersion: { name: 'Installed Tasker project revision', type: 'string', role: 'text' },
    projectLatestVersion: { name: 'Bundled Tasker project revision', type: 'string', role: 'text' },
    projectUpdateAvailable: { name: 'Tasker project update available', type: 'boolean', role: 'indicator' },
    projectReimportRequired: { name: 'Tasker project reimport required', type: 'boolean', role: 'indicator' },
    projectNotice: { name: 'Tasker project update reason', type: 'string', role: 'text' },
    taskerVersion: { name: 'Installed Tasker app version', type: 'string', role: 'text' },
    taskerLatestVersion: { name: 'Latest stable Tasker direct version', type: 'string', role: 'text' },
    taskerUpdateAvailable: { name: 'Tasker app update available', type: 'boolean', role: 'indicator' },
    taskerDownloadUrl: { name: 'Official Tasker APK download', type: 'string', role: 'text.url' },
} satisfies Record<string, Pick<ioBroker.StateCommon, 'name' | 'type' | 'role'>>;

export class Tasker extends utils.Adapter {
    private readonly devices = new Map<string, Device>();
    private readonly adding = new Set<string>();
    private readonly abort = new AbortController();
    private initialization?: Promise<void>;
    private initialized = false;
    private timer?: ReturnType<Tasker['setInterval']>;
    private phoneReceiver?: Server;
    private readonly releases: Partial<Record<ReleaseVariant, Release>> = {};
    private appRelease?: TaskerAppRelease;
    private appCheck?: Promise<TaskerAppRelease>;
    private nextAppCheck = 0;
    private connectionWrite: Promise<unknown> = Promise.resolve();

    constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'tasker' });
        new TaskerDeviceManagement(this);
        this.on('ready', () => {
            this.initialization = this.onReady();
            void this.initialization.catch(error => this.log.error(errorMessage(error)));
        });
        this.on(
            'stateChange',
            (id, state) => void this.onStateChange(id, state).catch(error => this.log.error(errorMessage(error))),
        );
        this.on('unload', callback => void this.onUnload(callback));
        this.on('message', message => void this.onMessage(message).catch(error => this.log.error(errorMessage(error))));
    }

    private async onMessage(message: ioBroker.Message | null | undefined): Promise<void> {
        if (message?.command === 'help' && message.callback) {
            this.sendTo(
                message.from,
                message.command,
                getAdapterHelp(this.namespace, this.pollInterval),
                message.callback,
            );
        } else if (message?.command === 'runTask') {
            const result = await this.runTaskMessage(message.message);
            if (message.callback) {
                this.sendTo(message.from, message.command, result, message.callback);
            }
        }
    }

    private async runTaskMessage(message: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
        if (!isRecord(message) || typeof message.deviceId !== 'string' || !isTaskName(message.task)) {
            return { ok: false, error: 'Provide the device ID and exact Tasker task name.' };
        }
        const { deviceId, task } = message;
        try {
            await this.initialization;
            const device = this.getDevice(deviceId);
            await this.enqueue(device, () => this.executeTask(device, task));
            return { ok: true };
        } catch (error) {
            return { ok: false, error: errorMessage(error) };
        }
    }

    private get pollInterval(): number {
        const interval = this.config?.pollInterval;
        return typeof interval === 'number' && Number.isFinite(interval) ? Math.min(3600, Math.max(5, interval)) : 30;
    }

    private releaseFor(projectVersion: number | undefined): Release | undefined {
        return this.releases[projectVersion === 1 ? 'legacy' : 'current'];
    }

    private hasBundledProject(handlerVersion: number): boolean {
        return Object.values(this.releases).some(release => release.version === handlerVersion);
    }

    availableHandlerVersion(id: string): string | undefined {
        return this.releaseFor(this.getDevice(id).project?.version)?.version.toString();
    }

    get latestTaskerAppRelease(): TaskerAppRelease | undefined {
        return this.appRelease;
    }

    get managedDevices(): { id: string; settings: DeviceSettings; address: string; app?: TaskerApp }[] {
        return [...this.devices.values()].map(({ id, endpoint, settings, app }) => ({
            id,
            settings,
            app,
            address: `${endpoint.host}:${endpoint.port}`,
        }));
    }

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);
        await this.setObjectNotExistsAsync('devices', {
            type: 'folder',
            common: { name: 'Tasker devices' },
            native: {},
        });
        for (const variant of ['current', 'legacy'] as const) {
            try {
                this.releases[variant] = loadRelease(join(__dirname, '..', '..', 'tasker'), variant);
            } catch (error) {
                this.log.error(`Could not load the ${variant} bundled handler: ${errorMessage(error)}`);
            }
        }
        const objects = await this.getAdapterObjectsAsync();
        const devicePrefix = `${this.namespace}.devices.`;
        for (const [fullId, object] of Object.entries(objects)) {
            const id = fullId.slice(devicePrefix.length);
            if (object.type !== 'device' || !fullId.startsWith(devicePrefix) || !deviceIdPattern.test(id)) {
                continue;
            }
            try {
                const device = this.restoreDevice(id, object);
                await this.createDeviceStates(device);
                await this.syncControls(device, objects);
                await this.syncEvents(device, objects);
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
            this.subscribeStatesAsync('devices.*.control.runTask'),
            this.subscribeStatesAsync('devices.*.tasks.*'),
        ]);
        if (this.abort.signal.aborted) {
            return;
        }
        this.initialized = true;
        this.startPhoneReceiver();
        this.timer = this.setInterval(() => this.pollDevices(), this.pollInterval * 1000);
        this.pollDevices();
    }

    private restoreDevice(id: string, object: ioBroker.AdapterScopedObject): Device {
        const { host, port, encryptedToken, enabled, tasks, phoneEvents, recoverAddress } = object.native;
        if (typeof host !== 'string' || typeof port !== 'number' || typeof encryptedToken !== 'string') {
            throw new Error('Invalid stored device address.');
        }
        const token = this.decrypt(encryptedToken);
        const endpoint = { host, port, token };
        new TaskerClient(endpoint);
        return this.makeDevice(id, endpoint, {
            name: typeof object.common.name === 'string' ? object.common.name : host,
            enabled: enabled !== false,
            tasks: Array.isArray(tasks) ? tasks.filter(isTaskName) : [],
            events: typeof phoneEvents === 'string' ? parseEventDefinitions(phoneEvents) : [],
            recoverAddress: recoverAddress === true,
        });
    }

    private makeDevice(id: string, endpoint: Endpoint, settings: DeviceSettings): Device {
        return {
            id,
            endpoint,
            settings,
            online: false,
            queues: { commands: Promise.resolve(), events: Promise.resolve() },
            checkIns: { lastReceived: 0, lastAccepted: 0 },
            abort: new AbortController(),
            refreshing: false,
        };
    }

    private getDevice(id: string): Device {
        const device = this.devices.get(id);
        if (!device) {
            throw new Error('This Tasker device is no longer configured.');
        }
        return device;
    }

    private enqueue<T>(
        device: Device,
        operation: () => Promise<T>,
        queue: keyof Device['queues'] = 'commands',
    ): Promise<T> {
        const result = device.queues[queue].then(() => {
            if (this.abort.signal.aborted || device.abort.signal.aborted) {
                throw new Error('The Tasker device is no longer available.');
            }
            return operation();
        });
        device.queues[queue] = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    private enqueueDeviceChange<T>(device: Device, operation: () => Promise<T>): Promise<T> {
        return this.enqueue(device, () => this.enqueue(device, operation, 'events'));
    }

    private client(device: Device): TaskerClient {
        return new TaskerClient(device.endpoint, device.abort.signal);
    }

    private async pauseBeforeTaskerRequest(device: Device): Promise<void> {
        await delay(taskerRequestPauseMs, undefined, { signal: device.abort.signal });
    }

    private validateProtocol(hello: Hello): void {
        if (hello.protocolVersion !== protocolVersion) {
            throw new Error(
                hello.protocolVersion > protocolVersion
                    ? 'This Tasker project requires a newer ioBroker.tasker adapter.'
                    : 'The Tasker project uses an incompatible protocol. Import the current project.',
            );
        }
    }

    private async readHello(device: Device): Promise<Hello> {
        const hello = await this.client(device).hello();
        if (hello.deviceId !== device.id) {
            throw new Error('This address belongs to a different Tasker device.');
        }
        const path = `${devicePath(device.id)}.info`;
        const notice = projectNotice(hello, this.releaseFor(hello.projectVersion));
        if (device.project?.version !== hello.projectVersion || device.project?.notice !== notice) {
            await Promise.all([
                this.write(`${path}.projectVersion`, String(hello.projectVersion)),
                this.write(`${path}.projectUpdateAvailable`, hello.projectVersion < taskerProjectVersion),
                this.write(`${path}.projectReimportRequired`, needsProjectReimport(notice)),
                this.write(`${path}.projectNotice`, notice),
            ]);
            device.project = { version: hello.projectVersion, notice };
        }
        this.validateProtocol(hello);
        return hello;
    }

    getProjectStatus(id: string): Device['project'] {
        return this.getDevice(id).project;
    }

    private async saveDevice(device: Device, signal?: AbortSignal): Promise<void> {
        const { id, endpoint, settings } = device;
        const path = devicePath(id);
        const object = await this.getObjectAsync(path);
        const existing = object?.type === 'device' ? object : undefined;
        signal?.throwIfAborted();
        await this.setObjectAsync(path, {
            ...existing,
            type: 'device',
            common: { ...existing?.common, name: settings.name },
            native: {
                ...existing?.native,
                host: endpoint.host,
                port: endpoint.port,
                encryptedToken: this.encrypt(endpoint.token),
                enabled: settings.enabled,
                tasks: settings.tasks,
                phoneEvents: formatEventDefinitions(settings.events),
                recoverAddress: settings.recoverAddress,
            },
        });
    }

    async addDevice(endpoint: Endpoint, name: string): Promise<void> {
        await this.initialization;
        if (!this.initialized || this.abort.signal.aborted) {
            throw new Error('The adapter is not ready.');
        }
        const hello = await new TaskerClient(endpoint, this.abort.signal).hello();
        this.validateProtocol(hello);
        const id = hello.deviceId;
        if (this.devices.has(id) || this.adding.has(id)) {
            throw new Error('This Tasker device is already configured.');
        }
        const device = this.makeDevice(id, endpoint, {
            name,
            enabled: true,
            tasks: [],
            events: [],
            recoverAddress: false,
        });
        this.adding.add(id);
        try {
            await this.saveDevice(device);
            await this.createDeviceStates(device);
            this.devices.set(id, device);
            this.pollDevice(device);
        } catch (error) {
            await this.delObjectAsync(devicePath(id), { recursive: true }).catch(reason =>
                this.log.warn(errorMessage(reason)),
            );
            throw error;
        } finally {
            this.adding.delete(id);
        }
    }

    private async verifyEndpoint(device: Device, endpoint: Endpoint, signal = device.abort.signal): Promise<void> {
        const hello = await new TaskerClient(endpoint, signal).hello();
        if (hello.deviceId !== device.id) {
            throw new Error('This address belongs to a different Tasker device.');
        }
        this.validateProtocol(hello);
    }

    async editDevice(id: string, endpoint: Endpoint, name: string, recoverAddress: boolean): Promise<void> {
        const device = this.getDevice(id);
        await this.enqueue(device, async () => {
            const next = { ...endpoint, token: endpoint.token || device.endpoint.token };
            const old = device.endpoint;
            const connectionChanged = old.host !== next.host || old.port !== next.port || old.token !== next.token;
            if (connectionChanged) {
                await this.verifyEndpoint(device, next);
            }
            await this.enqueue(
                device,
                async () => {
                    const endpoint = connectionChanged ? next : device.endpoint;
                    const settings = { ...device.settings, name, recoverAddress };
                    await this.saveDevice({ ...device, endpoint, settings });
                    device.endpoint = endpoint;
                    device.settings = settings;
                    if (connectionChanged) {
                        // In-flight check-ins used the previous connection settings.
                        device.checkIns = { lastReceived: 0, lastAccepted: 0 };
                    }
                },
                'events',
            );
        });
        this.pollDevice(device);
    }

    async toggleDevice(id: string): Promise<void> {
        const device = this.getDevice(id);
        await this.enqueueDeviceChange(device, async () => {
            const settings = { ...device.settings, enabled: !device.settings.enabled };
            await this.saveDevice({ ...device, settings });
            device.settings = settings;
            if (!settings.enabled) {
                await this.setOnline(device, false);
            }
        });
        this.pollDevice(device);
    }

    async removeDevice(id: string): Promise<void> {
        const device = this.getDevice(id);
        await this.enqueueDeviceChange(device, async () => {
            await this.delObjectAsync(devicePath(id), { recursive: true });
            device.abort.abort();
            this.devices.delete(id);
            await this.updateConnection();
        });
    }

    async testDevice(id: string): Promise<number> {
        const device = this.getDevice(id);
        return this.enqueue(device, async () => {
            try {
                const hello = await this.readHello(device);
                await this.recordHello(device, hello);
                await this.setOnline(device, device.settings.enabled);
                return hello.handlerVersion;
            } catch (error) {
                await this.recordDeviceError(device, error, false);
                throw error;
            }
        });
    }

    async retryUpdate(id: string): Promise<void> {
        const device = this.getDevice(id);
        await this.enqueue(device, () =>
            this.refresh(device, { force: true, checkTasks: false, minimumProjectVersion: 1, installHandler: true }),
        );
    }

    canSendProject(id: string): boolean {
        const device = this.getDevice(id);
        return !!(
            device.settings.enabled &&
            device.project &&
            device.project.notice !== 'protocol' &&
            device.project.notice !== 'adapter' &&
            device.handlerVersion &&
            this.hasBundledProject(device.handlerVersion)
        );
    }

    async sendProject(id: string): Promise<string> {
        const device = this.getDevice(id);
        return this.enqueue(device, async () => {
            if (!device.settings.enabled) {
                throw new Error('Enable the device first.');
            }
            let hello: Hello | undefined;
            try {
                hello = await this.readHello(device);
                await this.recordHello(device, hello);
                if (!this.hasBundledProject(hello.handlerVersion)) {
                    throw new Error(
                        'The active Tasker handler differs from the bundle. Use Handler update if available, or download the XML from the project dialog.',
                    );
                }
                await this.pauseBeforeTaskerRequest(device);
                const path = await this.client(device).saveProject();
                await this.setOnline(device, true);
                await this.clearDeviceError(device, hello);
                return path;
            } catch (error) {
                await this.recordDeviceError(device, error, Boolean(hello));
                throw error;
            }
        });
    }

    async listTasks(id: string): Promise<string[]> {
        const device = this.getDevice(id);
        return this.enqueue(device, () => this.loadTaskChoices(device));
    }

    private async loadTaskChoices(device: Device): Promise<string[]> {
        await this.refresh(device, { force: true, checkTasks: false });
        try {
            return await this.readTaskList(device);
        } catch (error) {
            await this.recordDeviceError(device, error, true);
            throw error;
        }
    }

    private async readTaskList(device: Device): Promise<string[]> {
        await this.pauseBeforeTaskerRequest(device);
        try {
            return await this.client(device).listTasks();
        } catch (error) {
            if (error instanceof TaskerConnectionError) {
                let hello: Hello;
                try {
                    await this.pauseBeforeTaskerRequest(device);
                    hello = await this.readHello(device);
                } catch {
                    throw error;
                }
                await this.recordHello(device, hello);
                // Preserve the task list error, but the verified bridge is still reachable.
                throw new Error(error.message, { cause: error });
            }
            throw error;
        }
    }

    async configureTasks(id: string, tasks: string[]): Promise<void> {
        const device = this.getDevice(id);
        await this.enqueue(device, async () => {
            const available = new Set(await this.loadTaskChoices(device));
            if (tasks.some(task => !available.has(task))) {
                throw new Error('The task list changed. Load the tasks again.');
            }
            const settings = { ...device.settings, tasks: [...new Set(tasks)] };
            const save = async (): Promise<void> => {
                await this.saveDevice({ ...device, settings });
                device.settings = settings;
            };
            await this.enqueue(device, save, 'events');
            await this.syncControls(device, await this.getAdapterObjectsAsync());
        });
    }

    async configurePhoneEvents(id: string, input: string): Promise<void> {
        const events = parseEventDefinitions(input);
        const device = this.getDevice(id);
        await this.enqueueDeviceChange(device, async () => {
            const settings = { ...device.settings, events };
            await this.saveDevice({ ...device, settings });
            device.settings = settings;
            await this.syncEvents(device, await this.getAdapterObjectsAsync());
        });
    }

    private startPhoneReceiver(): void {
        const port = this.config.phoneReceiverPort;
        if (port === undefined || port === 0) {
            return;
        }
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
            this.log.error('Phone receiver port must be between 1 and 65535, or 0 to disable the receiver.');
            return;
        }
        const server = createPhoneReceiver(request => this.receivePhoneRequest(request));
        this.phoneReceiver = server;
        server.on('error', error => this.log.error(`Phone receiver: ${errorMessage(error)}`));
        server.listen(port);
    }

    private async receivePhoneRequest({
        deviceId,
        token,
        action,
        remoteAddress,
        body,
        signal,
    }: PhoneRequest): Promise<number> {
        const device = this.devices.get(deviceId);
        if (!device?.settings.enabled || !matchesPhoneToken(device.endpoint.token, token)) {
            return 401;
        }
        if (!isRecord(body)) {
            return 400;
        }
        if (action === 'check-in') {
            return this.recoverDeviceAddress(device, remoteAddress, body, signal);
        }
        const publish = async (): Promise<number> => {
            if (!device.settings.enabled || !matchesPhoneToken(device.endpoint.token, token)) {
                return 401;
            }
            return this.publishPhoneEvent(device, body);
        };
        return this.enqueue(device, publish, 'events');
    }

    private async publishPhoneEvent(device: Device, { event, value }: Record<string, unknown>): Promise<number> {
        if (typeof event !== 'string') {
            return 400;
        }
        const definition = device.settings.events.find(entry => entry.id === event);
        if (!definition) {
            return 404;
        }
        if (
            (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') ||
            typeof value !== definition.type ||
            (typeof value === 'number' && !Number.isFinite(value))
        ) {
            return 400;
        }
        const id = `${devicePath(device.id)}.events.${event}`;
        const object = await this.getObjectAsync(id);
        if (object?.type !== 'state' || object.common.type !== definition.type) {
            return 503;
        }
        await this.setStateAsync(id, value, true);
        return 204;
    }

    private async recoverDeviceAddress(
        device: Device,
        peer: string | undefined,
        body: Record<string, unknown>,
        requestSignal: AbortSignal,
    ): Promise<number> {
        if (!device.settings.recoverAddress) {
            return 403;
        }
        if (!peer || !isIP(peer) || Object.keys(body).length !== 0) {
            return 400;
        }
        const host = peer.startsWith('::ffff:') && isIP(peer.slice(7)) === 4 ? peer.slice(7) : peer;
        const signal = AbortSignal.any([this.abort.signal, device.abort.signal, requestSignal]);
        signal.throwIfAborted();
        const checkIns = device.checkIns;
        const sequence = ++checkIns.lastReceived;
        const endpoint = { ...device.endpoint, host };
        try {
            await this.verifyEndpoint(device, endpoint, signal);
        } catch {
            return 409;
        }
        // Serialize the saved address with other device settings changes.
        const saveAddress = async (): Promise<number> => {
            signal.throwIfAborted();
            if (!device.settings.enabled) {
                return 401;
            }
            if (!device.settings.recoverAddress) {
                return 403;
            }
            if (device.checkIns !== checkIns) {
                return 409;
            }
            if (device.endpoint.host === host) {
                checkIns.lastAccepted = Math.max(checkIns.lastAccepted, sequence);
                return 204;
            }
            if (sequence < checkIns.lastAccepted) {
                return 409;
            }
            await this.saveDevice({ ...device, endpoint }, signal);
            device.endpoint = endpoint;
            checkIns.lastAccepted = sequence;
            this.log.info(`Updated the address of Tasker device ${JSON.stringify(device.settings.name)} to ${host}.`);
            this.pollDevice(device);
            return 204;
        };
        return this.enqueue(device, saveAddress, 'events');
    }

    private async setStateObject(id: string, common: ioBroker.StateCommon): Promise<void> {
        await this.extendObjectAsync(id, { type: 'state', common, native: {} });
    }

    private async createDeviceStates(device: Device): Promise<void> {
        const path = devicePath(device.id);
        for (const [id, name] of [
            ['info', 'Device diagnostics'],
            ['control', 'Commands'],
            ['tasks', 'Tasker tasks'],
            ['events', 'Phone events'],
        ]) {
            await this.setObjectNotExistsAsync(`${path}.${id}`, { type: 'channel', common: { name }, native: {} });
        }
        await Promise.all([
            ...Object.entries(diagnostics).map(([id, common]) =>
                this.setStateObject(`${path}.info.${id}`, { ...common, read: true, write: false }),
            ),
            this.setStateObject(`${path}.control.runTask`, {
                name: 'Run Tasker task by name',
                role: 'text',
                type: 'string',
                read: true,
                write: true,
            }),
        ]);
        for (const diagnostic of ['lastError', 'lastCommandError']) {
            const id = `${path}.info.${diagnostic}`;
            if (typeof (await this.getStateAsync(id))?.val !== 'string') {
                await this.write(id, '');
            }
        }
        await this.write(`${path}.info.projectLatestVersion`, String(taskerProjectVersion));
    }

    private async syncControls(device: Device, objects: Record<string, ioBroker.AdapterScopedObject>): Promise<void> {
        const path = devicePath(device.id);
        const prefix = `${this.namespace}.${path}.tasks.`;
        const taskIds = new Set(device.settings.tasks.map(taskId));
        const obsolete = Object.keys(objects).filter(
            id => id.startsWith(prefix) && !taskIds.has(id.slice(prefix.length)),
        );
        await Promise.all([
            ...obsolete.map(id => this.delObjectAsync(id)),
            ...device.settings.tasks.map(task =>
                this.setStateObject(`${path}.tasks.${taskId(task)}`, {
                    name: task,
                    role: 'button',
                    type: 'boolean',
                    read: false,
                    write: true,
                }),
            ),
        ]);
    }

    private async syncEvents(device: Device, objects: Record<string, ioBroker.AdapterScopedObject>): Promise<void> {
        const prefix = `${devicePath(device.id)}.events.`;
        const fullPrefix = `${this.namespace}.${prefix}`;
        const events = new Map(device.settings.events.map(entry => [entry.id, entry.type]));
        for (const [fullId, object] of Object.entries(objects)) {
            if (fullId.startsWith(fullPrefix) && object.type === 'state') {
                const type = events.get(fullId.slice(fullPrefix.length));
                if (!type || object.common.type !== type) {
                    await this.delObjectAsync(fullId.slice(this.namespace.length + 1));
                }
            }
        }
        const roles = { number: 'value', boolean: 'indicator', string: 'text' };
        await Promise.all(
            device.settings.events.map(({ id, type }) =>
                this.setStateObject(`${prefix}${id}`, { name: id, role: roles[type], type, read: true, write: false }),
            ),
        );
    }

    private write(id: string, value: ioBroker.StateValue): Promise<unknown> {
        return this.setStateChangedAsync(id, value, true);
    }

    private async setOnline(device: Device, online: boolean): Promise<void> {
        const changed = device.online !== online;
        device.online = online;
        await this.write(`${devicePath(device.id)}.info.online`, online);
        if (changed) {
            await this.updateConnection();
        }
    }

    private updateConnection(): Promise<unknown> {
        const operation = this.connectionWrite.then(() =>
            this.write(
                'info.connection',
                [...this.devices.values()].some(device => device.online),
            ),
        );
        this.connectionWrite = operation.catch(() => undefined);
        return operation;
    }

    private async recordHello(device: Device, hello: Hello): Promise<void> {
        device.handlerVersion = hello.handlerVersion;
        const release = this.releaseFor(hello.projectVersion);
        const path = `${devicePath(device.id)}.info`;
        await Promise.all([
            this.setStateAsync(`${path}.lastSeen`, Date.now(), true),
            this.write(`${path}.handlerVersion`, hello.handlerVersion ? String(hello.handlerVersion) : ''),
            this.write(`${path}.updateAvailable`, Boolean(release && release.version > hello.highestHandlerVersion)),
        ]);
        device.app = hello.taskerApp;
        await this.writeAppStates(device);
        if (
            device.app?.edition === 'direct' &&
            Date.now() >= this.nextAppCheck &&
            !this.appCheck &&
            !this.abort.signal.aborted
        ) {
            void this.checkTaskerAppUpdates().catch(error =>
                this.log.debug(`Tasker update check: ${errorMessage(error)}`),
            );
        }
    }

    private async writeAppStates(device: Device): Promise<void> {
        const path = `${devicePath(device.id)}.info`;
        const release = device.app?.edition === 'direct' ? this.appRelease : undefined;
        const update = release && device.app ? hasNewerTaskerApp(device.app.version, release.version) : null;
        await Promise.all([
            this.write(`${path}.taskerVersion`, device.app?.version ?? ''),
            this.write(`${path}.taskerLatestVersion`, release?.version ?? ''),
            this.write(`${path}.taskerUpdateAvailable`, update),
            this.write(`${path}.taskerDownloadUrl`, update ? (release?.url ?? '') : ''),
        ]);
    }

    checkTaskerAppUpdates(): Promise<TaskerAppRelease> {
        this.appCheck ??= this.fetchAppRelease().finally(() => {
            this.appCheck = undefined;
        });
        return this.appCheck;
    }

    private async fetchAppRelease(): Promise<TaskerAppRelease> {
        this.nextAppCheck = Date.now() + 60 * 60 * 1000;
        const release = await fetchDirectRelease(this.abort.signal);
        this.appRelease = release;
        this.nextAppCheck = Date.now() + 24 * 60 * 60 * 1000;
        await Promise.all(
            [...this.devices.values()].map(device =>
                this.enqueue(device, () => this.writeAppStates(device)).catch(error => {
                    if (!device.abort.signal.aborted && !this.abort.signal.aborted) {
                        this.log.warn(errorMessage(error));
                    }
                }),
            ),
        );
        return release;
    }

    private pollDevices(): void {
        for (const device of this.devices.values()) {
            this.pollDevice(device);
        }
    }

    private pollDevice(device: Device): void {
        if (device.refreshing || !device.settings.enabled || this.abort.signal.aborted) {
            return;
        }
        device.refreshing = true;
        let endpoint = device.endpoint;
        void this.enqueue(device, () => {
            endpoint = device.endpoint;
            return this.refresh(device);
        })
            .catch(error =>
                this.log.debug(`Tasker poll for ${JSON.stringify(device.settings.name)}: ${errorMessage(error)}`),
            )
            .finally(() => {
                device.refreshing = false;
                if (device.endpoint !== endpoint && !device.abort.signal.aborted) {
                    this.pollDevice(device);
                }
            });
    }

    private async refresh(
        device: Device,
        {
            force = false,
            checkTasks = true,
            minimumProjectVersion = minProjectVersionForTasks,
            installHandler = false,
        } = {},
    ): Promise<Hello | undefined> {
        if (!device.settings.enabled) {
            if (force) {
                throw new Error('Enable the device first.');
            }
            return;
        }
        let hello: Hello | undefined;
        try {
            hello = await this.readHello(device);
            await this.recordHello(device, hello);
            const release = this.releaseFor(hello.projectVersion);
            if (release && hello.projectVersion < release.minProjectVersion) {
                throw new TaskerProjectImportRequiredError(device.id, hello.projectVersion, release.minProjectVersion);
            }
            const handler = await this.refreshHandler(device, hello, installHandler);
            if (handler.error) {
                throw handler.error;
            }
            if (handler.hello.projectVersion < minimumProjectVersion) {
                throw new TaskerProjectImportRequiredError(
                    device.id,
                    handler.hello.projectVersion,
                    minimumProjectVersion,
                );
            }
            if (checkTasks && handler.hello.handlerVersion) {
                await this.readTaskList(device);
            }
            if (!handler.hello.handlerVersion) {
                throw new Error('No Tasker handler is installed. Choose Handler update on the device card.');
            }
            await this.setOnline(device, true);
            await this.clearDeviceError(device, handler.hello);
            return handler.hello;
        } catch (error) {
            await this.recordDeviceError(device, error, Boolean(hello));
            throw error;
        }
    }

    private async refreshHandler(
        device: Device,
        hello: Hello,
        installHandler: boolean,
    ): Promise<{ hello: Hello; error?: Error }> {
        const release = this.releaseFor(hello.projectVersion);
        if (!release || hello.handlerVersion >= release.version) {
            return { hello };
        }
        if (release.version <= hello.highestHandlerVersion) {
            const bundledRelease = this.releaseFor(taskerProjectVersion);
            const canRecoverWithImport =
                hello.projectVersion < taskerProjectVersion &&
                bundledRelease &&
                taskerProjectVersion >= bundledRelease.minProjectVersion &&
                bundledRelease.version > hello.highestHandlerVersion;
            const recovery = canRecoverWithImport
                ? `Import the bundled Tasker project v${taskerProjectVersion}, then retry the handler update.`
                : `Install an adapter with a handler revision newer than ${hello.highestHandlerVersion}.`;
            return {
                hello,
                error: new Error(`Tasker rolled back a handler. ${recovery}`),
            };
        }
        if (!installHandler) {
            return { hello };
        }
        try {
            await this.pauseBeforeTaskerRequest(device);
            try {
                await this.client(device).install(release);
            } finally {
                await this.pauseBeforeTaskerRequest(device);
            }
            hello = await this.readHello(device);
            await this.recordHello(device, hello);
            if (hello.handlerVersion !== release.version) {
                throw new Error('Tasker did not activate the requested handler version.');
            }
            return { hello };
        } catch (error) {
            if (error instanceof TaskerConnectionError) {
                try {
                    await this.pauseBeforeTaskerRequest(device);
                    hello = await this.readHello(device);
                } catch {
                    throw error;
                }
                await this.recordHello(device, hello);
                if (hello.handlerVersion === release.version) {
                    return { hello };
                }
                // The authenticated hello succeeded. The transport failure was specific to the update.
                return { hello, error: new Error(error.message, { cause: error }) };
            }
            return { hello, error: error instanceof Error ? error : new Error(errorMessage(error)) };
        }
    }

    private async clearDeviceError(device: Device, hello: Hello): Promise<void> {
        const release = this.releaseFor(hello.projectVersion);
        if (hello.handlerVersion && (!release || hello.handlerVersion >= release.version)) {
            await this.write(`${devicePath(device.id)}.info.lastError`, '');
        }
    }

    private async recordDeviceError(device: Device, error: unknown, reachable: boolean): Promise<void> {
        await this.setOnline(device, device.settings.enabled && reachable && !(error instanceof TaskerConnectionError));
        await this.recordError(device, error);
    }

    private async recordError(
        device: Device,
        error: unknown,
        diagnostic: 'lastError' | 'lastCommandError' = 'lastError',
    ): Promise<void> {
        if (!this.abort.signal.aborted && !device.abort.signal.aborted) {
            await this.write(`${devicePath(device.id)}.info.${diagnostic}`, errorMessage(error));
        }
    }

    private async executeTask(device: Device, task: string): Promise<void> {
        if (!device.settings.enabled) {
            throw new Error('Enable the device first.');
        }
        const client = this.client(device);
        let verified = false;
        try {
            const hello = await this.readHello(device);
            verified = true;
            // Project v1 can only execute names approved by its installed bridge.
            if (hello.projectVersion < minProjectVersionForTasks && !task.startsWith('ioBroker: ')) {
                throw new TaskerProjectImportRequiredError(device.id, hello.projectVersion, minProjectVersionForTasks);
            }
            await client.run(task);
        } catch (error) {
            const label = JSON.stringify(task);
            const reason = errorMessage(error);
            this.log.warn(`Tasker command ${label} failed on ${JSON.stringify(device.settings.name)}: ${reason}`);
            if (!verified || error instanceof TaskerConnectionError) {
                await this.recordDeviceError(device, error, verified);
            }
            await this.recordError(device, `${label}: ${reason}`, 'lastCommandError');
            throw error;
        }
        await this.setOnline(device, true);
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack) {
            return;
        }
        const [root, deviceId, channel, action, extra] = id.slice(this.namespace.length + 1).split('.');
        const device = this.devices.get(deviceId);
        if (root !== 'devices' || extra || !device?.settings.enabled) {
            return;
        }
        try {
            await this.enqueue(device, async () => {
                const settings = device.settings;
                let task: string | undefined;
                if (channel === 'control' && action === 'runTask' && isTaskName(state.val)) {
                    task = state.val;
                } else if (channel === 'tasks' && state.val === true) {
                    task = settings.tasks.find(name => taskId(name) === action);
                }
                if (!settings.enabled || !task) {
                    return;
                }
                try {
                    await this.executeTask(device, task);
                } catch {
                    // executeTask records the failure. Keep the command unacknowledged.
                    return;
                }
                const current = await this.getForeignStateAsync(id);
                if (
                    current &&
                    !current.ack &&
                    current.val === state.val &&
                    current.ts === state.ts &&
                    current.from === state.from
                ) {
                    await this.setForeignStateAsync(id, state.val, true);
                }
            });
        } catch (error) {
            await this.recordError(device, error);
        }
    }

    private async onUnload(callback: () => void): Promise<void> {
        this.abort.abort();
        this.phoneReceiver?.close();
        this.phoneReceiver?.closeAllConnections();
        if (this.timer) {
            this.clearInterval(this.timer);
        }
        try {
            for (const device of this.devices.values()) {
                device.abort.abort();
            }
            await Promise.allSettled([...this.devices.values()].flatMap(device => Object.values(device.queues)));
            await Promise.allSettled([...this.devices.values()].map(device => this.setOnline(device, false)));
            await this.setStateAsync('info.connection', false, true);
        } finally {
            callback();
        }
    }
}
