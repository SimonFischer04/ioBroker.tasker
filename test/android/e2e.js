const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { tests } = require('@iobroker/testing');
const { TaskerClient, loadRelease, taskId } = require('../../build/lib/protocol');
const { handlerIncludesCurrentProject, taskerProjectVersion } = require('../../build/lib/project');

const root = path.join(__dirname, '../..');
const legacyProject = process.env.TASKER_E2E_PROJECT === 'legacy';
const bundleDirectory = path.join(root, 'tasker');
const release = loadRelease(bundleDirectory, legacyProject ? 'legacy' : 'current');
const projectCanBeSent = handlerIncludesCurrentProject(release, legacyProject ? 'legacy' : 'current');
const installedProjectVersion = legacyProject ? 1 : taskerProjectVersion;
const serial = process.env.ANDROID_SERIAL;
const port = Number(process.env.TASKER_E2E_PORT);
assert.match(serial ?? '', /^emulator-\d+$/);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const token = readFileSync(process.env.TASKER_E2E_TOKEN_FILE, 'ascii');
const endpoint = { host: '127.0.0.1', port, token };
const marker = 'Smoke marker';
const unselectedTask = 'Smoke unselected task';
const legacyTask = 'ioBroker: Smoke legacy task';
const parameterTask = 'Smoke parameters';

function adb(...args) {
    return execFileSync('adb', ['-s', serial, ...args], { timeout: 15_000, encoding: 'utf8' });
}

function assertFileMatches(file, expected) {
    // adb exec-out quotes each remote argument itself, including filenames with spaces.
    const received = execFileSync('adb', ['-s', serial, 'exec-out', 'cat', file], { timeout: 15_000 });
    const sha256 = value => createHash('sha256').update(value).digest('hex');
    assert.equal(sha256(received), sha256(expected), `Unexpected contents in ${file}`);
}

function hasTaskerFile(name) {
    const file = `/data/user/0/net.dinglisch.android.taskerm/files/${name}`;
    const result = spawnSync('adb', ['-s', serial, 'shell', 'test', '-f', file], { timeout: 15_000 });
    assert.ifError(result.error);
    return result.status === 0;
}

async function until(predicate, message) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return;
        }
        await delay(200);
    }
    assert.fail(message);
}

tests.integration(root, {
    controllerVersion: '7.2.5',
    defineAdditionalTests({ suite }) {
        suite('Tasker on Android', getHarness => {
            it('pairs, verifies signatures, saves the project and runs tasks by name or button', async function () {
                this.timeout(240_000);

                const client = new TaskerClient(endpoint);
                const hello = await client.hello();
                assert.equal(hello.projectVersion, installedProjectVersion);
                assert.equal(hello.handlerVersion, 0);
                assert.equal(hello.taskerApp?.version, process.env.TASKER_APK_VERSION);
                assert.equal(hello.taskerApp?.edition, 'play');
                await assert.rejects(
                    new TaskerClient({ ...endpoint, token: '00'.repeat(32) }).hello(),
                    /rejected.*token/,
                );
                await assert.rejects(client.install({ ...release, signature: 'YQ==' }), /HTTP 422/);
                let initialHandlerVersion = 0;
                if (legacyProject) {
                    await assert.rejects(client.install(loadRelease(bundleDirectory)), /HTTP 422/);
                    const releasedHandler = loadRelease(process.env.TASKER_E2E_LEGACY_RELEASE_DIR);
                    await client.install(releasedHandler);
                    initialHandlerVersion = releasedHandler.version;
                    assert.equal((await client.hello()).handlerVersion, releasedHandler.version);
                }

                const harness = getHarness();
                await harness.changeAdapterConfig('tasker', { native: { pollInterval: 5 } });
                await harness.startAdapter();
                await until(
                    async () => Boolean(await harness.objects.getObjectAsync('tasker.0.devices')),
                    'adapter did not start',
                );

                const send = (command, payload = {}) =>
                    new Promise((resolve, reject) => {
                        const timer = setTimeout(() => reject(new Error(`No reply to ${command}`)), 12_000);
                        harness.sendTo('tasker.0', command, payload, response => {
                            clearTimeout(timer);
                            resolve(response);
                        });
                    });
                const fullId = name => `tasker.0.devices.${hello.deviceId}.${name}`;
                const state = name => harness.states.getStateAsync(fullId(name));
                const progress = (dialog, data) => send('dm:actionProgress', { origin: dialog.origin, data });
                const finishProgress = async opening => {
                    let reply = await opening;
                    assert.equal(reply.type, 'progress');
                    assert.equal(reply.progress.open, true);
                    do {
                        reply = await progress(reply);
                        assert.equal(reply.type, 'progress');
                    } while (reply.progress.open !== false);
                    return progress(reply);
                };
                assert.equal((await send('dm:instanceInfo')).apiVersion, 'v3');
                const pair = await send('dm:instanceAction', { actionId: 'newDevice' });
                assert.equal(pair.type, 'form');
                const pairing = await progress(pair, { ...endpoint, name: 'Android emulator' });
                assert.equal(pairing.type, 'result', pairing.message);
                assert.equal(pairing.result?.refresh, true, 'Tasker did not pair');
                assert.equal((await send('dm:loadDevices')).total, 1);
                await until(
                    async () => (await state('info.updateAvailable'))?.val === true,
                    'adapter did not report the available handler',
                );
                assert.equal((await client.hello()).handlerVersion, initialHandlerVersion);
                const update = await finishProgress(
                    send('dm:deviceAction', { deviceId: hello.deviceId, actionId: 'update' }),
                );
                assert.equal(update.type, 'result', update.message);
                assert.equal(update.result.refresh, 'devices');
                await until(
                    async () => (await state('info.handlerVersion'))?.val === String(release.version),
                    'Tasker did not activate its compatible signed handler',
                );

                const projectFile = '/sdcard/Download/Tasker.prj.xml';
                const xmlLiteral = /encodeBase64\(("(?:[^"\\]|\\.)*")\)/.exec(
                    Buffer.from(release.script, 'base64').toString('utf8'),
                )?.[1];
                assert(xmlLiteral);
                const xml = Buffer.from(JSON.parse(xmlLiteral));
                await assert.rejects(
                    new TaskerClient({ ...endpoint, token: '00'.repeat(32) }).saveProject(),
                    /rejected.*token/,
                );
                const project = await send('dm:deviceAction', {
                    deviceId: hello.deviceId,
                    actionId: legacyProject ? 'tasks' : 'showTaskerProject',
                });
                assert.equal(project.type, 'form');
                let sentPath;
                if (projectCanBeSent) {
                    assert.deepEqual(xml, readFileSync(path.join(root, 'admin', 'Tasker.prj.xml')));
                    assert.equal(project.form.buttons[0].label.en, 'Send to phone');
                    const sent = await finishProgress(progress(project, {}));
                    assert.equal(sent.type, 'message');
                    assert.equal(typeof sent.message, 'object', String(sent.message));
                    sentPath = /as (Download\/(?:ioBroker Tasker-[a-zA-Z0-9]{12}\/)?Tasker\.prj\.xml)\.$/.exec(
                        sent.message.en,
                    )?.[1];
                    assert(sentPath, sent.message.en);
                    await progress(sent);
                } else {
                    assert.deepEqual(project.form.buttons, ['close']);
                    await progress(project);
                    sentPath = await client.saveProject();
                }
                assertFileMatches(`/sdcard/${sentPath}`, xml);
                const afterSend = await client.hello();
                assert.equal(afterSend.projectVersion, installedProjectVersion);
                assert.equal(afterSend.handlerVersion, release.version);
                adb('shell', 'rm', `'/sdcard/${sentPath}'`);
                const other = path.join(__dirname, 'Smoke.prj.xml');
                adb('push', other, projectFile);
                const alternate = await client.saveProject();
                assert.match(
                    alternate,
                    /^Download\/(?:Tasker \(1\)|ioBroker Tasker-[a-zA-Z0-9]{12}\/Tasker)\.prj\.xml$/,
                );
                assert.equal(await client.saveProject(), alternate);
                assertFileMatches(projectFile, readFileSync(other));
                assertFileMatches(`/sdcard/${alternate}`, xml);
                adb('shell', 'rm', projectFile);
                assert.equal(await client.saveProject(), alternate);
                adb('shell', 'test', '!', '-e', projectFile);
                assert(!adb('shell', 'ls', '-A', '/sdcard/Download').includes('.iobroker-tasker.'));

                if (legacyProject) {
                    assert.equal((await state('info.projectReimportRequired'))?.val, true);
                    assert.deepEqual(await client.listTasks(), [legacyTask]);
                    await assert.rejects(client.run(unselectedTask), /HTTP 404/);
                    await client.run(legacyTask);
                    await until(() => hasTaskerFile('iobroker-e2e-legacy'), 'Tasker did not run its approved v1 task');
                    const legacyRun = await send('runTask', { deviceId: hello.deviceId, task: unselectedTask });
                    assert.equal(legacyRun.ok, false);
                    assert.match(legacyRun.error, /Import Tasker project v2/);
                    assert(!hasTaskerFile('iobroker-e2e-unselected'));
                    return;
                }

                const available = await client.listTasks();
                assert([marker, unselectedTask].every(name => available.includes(name)));
                assert(!available.includes('ioBroker Setup'));
                assert(!available.includes('ioBroker Dispatch'));
                await assert.rejects(client.run('ioBroker Setup'), /HTTP 404/);
                await assert.rejects(client.run('ioBroker Dispatch'), /HTTP 404/);

                assert(!hasTaskerFile('iobroker-e2e-unselected'));
                const ranTask = await send('runTask', { deviceId: hello.deviceId, task: unselectedTask });
                assert.deepEqual(ranTask, { ok: true });
                await until(() => hasTaskerFile('iobroker-e2e-unselected'), 'Tasker did not run the named task');

                const par1 = '  Tür geöffnet 🔔  ';
                const par2 = 'Line 1\nLine 2 & 100%';
                const withParameters = await send('runTask', {
                    deviceId: hello.deviceId,
                    task: parameterTask,
                    par1,
                    par2,
                    returnValue: true,
                });
                assert.deepEqual(withParameters, { ok: true, value: par1 });
                await until(() => hasTaskerFile('iobroker-e2e-parameters'), 'Tasker did not receive the parameters');
                assertFileMatches(
                    '/data/user/0/net.dinglisch.android.taskerm/files/iobroker-e2e-parameters',
                    Buffer.from(`${par1}\n${par2}`),
                );

                const tasks = await send('dm:deviceAction', { deviceId: hello.deviceId, actionId: 'tasks' });
                assert.equal(tasks.type, 'form');
                const configured = await progress(tasks, { [`task_${taskId(marker)}`]: true });
                assert.equal(configured.result?.refresh, 'devices');
                assert(!(await harness.objects.getObjectAsync(fullId(`tasks.${taskId(unselectedTask)}`))));
                const devices = await send('dm:loadDevices');
                const card = devices.add.find(device => device.id === hello.deviceId);
                assert.deepEqual(
                    card.controls.map(({ id, type, label }) => ({ id, type, label })),
                    [{ id: taskId(marker), type: 'button', label: marker }],
                );
                const button = `tasks.${taskId(marker)}`;
                assert(!hasTaskerFile('iobroker-e2e-marker'));
                const clicked = await send('dm:deviceControl', {
                    deviceId: hello.deviceId,
                    controlId: taskId(marker),
                    state: true,
                });
                assert.equal(clicked.type, 'result');
                await until(
                    async () => (await state(button))?.ack === true && hasTaskerFile('iobroker-e2e-marker'),
                    'Tasker did not acknowledge and execute the marker task',
                );

                adb('shell', 'am', 'force-stop', 'net.dinglisch.android.taskerm');
                await harness.states.setStateAsync(fullId('control.runTask'), { val: marker, ack: false });
                await until(
                    async () =>
                        /Smoke marker.*Could not connect/.test((await state('info.lastCommandError'))?.val ?? '') &&
                        harness.hasLog(/Smoke marker.*failed on "Android emulator".*Could not connect/, 'warn'),
                    'the adapter did not report and log the failed task command',
                );
                assert.equal((await state('control.runTask'))?.ack, false);
                assert.equal((await state('info.online'))?.val, false);

                console.log('Reimporting the released Tasker project v1');
                execFileSync(
                    'python3',
                    [path.join(__dirname, 'setup.py'), '--reimport', process.env.TASKER_E2E_LEGACY_PROJECT],
                    {
                        timeout: 125_000,
                        stdio: 'inherit',
                    },
                );

                async function verifyDowngrade(stage) {
                    await until(async () => {
                        try {
                            return (await client.hello()).projectVersion === 1;
                        } catch {
                            return false;
                        }
                    }, `Tasker did not expose project v1 ${stage}`);
                    const downgraded = await client.hello();
                    assert.equal(downgraded.deviceId, hello.deviceId);
                    assert.equal(downgraded.handlerVersion, release.version);
                    assert.deepEqual(await client.listTasks(), [legacyTask]);
                    await assert.rejects(client.run(unselectedTask), /HTTP 404/);
                    adb('shell', 'rm', '-f', '/data/user/0/net.dinglisch.android.taskerm/files/iobroker-e2e-legacy');
                    await client.run(legacyTask);
                    await until(
                        () => hasTaskerFile('iobroker-e2e-legacy'),
                        `Tasker did not run its approved v1 task ${stage}`,
                    );
                    const response = await fetch(`http://127.0.0.1:${port}/iobroker`, {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ op: 'status' }),
                        signal: AbortSignal.timeout(6000),
                    });
                    assert.equal(response.status, 200);
                    const status = await response.json();
                    assert.equal(status.ok, true);
                    assert.equal(typeof status.display, 'boolean');
                }

                await verifyDowngrade('after reimport');
                console.log('Verified the v1 HTTP contract after reimport; restarting Tasker');
                adb('shell', 'am', 'force-stop', 'net.dinglisch.android.taskerm');
                execFileSync('python3', [path.join(__dirname, 'setup.py'), '--launch'], {
                    timeout: 60_000,
                    stdio: 'inherit',
                });
                await verifyDowngrade('after restart');
            });
        });
    },
});
