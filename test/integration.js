const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const { tests } = require('@iobroker/testing');
const { loadRelease, taskId } = require('../build/lib/protocol');
const { taskerProjectVersion } = require('../build/lib/project');

const release = loadRelease(path.join(__dirname, '..', 'tasker'));
const token = 'ab'.repeat(32);
const tasks = ['Wake screen', 'Lock screen', 'Play music', 'ioBroker: Existing automation', 'Read notifications'];
const deviceIds = ['5861dc5a-30d6-4df1-b90d-524102feb258', 'f1ba4068-f52d-40df-b49d-96cc7cca1a2a'];
const downloadArchive = 'https://tasker.joaoapps.com/releases/direct/';

async function phone(deviceId, edition, projectVersion, handlerVersion = 0) {
    const device = {
        deviceId,
        projectVersion,
        handlerVersion,
        highestHandlerVersion: handlerVersion,
        updates: 0,
        updateAttempts: 0,
        display: false,
        calls: [],
        offline: false,
        tasksOffline: false,
        displayChecks: 0,
    };
    device.server = createServer(async (request, response) => {
        if (device.offline) {
            request.socket.destroy();
            return;
        }
        if (request.url !== '/iobroker' || request.headers.authorization !== `Bearer ${token}`) {
            response.writeHead(401).end();
            return;
        }
        const chunks = [];
        for await (const chunk of request) {
            chunks.push(chunk);
        }
        const { op, manifest, signature, script, task } = JSON.parse(Buffer.concat(chunks).toString());
        const result = { ok: true };
        switch (op) {
            case 'hello':
                Object.assign(result, {
                    deviceId,
                    projectVersion: device.projectVersion,
                    protocolVersion: 1,
                    handlerVersion: device.handlerVersion,
                    highestHandlerVersion: device.highestHandlerVersion,
                    taskerApp: { edition, version: '6.6.18' },
                });
                break;
            case 'update':
                device.updateAttempts++;
                assert.equal(manifest, release.manifest);
                assert.equal(signature, release.signature);
                assert.equal(script, release.script);
                assert(device.projectVersion >= release.minProjectVersion);
                if (release.version <= device.highestHandlerVersion) {
                    response.statusCode = 409;
                    Object.assign(result, {
                        ok: false,
                        error: 'Increase the handler version before installing again.',
                    });
                    break;
                }
                device.handlerVersion = release.version;
                device.highestHandlerVersion = release.version;
                device.updates++;
                break;
            case 'status':
                device.displayChecks++;
                result.display = device.display;
                break;
            case 'listTasks':
                if (device.tasksOffline) {
                    request.socket.destroy();
                    return;
                }
                result.tasks = tasks;
                break;
            case 'run':
                if (!tasks.includes(task)) {
                    response.statusCode = 404;
                    Object.assign(result, { ok: false, error: 'Task is missing.' });
                    break;
                }
                if (task === device.rejectedTask) {
                    response.statusCode = 500;
                    Object.assign(result, { ok: false, error: 'Tasker could not perform the requested task.' });
                    break;
                }
                device.calls.push(task);
                if (task === tasks[0] || task === tasks[1]) {
                    device.display = task === tasks[0];
                }
                break;
            default:
                throw new Error(`Unexpected Tasker operation ${op}`);
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(result));
    });
    await new Promise(resolve => device.server.listen(0, '127.0.0.1', resolve));
    device.port = device.server.address().port;
    return device;
}

async function until(predicate, message) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await predicate()) {
            return;
        }
        await delay(100);
    }
    assert.fail(message);
}

function adapterMessages(harness) {
    return (command, payload = {}) =>
        new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`No reply to ${command}`)), 10_000);
            harness.sendTo('tasker.0', command, payload, response => {
                clearTimeout(timeout);
                resolve(response);
            });
        });
}

function adapterPreload(source) {
    return {
        NODE_OPTIONS:
            `${process.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(source)}`.trim(),
    };
}

// Use a released controller with a working first-install database setup.
tests.integration(path.join(__dirname, '..'), {
    controllerVersion: '7.2.5',
    defineAdditionalTests({ suite }) {
        suite('Tasker initialization', getHarness => {
            let device;
            after(async () => {
                if (device) {
                    await new Promise(resolve => device.server.close(resolve));
                }
            });
            it('pairs a phone when the request starts during adapter initialization', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                device = await phone(deviceIds[0], 'play', taskerProjectVersion, release.version);
                const paused = 'Pairing regression test paused adapter initialization';
                const pauseInitialization = `
                    import { createRequire } from 'node:module';
                    const require = createRequire(process.argv[1]);
                    const { Tasker } = require('./lib/adapter');
                    const { promise: pairingStarted, resolve: resumeInitialization } = Promise.withResolvers();
                    const onReady = Tasker.prototype.onReady;
                    Tasker.prototype.onReady = async function () {
                        console.log(${JSON.stringify(paused)});
                        await pairingStarted;
                        return onReady.call(this);
                    };
                    const addDevice = Tasker.prototype.addDevice;
                    Tasker.prototype.addDevice = function (...args) {
                        // Enter the real pairing method before releasing the startup gate.
                        const pairing = addDevice.apply(this, args);
                        resumeInitialization();
                        return pairing;
                    };
                `;
                await harness.startAdapter(adapterPreload(pauseInitialization));
                await until(() => harness.hasLog(paused), 'adapter did not reach the initialization gate');
                await harness.enableSendTo();

                const send = adapterMessages(harness);
                assert.equal((await send('dm:instanceInfo')).apiVersion, 'v3');
                const dialog = await send('dm:instanceAction', { actionId: 'newDevice' });
                assert.equal(dialog.type, 'form');
                const name = 'Pairing during initialization';
                const result = await send('dm:actionProgress', {
                    origin: dialog.origin,
                    data: { name, host: '127.0.0.1', port: device.port, token },
                });
                assert.equal(result.type, 'result', result.message);
                assert.equal(result.result.refresh, true);
                const object = await harness.objects.getObjectAsync(`tasker.0.devices.${device.deviceId}`);
                assert.equal(object.common.name, name);
            });
        });

        suite('Tasker device management', getHarness => {
            const phones = [];
            after(async () => {
                await Promise.all(phones.map(device => new Promise(resolve => device.server.close(resolve))));
            });
            it('pairs two phones and handles controls, updates and help over the actual adapter message bus', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('tasker', { native: { pollInterval: 5 } });
                const config = await harness.getAdapterConfig();
                assert.equal(config.common.supportedMessages.deviceManager, true);
                assert.equal(config.common.supportedMessages.help, true);
                const mockArchive = `
                    const fetchOriginal = globalThis.fetch;
                    globalThis.fetch = (input, init) => input === ${JSON.stringify(downloadArchive)}
                        ? Promise.resolve(new Response('<a href="Tasker.6.7.8.apk">6.7.8</a>'))
                        : fetchOriginal(input, init);
                `;
                await harness.startAdapter(adapterPreload(mockArchive));
                await until(
                    async () => Boolean(await harness.objects.getObjectAsync('tasker.0.devices')),
                    'adapter did not start',
                );
                await harness.enableSendTo();

                const send = adapterMessages(harness);
                const progress = (dialog, values = {}) =>
                    send('dm:actionProgress', { origin: dialog.origin, ...values });
                const deviceAction = (device, actionId) =>
                    send('dm:deviceAction', { deviceId: device.deviceId, actionId });
                const runTask = (device, task) => send('runTask', { deviceId: device.deviceId, task });
                const fullId = (device, relative) =>
                    `tasker.0.devices.${device.deviceId}${relative ? '.' + relative : ''}`;
                const state = (device, relative) => harness.states.getStateAsync(fullId(device, relative));
                const value = async (device, relative) => (await state(device, relative))?.val;

                const help = await send('help');
                assert.deepEqual(help.commands, [
                    { command: 'help', write: false },
                    { command: 'runTask', write: true },
                ]);
                assert.match(help.help, /tasker\.0\.devices\.<deviceId>/);
                assert.match(help.help, /interval is 5 seconds/);
                assert.equal((await send('dm:instanceInfo')).apiVersion, 'v3');

                const direct = await phone(deviceIds[0], 'direct', taskerProjectVersion);
                phones.push(direct);
                const previousHandlerVersion = release.version - 1;
                const tablet = await phone(deviceIds[1], 'play', release.minProjectVersion - 1, previousHandlerVersion);
                phones.push(tablet);
                for (const [device, name] of [
                    [direct, 'Mi 8'],
                    [tablet, 'Tablet'],
                ]) {
                    const dialog = await send('dm:instanceAction', { actionId: 'newDevice' });
                    assert.equal(dialog.type, 'form');
                    const result = await progress(dialog, {
                        data: { name, host: '127.0.0.1', port: device.port, token },
                    });
                    assert.equal(result.type, 'result', result.message);
                    assert.equal(result.result.refresh, true);
                    const object = await harness.objects.getObjectAsync(fullId(device));
                    assert.equal(object.common.name, name);
                    assert(object.native.encryptedToken);
                    assert(!JSON.stringify(object).includes(token));
                }
                const devices = await send('dm:loadDevices');
                assert.equal(devices.total, 2);
                assert.equal(devices.add.length, 2);
                assert.deepEqual(await send('help'), help);
                assert.equal(direct.calls.length + tablet.calls.length, 0);

                await until(
                    async () => (await value(direct, 'info.handlerVersion')) === String(release.version),
                    'handler was not installed',
                );
                await until(
                    async () =>
                        (await value(direct, 'info.taskerVersion')) === '6.6.18' &&
                        (await value(direct, 'info.taskerLatestVersion')) === '6.7.8' &&
                        (await value(direct, 'info.taskerUpdateAvailable')) === true &&
                        (await value(direct, 'info.taskerDownloadUrl')) === `${downloadArchive}Tasker.6.7.8.apk`,
                    'direct APK update states did not reach the expected values',
                );
                assert.equal(await value(direct, 'info.lastCommandError'), '');
                await until(
                    async () => (await value(tablet, 'info.projectReimportRequired')) === true,
                    'tablet did not report the required project reimport',
                );
                const oldProject = await deviceAction(tablet, 'tasks');
                assert.equal(oldProject.type, 'message');
                assert.match(JSON.stringify(oldProject.message), /Import Tasker project v\d+/);
                assert.equal(tablet.updateAttempts, 0);
                tablet.projectVersion = taskerProjectVersion;
                assert.equal((await deviceAction(tablet, 'update')).result?.refresh, 'devices');
                await until(
                    async () => (await value(tablet, 'info.handlerVersion')) === String(release.version),
                    'tablet did not activate the bundled handler',
                );
                assert.equal(await value(tablet, 'info.projectVersion'), String(taskerProjectVersion));
                assert.equal(await value(tablet, 'info.projectReimportRequired'), false);
                assert.equal(await value(tablet, 'info.taskerUpdateAvailable'), null);
                assert.equal(tablet.updates, 1);

                direct.tasksOffline = true;
                const connection = await deviceAction(direct, 'testConnection');
                assert.equal(connection.type, 'message');
                assert.match(JSON.stringify(connection.message), /Could not connect.*\(listTasks\)/);
                assert.equal(await value(direct, 'info.online'), false);
                assert.match(await value(direct, 'info.lastError'), /Could not connect.*\(listTasks\)/);
                direct.tasksOffline = false;
                const reconnected = await deviceAction(direct, 'testConnection');
                assert.equal(reconnected.type, 'message');
                assert.match(JSON.stringify(reconnected.message), /Tasker ✓/);
                assert.equal(await value(direct, 'info.online'), true);
                assert.equal(await value(direct, 'info.lastError'), '');

                assert.deepEqual(await runTask(direct, tasks[4]), { ok: true });
                assert.deepEqual(direct.calls, [tasks[4]]);
                const missing = await runTask(direct, 'No such task');
                assert.equal(missing.ok, false);
                assert.match(missing.error, /Task is missing/);
                const invalid = await runTask(direct, '');
                assert.equal(invalid.ok, false);
                assert.match(invalid.error, /exact Tasker task name/);
                assert(!(await harness.objects.getObjectAsync(fullId(direct, 'control.display'))));
                assert(!(await harness.objects.getObjectAsync(fullId(direct, 'status.display'))));
                await harness.states.setStateAsync(fullId(direct, 'control.runTask'), { val: tasks[3], ack: false });
                await until(
                    async () => (await state(direct, 'control.runTask'))?.ack === true,
                    'named command not acknowledged',
                );
                assert.deepEqual(direct.calls, [tasks[4], tasks[3]]);

                for (const device of phones) {
                    const dialog = await deviceAction(device, 'tasks');
                    assert.equal(dialog.type, 'form', dialog.message);
                    assert(JSON.stringify(dialog).includes('Play music'));
                    assert(JSON.stringify(dialog).includes('ioBroker: Existing automation'));
                    assert(!Object.hasOwn(dialog.form.schema.items, 'displayOn'));
                    assert(!Object.hasOwn(dialog.form.schema.items, 'displayOff'));
                    const result = await progress(dialog, {
                        data: { [`task_${taskId(tasks[2])}`]: true },
                    });
                    assert.equal(result.result.refresh, 'devices');
                }
                const music = `tasks.${taskId(tasks[2])}`;
                assert(!(await harness.objects.getObjectAsync(fullId(direct, `tasks.${taskId(tasks[3])}`))));
                await harness.states.setStateAsync(fullId(direct, music), { val: true, ack: false });
                await until(() => direct.calls.length === 3, 'music task did not run');
                await harness.states.setStateAsync(fullId(direct, music), { val: true, ack: false });
                await until(() => direct.calls.length === 4, 'repeated task press was lost');
                assert.deepEqual(direct.calls, [tasks[4], tasks[3], tasks[2], tasks[2]]);
                assert.deepEqual(tablet.calls, []);

                direct.rejectedTask = tasks[2];
                await harness.states.setStateAsync(fullId(direct, music), { val: true, ack: false });
                await until(
                    async () => /Play music.*HTTP 500/.test((await value(direct, 'info.lastCommandError')) ?? ''),
                    'Tasker rejection did not report a command error',
                );
                const failedTask = await value(direct, 'info.lastCommandError');
                const lastContact = await value(direct, 'info.lastSeen');
                await until(
                    async () => (await value(direct, 'info.lastSeen')) > lastContact,
                    'device did not report another successful poll',
                );
                assert.equal(await value(direct, 'info.lastError'), '');
                assert.equal(await value(direct, 'info.lastCommandError'), failedTask);
                assert.equal((await state(direct, music)).ack, false);

                tablet.offline = true;
                await harness.states.setStateAsync(fullId(tablet, 'control.runTask'), { val: tasks[4], ack: false });
                await until(
                    async () =>
                        /Read notifications.*Could not connect/.test(
                            (await value(tablet, 'info.lastCommandError')) ?? '',
                        ),
                    'failed named command did not report a connection error',
                );
                await until(
                    () => harness.hasLog('"Read notifications" failed on "Tablet": Could not connect', 'warn'),
                    'failed named command did not log its device, command and error',
                );
                assert.equal((await state(tablet, 'control.runTask')).ack, false);
                await harness.states.setStateAsync(fullId(tablet, music), { val: true, ack: false });
                await until(
                    () => harness.hasLog('"Play music" failed on "Tablet": Could not connect', 'warn'),
                    'failed task command did not log its device, command and error',
                );
                await until(
                    async () => (await value(tablet, 'info.online')) === false,
                    'disconnection was not reported',
                );
                assert.equal((await harness.states.getStateAsync('tasker.0.info.connection')).val, true);
                tablet.handlerVersion = previousHandlerVersion;
                tablet.offline = false;
                await until(
                    async () => /rolled back a handler/.test((await value(tablet, 'info.lastError')) ?? ''),
                    'rollback was not reported after reconnection',
                );
                assert.equal(await value(tablet, 'info.online'), true);
                assert.equal(
                    await value(tablet, 'info.handlerVersion'),
                    tablet.handlerVersion ? String(tablet.handlerVersion) : '',
                );
                assert.equal(await value(tablet, 'info.updateAvailable'), false);
                assert.equal(tablet.updateAttempts, 1);
                assert.deepEqual(tablet.calls, []);

                const unassign = await deviceAction(direct, 'tasks');
                const unassigned = await progress(unassign, {
                    data: { [`task_${taskId(tasks[2])}`]: false },
                });
                assert.equal(unassigned.result.refresh, 'devices');
                assert(!(await harness.objects.getObjectAsync(fullId(direct, music))));
                assert(!(await harness.objects.getObjectAsync(fullId(direct, 'control.display'))));

                const saved = await harness.objects.getObjectAsync(fullId(direct));
                assert.deepEqual(saved.native.tasks, []);
                assert(!Object.hasOwn(saved.native, 'displayOn'));
                assert(!Object.hasOwn(saved.native, 'displayOff'));
                assert.equal(direct.displayChecks + tablet.displayChecks, 0);
                assert.equal(direct.updates, 1);
            });
        });

        suite('Existing display mappings', getHarness => {
            let device;
            after(async () => {
                if (device) {
                    await new Promise(resolve => device.server.close(resolve));
                }
            });
            it('restores a previously configured display switch alongside generic task commands', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                device = await phone(deviceIds[0], 'play', taskerProjectVersion, release.version);
                const fullId = `tasker.0.devices.${device.deviceId}`;
                await harness.objects.setObjectAsync(fullId, {
                    type: 'device',
                    common: { name: 'Existing phone' },
                    native: {
                        host: '127.0.0.1',
                        port: device.port,
                        encryptedToken: await harness.encryptValue(token),
                        enabled: true,
                        tasks: [tasks[2]],
                        displayOn: tasks[0],
                        displayOff: tasks[1],
                    },
                });
                await harness.startAdapter();
                await until(
                    async () => (await harness.states.getStateAsync(`${fullId}.info.online`))?.val === true,
                    'existing phone did not come online',
                );
                assert(await harness.objects.getObjectAsync(`${fullId}.control.runTask`));
                await harness.states.setStateAsync(`${fullId}.control.display`, { val: true, ack: false });
                await until(
                    async () => (await harness.states.getStateAsync(`${fullId}.status.display`))?.val === true,
                    'existing display switch did not run its saved task',
                );
                assert.deepEqual(device.calls, [tasks[0]]);
                assert.equal((await harness.states.getStateAsync(`${fullId}.control.display`))?.ack, true);
            });
        });
    },
});
