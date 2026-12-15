const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash, createPublicKey } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { tests } = require('@iobroker/testing');
const { TaskerClient, loadRelease, taskId } = require('../../build/lib/protocol');
const { taskerProjectVersion } = require('../../build/lib/project');

const root = path.join(__dirname, '../..');
const legacyProject = process.env.TASKER_E2E_PROJECT === 'legacy';
const bundleDirectory = path.join(root, 'tasker');
const release = loadRelease(bundleDirectory, legacyProject ? 'legacy' : 'current');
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

function restoreModernHandlerOnLegacyProject() {
    // Reproduce the on-disk state left when the installed Tasker project changes from v2 to v1.
    const modern = loadRelease(bundleDirectory);
    const key = createPublicKey(readFileSync(path.join(bundleDirectory, 'release-public.pem')));
    const keyId = createHash('sha256')
        .update(key.export({ type: 'spki', format: 'der' }))
        .digest('hex')
        .slice(0, 20);
    const store = `/data/user/0/net.dinglisch.android.taskerm/files/iobroker-handler-${keyId}.json`;
    const ownership = adb('shell', 'stat', '-c', '%u:%g', store).trim();
    assert.match(ownership, /^\d+:\d+$/);
    const directory = mkdtempSync(path.join(tmpdir(), 'tasker-downgrade-'));
    try {
        const fixture = path.join(directory, 'handler.json');
        writeFileSync(fixture, JSON.stringify({ active: modern, highest: modern.version }));
        adb('push', fixture, `${store}.test`);
        adb('shell', 'chown', ownership, `${store}.test`);
        adb('shell', 'mv', '-f', `${store}.test`, store);
        return modern.version;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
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
                this.timeout(150_000);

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
                if (legacyProject) {
                    await assert.rejects(client.install(loadRelease(bundleDirectory)), /HTTP 422/);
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
                assert.equal((await send('dm:instanceInfo')).apiVersion, 'v3');
                const pair = await send('dm:instanceAction', { actionId: 'newDevice' });
                assert.equal(pair.type, 'form');
                const pairing = await progress(pair, { ...endpoint, name: 'Android emulator' });
                assert.equal(pairing.type, 'result', pairing.message);
                assert.equal(pairing.result?.refresh, true, 'Tasker did not pair');
                assert.equal((await send('dm:loadDevices')).total, 1);
                await until(
                    async () => (await state('info.handlerVersion'))?.val === String(release.version),
                    'Tasker did not activate its compatible signed handler',
                );

                const projectFile = '/sdcard/Download/Tasker.prj.xml';
                const xml = readFileSync(path.join(root, 'admin', 'Tasker.prj.xml'));
                await assert.rejects(
                    new TaskerClient({ ...endpoint, token: '00'.repeat(32) }).saveProject(),
                    /rejected.*token/,
                );
                const project = await send('dm:deviceAction', {
                    deviceId: hello.deviceId,
                    actionId: legacyProject ? 'tasks' : 'showTaskerProject',
                });
                assert.equal(project.type, 'form');
                assert.equal(project.form.buttons[0].label.en, 'Send to phone');
                const sent = await progress(project, {});
                assert.equal(sent.type, 'message');
                assert.equal(typeof sent.message, 'object', String(sent.message));
                const sentPath = /as (Download\/(?:ioBroker Tasker-[a-zA-Z0-9]{12}\/)?Tasker\.prj\.xml)\.$/.exec(
                    sent.message.en,
                );
                assert(sentPath, sent.message.en);
                assertFileMatches(`/sdcard/${sentPath[1]}`, xml);
                const afterSend = await client.hello();
                assert.equal(afterSend.projectVersion, installedProjectVersion);
                assert.equal(afterSend.handlerVersion, release.version);
                await progress(sent);

                adb('shell', 'rm', `'/sdcard/${sentPath[1]}'`);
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
                    const persistedVersion = restoreModernHandlerOnLegacyProject();
                    const downgraded = await client.hello();
                    assert.equal(downgraded.projectVersion, 1);
                    assert.equal(downgraded.handlerVersion, persistedVersion);
                    assert.deepEqual(await client.listTasks(), [legacyTask]);
                    await assert.rejects(client.run(unselectedTask), /HTTP 404/);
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
            });
        });
    },
});
