const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const { tests } = require('@iobroker/testing');
const { loadRelease, taskId } = require('../build/lib/protocol');
const { taskerProjectVersion } = require('../build/lib/project');

const bundleDirectory = path.join(__dirname, '..', 'tasker');
const release = loadRelease(bundleDirectory);
const legacyRelease = loadRelease(bundleDirectory, 'legacy');
const token = 'ab'.repeat(32);
const musicTask = 'Play music';
const prefixedTask = 'ioBroker: Existing automation';
const notificationTask = 'Read notifications';
const calendarTask = 'Open calendar';
const photoTask = 'Archiv öffnen 📷';
const deviceIds = ['5861dc5a-30d6-4df1-b90d-524102feb258', 'f1ba4068-f52d-40df-b49d-96cc7cca1a2a'];
const downloadArchive = 'https://tasker.joaoapps.com/releases/direct/';

async function phone(deviceId, edition, projectVersion, handlerVersion = 0, tasks = []) {
    const device = {
        deviceId,
        projectVersion,
        handlerVersion,
        highestHandlerVersion: handlerVersion,
        helloRequests: 0,
        updates: 0,
        updateAttempts: 0,
        sentProjects: 0,
        tasks,
        calls: [],
        offline: false,
        tasksOffline: false,
    };
    let lastResponse;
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
        const { op, manifest, signature, script, task, saveProject } = JSON.parse(Buffer.concat(chunks).toString());
        if (
            device.resetImmediateRequests &&
            lastResponse &&
            performance.now() - lastResponse.at < 200 &&
            ((lastResponse.op === 'hello' && (op === 'update' || op === 'listTasks' || saveProject === true)) ||
                (lastResponse.op === 'update' && op === 'hello'))
        ) {
            request.socket.destroy();
            return;
        }
        const result = { ok: true };
        const bundled = device.projectVersion === 1 ? legacyRelease : release;
        switch (op) {
            case 'hello':
                device.helloRequests++;
                await device.onHello?.();
                Object.assign(result, {
                    deviceId: device.reportedId ?? deviceId,
                    projectVersion: device.projectVersion,
                    protocolVersion: 1,
                    handlerVersion: device.handlerVersion,
                    highestHandlerVersion: device.highestHandlerVersion,
                    taskerApp: { edition, version: '6.6.18' },
                });
                break;
            case 'update':
                device.updateAttempts++;
                assert.equal(manifest, bundled.manifest);
                assert.equal(signature, bundled.signature);
                assert.equal(script, bundled.script);
                assert(device.projectVersion >= bundled.minProjectVersion);
                if (device.interruptUpdate) {
                    request.socket.destroy();
                    return;
                }
                if (device.rejectUpdate) {
                    response.statusCode = 422;
                    Object.assign(result, { ok: false, error: 'The candidate handler failed its self-test.' });
                    break;
                }
                if (bundled.version <= device.highestHandlerVersion) {
                    response.statusCode = 409;
                    Object.assign(result, {
                        ok: false,
                        error: 'Increase the handler version before installing again.',
                    });
                    break;
                }
                device.handlerVersion = bundled.version;
                device.highestHandlerVersion = bundled.version;
                device.updates++;
                break;
            case 'listTasks':
                if (device.tasksOffline) {
                    if (device.disconnectOnList) {
                        device.offline = true;
                    }
                    request.socket.destroy();
                    return;
                }
                result.tasks = tasks;
                break;
            case 'status':
                assert.equal(saveProject, true);
                assert([release.version, legacyRelease.version].includes(device.handlerVersion));
                if (device.saveDelay) {
                    await delay(device.saveDelay);
                }
                device.sentProjects++;
                result.projectPath = 'Download/Tasker.prj.xml';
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
                try {
                    await device.onRun?.(task);
                } catch (error) {
                    response.statusCode = 500;
                    Object.assign(result, { ok: false, error: String(error) });
                    break;
                }
                device.calls.push(task);
                break;
            default:
                throw new Error(`Unexpected Tasker operation ${op}`);
        }
        response.setHeader('content-type', 'application/json');
        lastResponse = { op, at: performance.now() };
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
    return (command, payload = {}, responseDeadline = 10_000) =>
        new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`No reply to ${command}`)), responseDeadline);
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
                const reservation = createServer();
                await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
                const phoneReceiverPort = reservation.address().port;
                await new Promise(resolve => reservation.close(resolve));
                await harness.changeAdapterConfig('tasker', { native: { pollInterval: 5, phoneReceiverPort } });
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
                const progress = (dialog, values = {}, responseDeadline) =>
                    send('dm:actionProgress', { origin: dialog.origin, ...values }, responseDeadline);
                const deviceAction = (device, actionId, responseDeadline) =>
                    send('dm:deviceAction', { deviceId: device.deviceId, actionId }, responseDeadline);
                const adminResponseDeadline = 5_000;
                const finishProgress = async (opening, minimumUpdates = 0) => {
                    let reply = await opening;
                    assert.equal(reply.type, 'progress');
                    assert.equal(reply.progress.open, true);
                    let updates = 0;
                    do {
                        reply = await progress(reply, {}, adminResponseDeadline);
                        assert.equal(reply.type, 'progress');
                        if (reply.progress.open !== false) {
                            assert.equal(reply.progress.indeterminate, true);
                            updates++;
                        }
                    } while (reply.progress.open !== false);
                    assert(updates >= minimumUpdates, 'missing updates while the progress dialog was open');
                    return progress(reply, {}, adminResponseDeadline);
                };
                const sendProjectFromDialog = (dialog, minimumUpdates) =>
                    finishProgress(progress(dialog, { data: {} }, adminResponseDeadline), minimumUpdates);
                const sendProjectFromCard = device =>
                    finishProgress(deviceAction(device, 'sendTaskerProject', adminResponseDeadline));
                const updateHandler = device => finishProgress(deviceAction(device, 'update', adminResponseDeadline));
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

                const direct = await phone(deviceIds[0], 'direct', taskerProjectVersion, 0, [
                    musicTask,
                    prefixedTask,
                    notificationTask,
                ]);
                phones.push(direct);
                const previousHandlerVersion = 1;
                const tablet = await phone(deviceIds[1], 'play', 1, 8, [calendarTask, photoTask]);
                tablet.resetImmediateRequests = true;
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
                const directCard = devices.add.find(card => card.id === direct.deviceId);
                assert.equal(directCard.update, undefined);
                assert.deepEqual(
                    directCard.indicators.map(({ text, actionId, value: { stateId } }) => [text.en, actionId, stateId]),
                    [
                        ['Handler update', 'update', fullId(direct, 'info.updateAvailable')],
                        ['Tasker project', 'showTaskerProject', fullId(direct, 'info.projectNotice')],
                        ['Tasker app', 'downloadTaskerApp', fullId(direct, 'info.taskerUpdateAvailable')],
                    ],
                );
                assert.deepEqual(await send('help'), help);
                assert.equal(direct.calls.length + tablet.calls.length, 0);

                await until(
                    async () => (await value(direct, 'info.updateAvailable')) === true,
                    'new phone did not report the available handler',
                );
                const tasksBeforeInstall = await deviceAction(direct, 'tasks');
                assert.match(tasksBeforeInstall.message, /Choose Handler update/);
                await progress(tasksBeforeInstall);
                assert.equal(direct.updateAttempts, 0);
                assert.equal(direct.handlerVersion, 0);
                assert.equal((await updateHandler(direct)).result?.refresh, 'devices');
                assert.equal(direct.handlerVersion, release.version);
                await until(
                    async () =>
                        (await value(direct, 'info.taskerVersion')) === '6.6.18' &&
                        (await value(direct, 'info.taskerLatestVersion')) === '6.7.8' &&
                        (await value(direct, 'info.taskerUpdateAvailable')) === true &&
                        (await value(direct, 'info.taskerDownloadUrl')) === `${downloadArchive}Tasker.6.7.8.apk`,
                    'direct APK update states did not reach the expected values',
                );
                assert.equal(await value(direct, 'info.lastCommandError'), '');

                const events = await deviceAction(direct, 'phoneEvents');
                assert.equal(events.type, 'form');
                assert.equal(
                    (await progress(events, { data: { events: 'battery:number\ncar_connected:boolean' } })).result?.refresh,
                    'devices',
                );
                const postEvent = (body, bearer = token, signal) =>
                    fetch(`http://127.0.0.1:${phoneReceiverPort}/iobroker/${direct.deviceId}/events`, {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify(body),
                        signal,
                    });
                assert.equal((await postEvent({ event: 'battery', value: 42 }, 'cd'.repeat(32))).status, 401);
                assert.equal((await postEvent({ event: 'battery', value: '42' })).status, 400);
                assert.equal((await postEvent({ event: 'unknown', value: 42 })).status, 404);
                assert.equal((await postEvent({ event: 'battery', value: 'x'.repeat(9000) })).status, 413);
                assert.equal((await postEvent({ event: 'battery', value: 42 })).status, 204);
                assert.equal((await postEvent({ event: 'car_connected', value: false })).status, 204);
                assert.equal(await value(direct, 'events.battery'), 42);
                assert.equal((await state(direct, 'events.car_connected')).ack, true);
                assert.equal(await value(direct, 'events.car_connected'), false);

                const checkIn = (body = {}, bearer = token, signal) =>
                    fetch(`http://127.0.0.1:${phoneReceiverPort}/iobroker/${direct.deviceId}/check-in`, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${bearer}`,
                            'Content-Type': 'application/json',
                            'X-Forwarded-For': '192.0.2.1',
                        },
                        body: JSON.stringify(body),
                        signal,
                    });
                assert.equal((await checkIn()).status, 403);
                const addressForm = await deviceAction(direct, 'settings');
                assert.equal(addressForm.type, 'form');
                const savedAddress = await progress(addressForm, {
                    data: { name: 'Mi 8', host: 'localhost', port: direct.port, recoverAddress: true },
                });
                assert.equal(savedAddress.result?.refresh, 'devices');
                const directObject = () => harness.objects.getObjectAsync(fullId(direct));
                assert.equal((await directObject()).native.host, 'localhost');
                assert.equal((await checkIn({}, 'cd'.repeat(32))).status, 401);
                assert.equal((await checkIn({ host: '192.0.2.1' })).status, 400);
                direct.reportedId = tablet.deviceId;
                assert.equal((await checkIn()).status, 409);
                assert.equal((await directObject()).native.host, 'localhost');
                direct.reportedId = undefined;
                direct.onRun = async () => {
                    const probeStarted = Promise.withResolvers();
                    const finishProbe = Promise.withResolvers();
                    direct.onHello = async () => {
                        delete direct.onHello;
                        probeStarted.resolve();
                        await finishProbe.promise;
                    };
                    const first = checkIn({}, token, AbortSignal.timeout(8_000));
                    try {
                        await Promise.race([probeStarted.promise, first]);
                        const second = await checkIn({}, token, AbortSignal.timeout(4_000));
                        assert.equal(second.status, 204);
                        assert.equal((await directObject()).native.host, '127.0.0.1');
                    } finally {
                        finishProbe.resolve();
                        assert.equal((await first).status, 204);
                    }
                };
                assert.deepEqual(await runTask(direct, notificationTask), { ok: true });
                delete direct.onRun;
                assert.deepEqual(direct.calls.splice(0), [notificationTask]);
                const recovered = await directObject();
                assert.equal(recovered.native.host, '127.0.0.1');
                assert.equal(recovered.native.port, direct.port);
                assert.equal(recovered.native.recoverAddress, true);
                direct.reportedId = tablet.deviceId;
                assert.equal((await checkIn()).status, 409);
                assert.equal((await directObject()).native.host, recovered.native.host);
                direct.reportedId = undefined;
                assert.equal((await checkIn()).status, 204);

                await until(
                    async () => (await value(tablet, 'info.projectReimportRequired')) === true,
                    'tablet did not report the required project reimport',
                );
                const projectBeforeUpdate = await deviceAction(tablet, 'showTaskerProject');
                assert.deepEqual(projectBeforeUpdate.form.buttons, ['close']);
                assert.match(projectBeforeUpdate.form.schema.items.sendRequirement.text.en, /Handler update/);
                await progress(projectBeforeUpdate);
                assert.equal(tablet.updateAttempts, 0);
                assert.equal(tablet.handlerVersion, 8);
                const handlerUpdate = await updateHandler(tablet);
                assert.equal(handlerUpdate.type, 'result');
                assert.equal(handlerUpdate.result.refresh, 'devices');
                for (const action of ['tasks', 'showTaskerProject']) {
                    const oldProject = await deviceAction(tablet, action);
                    assert.equal(oldProject.type, 'form', oldProject.message);
                    const items = oldProject.form.schema.items;
                    assert.equal(oldProject.form.buttons[0].label.de, 'Ans Handy senden');
                    assert.equal(items.download.type, 'staticLink');
                    assert.equal(items.download.href, '/adapter/tasker/Tasker.prj.xml');
                    assert.equal(items.download.target, '_blank');
                    assert.match(items.reason.text.en, /Installed project v1/);
                    assert.match(items.removeProject.text.en, /Delete, then Delete Contents/);
                    assert.match(items.removeProject.text.de, /Delete, dann Delete Contents/);
                    assert.match(items.importProject.text.en, /Import Project/);
                    assert.match(items.setup.text.de, /ioBroker Setup/);
                    assert.match(items.reload.text.de, /Tasks laden/);
                    assert.equal((await progress(oldProject)).result?.refresh, 'none');
                }
                assert.equal(tablet.updateAttempts, 1);
                assert.equal(tablet.sentProjects, 0);
                tablet.handlerVersion = legacyRelease.version - 1;
                await until(
                    async () => /rolled back a handler/.test(await value(tablet, 'info.lastError')),
                    'tablet did not report the v1 rollback during polling',
                );
                const importRecovery = `Import the bundled Tasker project v${taskerProjectVersion}, then retry the handler update.`;
                assert.equal(await value(tablet, 'info.lastError'), `Tasker rolled back a handler. ${importRecovery}`);
                const retryAfterRollback = await updateHandler(tablet);
                assert.equal(retryAfterRollback.type, 'message');
                assert.equal(retryAfterRollback.message, `Tasker rolled back a handler. ${importRecovery}`);
                await progress(retryAfterRollback);

                tablet.highestHandlerVersion = release.version;
                const retryWithoutNewerHandler = await updateHandler(tablet);
                assert.equal(retryWithoutNewerHandler.type, 'message');
                assert.equal(
                    retryWithoutNewerHandler.message,
                    `Tasker rolled back a handler. Install an adapter with a handler revision newer than ${release.version}.`,
                );
                await progress(retryWithoutNewerHandler);
                tablet.highestHandlerVersion = legacyRelease.version;
                tablet.handlerVersion = legacyRelease.version;

                const updateDialog = await deviceAction(tablet, 'tasks');
                tablet.saveDelay = 6_200;
                const sent = await sendProjectFromDialog(updateDialog, 1);
                tablet.saveDelay = 0;
                assert.equal(sent.type, 'message');
                assert.match(sent.message.de, /Download\/Tasker\.prj\.xml/);
                assert.equal((await progress(sent)).result?.refresh, 'none');
                assert.equal(await value(tablet, 'info.projectVersion'), '1');
                assert.equal(await value(tablet, 'info.handlerVersion'), String(legacyRelease.version));
                assert.equal(await value(tablet, 'info.projectReimportRequired'), true);
                const unsupported = await runTask(tablet, calendarTask);
                assert.match(unsupported.error, /Import Tasker project v2/);
                assert.equal(tablet.calls.length, 0);
                tablet.projectVersion = taskerProjectVersion;
                await until(
                    async () => (await value(tablet, 'info.projectVersion')) === String(taskerProjectVersion),
                    'poll did not notice the new project',
                );
                assert.equal(tablet.updateAttempts, 1);
                await send('dm:loadDevices');

                tablet.rejectUpdate = true;
                const rejectedUpdate = await updateHandler(tablet);
                assert.match(rejectedUpdate.message, /candidate handler failed its self-test/);
                await progress(rejectedUpdate);
                const sentAfterRejection = await sendProjectFromCard(tablet);
                assert.match(sentAfterRejection.message.de, /Download\/Tasker\.prj\.xml/);
                await progress(sentAfterRejection);
                assert.equal(tablet.handlerVersion, legacyRelease.version);
                assert.equal(tablet.updateAttempts, 2);
                assert.equal(tablet.sentProjects, 2);

                tablet.rejectUpdate = false;
                tablet.interruptUpdate = true;
                const interruptedUpdate = await updateHandler(tablet);
                assert.match(interruptedUpdate.message, /Could not connect.*\(update\)/);
                await progress(interruptedUpdate);
                const sentAfterInterruption = await sendProjectFromCard(tablet);
                assert.match(sentAfterInterruption.message.de, /Download\/Tasker\.prj\.xml/);
                await progress(sentAfterInterruption);
                assert.equal(tablet.handlerVersion, legacyRelease.version);
                assert.equal(tablet.updateAttempts, 3);
                assert.equal(tablet.sentProjects, 3);
                tablet.interruptUpdate = false;

                assert.equal((await updateHandler(tablet)).result?.refresh, 'devices');
                await send('dm:loadDevices');
                const sentFromCard = await sendProjectFromCard(tablet);
                assert.equal(sentFromCard.type, 'message');
                assert.match(sentFromCard.message.de, /Download\/Tasker\.prj\.xml/);
                assert.equal((await progress(sentFromCard)).result?.refresh, 'devices');
                await until(
                    async () => (await value(tablet, 'info.handlerVersion')) === String(release.version),
                    'tablet did not activate the bundled handler',
                );
                assert.equal(await value(tablet, 'info.projectVersion'), String(taskerProjectVersion));
                assert.equal(await value(tablet, 'info.projectReimportRequired'), false);
                assert.equal(await value(tablet, 'info.taskerUpdateAvailable'), null);
                assert.equal(tablet.updates, 2);
                assert.equal(tablet.sentProjects, 4);

                const currentProject = await deviceAction(tablet, 'showTaskerProject');
                assert.equal(currentProject.type, 'form');
                assert.equal(currentProject.form.buttons[0].label.de, 'Ans Handy senden');
                assert.equal(currentProject.form.ignoreApplyDisabled, true);
                assert.equal((await progress(currentProject)).result?.refresh, 'none');
                assert.equal(tablet.sentProjects, 4);
                const sendDialog = await deviceAction(tablet, 'showTaskerProject');
                const sentFromDialog = await sendProjectFromDialog(sendDialog);
                assert.equal(sentFromDialog.type, 'message');
                assert.match(sentFromDialog.message.de, /Download\/Tasker\.prj\.xml/);
                assert.equal((await progress(sentFromDialog)).result?.refresh, 'none');
                assert.equal(tablet.sentProjects, 5);

                const findTablet = async () =>
                    (await send('dm:loadDevices')).add.find(card => card.id === tablet.deviceId);
                tablet.handlerVersion = legacyRelease.version;
                const rolledBackTasks = await deviceAction(tablet, 'tasks');
                assert.equal(rolledBackTasks.type, 'message');
                assert.match(rolledBackTasks.message, /rolled back a handler/);
                await progress(rolledBackTasks);
                assert((await findTablet()).actions.some(action => action.id === 'sendTaskerProject'));
                const fallbackProject = await deviceAction(tablet, 'showTaskerProject');
                assert.equal(fallbackProject.form.buttons[0].label.de, 'Ans Handy senden');
                const sentFromFallback = await sendProjectFromDialog(fallbackProject);
                assert.match(sentFromFallback.message.de, /Download\/Tasker\.prj\.xml/);
                await progress(sentFromFallback);
                assert.equal(tablet.sentProjects, 6);
                assert((await findTablet()).actions.some(action => action.id === 'sendTaskerProject'));
                tablet.handlerVersion = release.version + 1;
                tablet.highestHandlerVersion = tablet.handlerVersion;
                const differentHandler = await sendProjectFromCard(tablet);
                assert.equal(differentHandler.type, 'message');
                assert.match(differentHandler.message, /active Tasker handler differs from the bundle/);
                await progress(differentHandler);
                assert.equal(tablet.sentProjects, 6);
                assert(!(await findTablet()).actions.some(action => action.id === 'sendTaskerProject'));
                tablet.handlerVersion = release.version;
                tablet.highestHandlerVersion = release.version;
                tablet.projectVersion = 1;
                const downgradeConnection = await deviceAction(tablet, 'testConnection');
                await progress(downgradeConnection);
                const downgradedProject = await deviceAction(tablet, 'showTaskerProject');
                assert.equal(downgradedProject.form.buttons[0].label.de, 'Ans Handy senden');
                const sentAfterDowngrade = await sendProjectFromDialog(downgradedProject);
                assert.match(sentAfterDowngrade.message.de, /Download\/Tasker\.prj\.xml/);
                await progress(sentAfterDowngrade);
                assert.equal(tablet.sentProjects, 7);
                assert.equal(tablet.updateAttempts, 4);
                assert.match((await runTask(tablet, calendarTask)).error, /Import Tasker project v2/);
                tablet.projectVersion = taskerProjectVersion;

                direct.tasksOffline = true;
                const failedTaskList = await deviceAction(direct, 'tasks');
                assert.equal(failedTaskList.type, 'message');
                assert.match(failedTaskList.message, /Could not connect.*\(listTasks\).*before HTTP response headers/);
                await progress(failedTaskList);
                assert.equal(await value(direct, 'info.online'), true);
                const connection = await deviceAction(direct, 'testConnection');
                assert.equal(connection.type, 'message');
                assert.match(connection.message, /Tasker ✓/);
                assert.equal(await value(direct, 'info.online'), true);
                assert.match(await value(direct, 'info.lastError'), /Could not connect.*\(listTasks\)/);
                await progress(connection);
                direct.disconnectOnList = true;
                const lostConnection = await deviceAction(direct, 'tasks');
                assert.match(lostConnection.message, /Could not connect.*\((?:listTasks|hello)\)/);
                await progress(lostConnection);
                assert.equal(direct.offline, true);
                assert.equal(await value(direct, 'info.online'), false);
                direct.disconnectOnList = false;
                direct.tasksOffline = false;
                direct.offline = false;

                direct.onRun = async () => {
                    const report = await postEvent({ event: 'battery', value: 43 }, token, AbortSignal.timeout(5_000));
                    assert.equal(report.status, 204);
                };
                assert.deepEqual(await runTask(direct, notificationTask), { ok: true });
                delete direct.onRun;
                assert.equal(await value(direct, 'events.battery'), 43);
                assert.deepEqual(direct.calls, [notificationTask]);
                const missing = await runTask(direct, calendarTask);
                assert.equal(missing.ok, false);
                assert.match(missing.error, /Task is missing/);
                const invalid = await runTask(direct, '');
                assert.equal(invalid.ok, false);
                assert.match(invalid.error, /exact Tasker task name/);
                await harness.states.setStateAsync(fullId(direct, 'control.runTask'), {
                    val: prefixedTask,
                    ack: false,
                });
                await until(
                    async () => (await state(direct, 'control.runTask'))?.ack === true,
                    'named command not acknowledged',
                );
                assert.deepEqual(direct.calls, [notificationTask, prefixedTask]);

                const selected = [
                    [direct, musicTask],
                    [tablet, calendarTask],
                ];
                for (const [device, task] of selected) {
                    const dialog = await deviceAction(device, 'tasks');
                    assert.equal(dialog.type, 'form', dialog.message);
                    const items = dialog.form.schema.items;
                    assert.deepEqual(
                        Object.keys(items).sort(),
                        ['note', ...device.tasks.map(name => `task_${taskId(name)}`)].sort(),
                    );
                    for (const name of device.tasks) {
                        assert.equal(items[`task_${taskId(name)}`].label, name);
                        assert.equal(items[`task_${taskId(name)}`].type, 'checkbox');
                    }
                    const result = await progress(dialog, {
                        data: { [`task_${taskId(task)}`]: true },
                    });
                    assert.equal(result.result.refresh, 'devices');
                }
                const configured = await send('dm:loadDevices');
                for (const [device, task] of selected) {
                    const card = configured.add.find(item => item.id === device.deviceId);
                    assert.deepEqual(
                        card.controls.map(({ id, type, label }) => ({ id, type, label })),
                        [{ id: taskId(task), type: 'button', label: task }],
                    );
                    const clicked = await send('dm:deviceControl', {
                        deviceId: device.deviceId,
                        controlId: taskId(task),
                        state: true,
                    });
                    assert.equal(clicked.type, 'result');
                    await until(
                        async () => (await state(device, `tasks.${taskId(task)}`))?.ack === true,
                        `button for ${task} did not run`,
                    );
                }
                const music = `tasks.${taskId(musicTask)}`;
                assert(!(await harness.objects.getObjectAsync(fullId(direct, `tasks.${taskId(prefixedTask)}`))));
                await harness.states.setStateAsync(fullId(direct, music), { val: true, ack: false });
                await until(() => direct.calls.length === 4, 'repeated task press was lost');
                assert.deepEqual(direct.calls, [notificationTask, prefixedTask, musicTask, musicTask]);
                assert.deepEqual(tablet.calls, [calendarTask]);

                direct.rejectedTask = musicTask;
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
                await harness.states.setStateAsync(fullId(tablet, 'control.runTask'), { val: photoTask, ack: false });
                await until(
                    async () =>
                        /Archiv öffnen.*Could not connect/.test((await value(tablet, 'info.lastCommandError')) ?? ''),
                    'failed named command did not report a connection error',
                );
                await until(
                    () => harness.hasLog('"Archiv öffnen 📷" failed on "Tablet": Could not connect', 'warn'),
                    'failed named command did not log its device, command and error',
                );
                assert.equal((await state(tablet, 'control.runTask')).ack, false);
                await harness.states.setStateAsync(fullId(tablet, `tasks.${taskId(calendarTask)}`), {
                    val: true,
                    ack: false,
                });
                await until(
                    () => harness.hasLog('"Open calendar" failed on "Tablet": Could not connect', 'warn'),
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
                assert(!(await findTablet()).actions.some(action => action.id === 'sendTaskerProject'));
                const rollbackDialog = await deviceAction(tablet, 'showTaskerProject');
                assert.deepEqual(rollbackDialog.form.buttons, ['close']);
                assert.equal(rollbackDialog.form.schema.items.download.href, '/adapter/tasker/Tasker.prj.xml');
                await progress(rollbackDialog);
                assert.equal(tablet.updateAttempts, 4);
                assert.deepEqual(tablet.calls, [calendarTask]);

                tablet.projectVersion = 1;
                tablet.handlerVersion = 1;
                tablet.highestHandlerVersion = 1;
                tablet.interruptUpdate = true;
                const failedManualUpdate = await updateHandler(tablet);
                assert.match(failedManualUpdate.message, /Could not connect.*\(update\)/);
                const { manifest, signature, script } = legacyRelease;
                const updateBytes = Buffer.byteLength(JSON.stringify({ manifest, signature, script, op: 'update' }));
                assert.match(
                    failedManualUpdate.message,
                    new RegExp(
                        `\\[(?:UND_ERR_SOCKET|ECONNRESET), before HTTP response headers, ${updateBytes}-byte request, \\d+ ms\\]`,
                    ),
                );
                assert(!failedManualUpdate.message.includes(token));
                await progress(failedManualUpdate);
                assert.equal(await value(tablet, 'info.online'), true);
                assert.equal(tablet.updateAttempts, 5);
                const helloRequests = tablet.helloRequests;
                await until(() => tablet.helloRequests > helloRequests, 'tablet was not polled again');
                // Wait for that poll to finish before checking whether it retried the update.
                const tabletConnection = await deviceAction(tablet, 'testConnection');
                assert.match(tabletConnection.message, /Tasker ✓.*Handler 1/);
                await progress(tabletConnection);
                assert.equal(tablet.updateAttempts, 5);

                const unassign = await deviceAction(direct, 'tasks');
                const unassigned = await progress(unassign, {
                    data: { [`task_${taskId(musicTask)}`]: false },
                });
                assert.equal(unassigned.result.refresh, 'devices');
                assert(!(await harness.objects.getObjectAsync(fullId(direct, music))));

                const saved = await harness.objects.getObjectAsync(fullId(direct));
                assert.deepEqual(saved.native.tasks, []);
                assert.equal(direct.updates, 1);
            });
        });
    },
});
