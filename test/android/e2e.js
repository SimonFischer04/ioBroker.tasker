const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { tests } = require('@iobroker/testing');
const { TaskerClient, loadRelease, taskId } = require('../../build/lib/protocol');
const { taskerProjectVersion } = require('../../build/lib/project');

const root = path.join(__dirname, '../..');
const release = loadRelease(path.join(root, 'tasker'));
const serial = process.env.ANDROID_SERIAL;
const port = Number(process.env.TASKER_E2E_PORT);
assert.match(serial ?? '', /^emulator-\d+$/);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const token = readFileSync(process.env.TASKER_E2E_TOKEN_FILE, 'ascii');
const endpoint = { host: '127.0.0.1', port, token };
const marker = 'Smoke marker';
const displayOn = 'Smoke display on';
const displayOff = 'Smoke display off';
const unselectedTask = 'Smoke unselected task';

function adb(...args) {
    return execFileSync('adb', ['-s', serial, ...args], { timeout: 15_000, encoding: 'utf8' });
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
            it('imports the project, pairs, verifies signatures, runs tasks and reports real display state', async function () {
                this.timeout(150_000);

                const client = new TaskerClient(endpoint);
                const hello = await client.hello();
                assert.equal(hello.projectVersion, taskerProjectVersion);
                assert.equal(hello.handlerVersion, 0);
                assert.equal(hello.taskerApp?.version, process.env.TASKER_APK_VERSION);
                assert.equal(hello.taskerApp?.edition, 'play');
                await assert.rejects(
                    new TaskerClient({ ...endpoint, token: '00'.repeat(32) }).hello(),
                    /rejected.*token/,
                );
                await assert.rejects(client.install({ ...release, signature: 'YQ==' }), /HTTP 422/);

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
                    'Tasker did not activate the signed handler',
                );
                const available = await client.listTasks();
                assert([marker, displayOn, displayOff, unselectedTask].every(name => available.includes(name)));
                assert(!available.includes('ioBroker Setup'));
                assert(!available.includes('ioBroker Dispatch'));
                await assert.rejects(client.run('ioBroker Setup'), /HTTP 404/);
                await assert.rejects(client.run('ioBroker Dispatch'), /HTTP 404/);

                const tasks = await send('dm:deviceAction', { deviceId: hello.deviceId, actionId: 'tasks' });
                assert.equal(tasks.type, 'form');
                const configured = await progress(tasks, { displayOn, displayOff, [`task_${taskId(marker)}`]: true });
                assert.equal(configured.result?.refresh, 'devices');
                assert(!(await harness.objects.getObjectAsync(fullId(`tasks.${taskId(unselectedTask)}`))));
                assert(!hasTaskerFile('iobroker-e2e-unselected'));
                const button = `tasks.${taskId(marker)}`;
                assert(!hasTaskerFile('iobroker-e2e-marker'));
                await harness.states.setStateAsync(fullId(button), { val: true, ack: false });
                await until(
                    async () => (await state(button))?.ack === true && hasTaskerFile('iobroker-e2e-marker'),
                    'Tasker did not acknowledge and execute the marker task',
                );

                await until(
                    async () => (await state('status.display'))?.val === true,
                    'the emulator display was not on',
                );
                for (const display of [false, true]) {
                    await harness.states.setStateAsync(fullId('control.display'), { val: display, ack: false });
                    await until(
                        async () =>
                            (await state('control.display'))?.ack === true &&
                            (await state('status.display'))?.val === display,
                        `Tasker did not acknowledge and set display=${display}`,
                    );
                }

                adb('shell', 'am', 'force-stop', 'net.dinglisch.android.taskerm');
                await harness.states.setStateAsync(fullId('control.display'), { val: false, ack: false });
                await until(
                    async () =>
                        /Display off.*Could not connect/.test((await state('info.lastCommandError'))?.val ?? '') &&
                        harness.hasLog(/Display off.*failed on "Android emulator".*Could not connect/, 'warn'),
                    'the adapter did not report and log the failed display command',
                );
                assert.equal((await state('control.display'))?.ack, false);
                assert.equal((await state('info.online'))?.val, false);
            });
        });
    },
});
