import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import project from '../tasker/project.json';
import { hasNewerTaskerApp, parseDirectReleases } from './lib/app-updates';
import { getAdapterHelp } from './lib/help';
import {
    handlerIncludesCurrentProject,
    needsProjectReimport,
    projectNotice,
    taskerProjectVersion,
} from './lib/project';
import { deviceUrl, loadRelease, maxTaskParameterLength, type Hello } from './lib/protocol';

const directory = join(__dirname, '..', 'tasker');
const authorize = readFileSync(join(directory, 'authorize.js'), 'utf8');
const projectXml = readFileSync(join(__dirname, '..', 'admin', 'Tasker.prj.xml'), 'utf8');
const handlerTemplate = readFileSync(join(directory, 'handler.js'), 'utf8');
const handlerFor = (legacy: boolean, xml = projectXml): string =>
    handlerTemplate
        .replace("'@@TASKER_PROJECT_XML_TEXT@@'", () => JSON.stringify(xml))
        .replace("'@@TASKER_LEGACY_PROJECT@@'", JSON.stringify(String(legacy)));
const handler = handlerFor(false);
const reply = readFileSync(join(directory, 'reply.js'), 'utf8');
const token = 'ab'.repeat(32);

describe('Phone requests', () => {
    it('passes an authenticated operation to the loader', () => {
        const input = JSON.stringify({ op: 'hello' });
        const context = {
            global: () => token,
            http_request_body: input,
            http_request_headers: [`Authorization: Bearer ${token}`],
        };
        runInNewContext(authorize, context);
        assert.equal(Reflect.get(context, 'bridge_route'), 'prepare');
        assert.equal(Reflect.get(context, 'bridge_request'), input);
    });

    it('rejects invalid credentials and duplicate authorization', () => {
        for (const headers of [
            undefined,
            ['Authorization: Bearer wrong'],
            Array(2).fill(`Authorization: Bearer ${token}`),
        ]) {
            const context = {
                global: () => token,
                http_request_body: JSON.stringify({ op: 'update' }),
                http_request_headers: headers,
            };
            runInNewContext(authorize, context);
            assert.equal(Reflect.get(context, 'bridge_route'), 'respond');
            assert.equal(Reflect.get(context, 'bridge_status'), '401');
        }
    });

    it('sets only the supplied Tasker parameters and rejects invalid values', () => {
        const par1 = '  Tür 🔔 & < >\n"quoted"  ';
        for (const [parameters, mode, first, second] of [
            [{}, 'none', '', ''],
            [{ par1 }, '1', par1, ''],
            [{ par1: '', par2: '0' }, '2', '', '0'],
            [{ par1, par2: ' ' }, '12', par1, ' '],
            [{ par1: 1 }, 'none', '', ''],
            [{ par2: null }, 'none', '', ''],
            [{ par1: 'x'.repeat(maxTaskParameterLength + 1) }, 'none', '', ''],
        ] as const) {
            const raw = JSON.stringify({ op: 'run', task: 'Show notification', ...parameters });
            const context = {
                global: () => token,
                http_request_body: raw,
                http_request_headers: [`Authorization: Bearer ${token}`],
            };
            runInNewContext(authorize, context);
            const invalid = Object.values(parameters).some(
                value => typeof value !== 'string' || value.length > maxTaskParameterLength,
            );
            assert.equal(Reflect.get(context, 'bridge_route'), invalid ? 'respond' : 'prepare');
            if (invalid) {
                assert.equal(Reflect.get(context, 'bridge_status'), '400');
            }
            assert.equal(Reflect.get(context, 'bridge_parameters'), mode);
            assert.equal(Reflect.get(context, 'bridge_par1'), first);
            assert.equal(Reflect.get(context, 'bridge_par2'), second);
        }
    });

    it('lists arbitrary named tasks and refuses to start the bridge tasks', () => {
        const tasks = ['Night mode', 'Musik starten 🎵', 'ioBroker: Existing automation'];
        for (const [request, status, expectedTask] of [
            [{ op: 'status' }, '200', ''],
            [{ op: 'listTasks' }, '200', ''],
            [{ op: 'run', task: 'Musik starten 🎵' }, '200', 'Musik starten 🎵'],
            [{ op: 'run', task: 'ioBroker: Existing automation' }, '200', 'ioBroker: Existing automation'],
            [{ op: 'run', task: 'ioBroker Dispatch' }, '404', ''],
            [{ op: 'run', task: 'ioBroker Setup' }, '404', ''],
            [{ op: 'run', task: 'Missing task' }, '404', ''],
        ] as const) {
            const context = {
                handler_mode: 'execute',
                bridge_file: '/data/user/0/net.dinglisch.android.taskerm/files/iobroker-handler-123.js',
                readFile: (path: string) => {
                    assert(path.endsWith('/files/autobackup.xml'));
                    return projectXml;
                },
                bridge_request: JSON.stringify(request),
                bridge_tasks: [...tasks, '', 'ioBroker Dispatch', 'ioBroker Setup'],
            };
            runInNewContext(handler, context);
            assert.equal(Reflect.get(context, 'handler_ready'), '1');
            assert.equal(Reflect.get(context, 'handler_status'), status);
            assert.equal(Reflect.get(context, 'handler_task'), expectedTask);
            if (request.op === 'status') {
                assert.deepEqual(JSON.parse(Reflect.get(context, 'handler_body')), { ok: true });
            }
            if (request.op === 'listTasks') {
                assert.deepEqual(JSON.parse(Reflect.get(context, 'handler_body')).tasks, tasks);
            }
        }
    });

    it('does not execute a task during the self-test', () => {
        const context = { handler_mode: 'selfTest' };
        runInNewContext(handler, context);
        assert.equal(Reflect.get(context, 'handler_ready'), '1');
        assert.equal(Reflect.get(context, 'handler_task'), '');
    });

    it('applies v1 task restrictions when the modern handler remains active after a downgrade', () => {
        for (const [request, status] of [
            [{ op: 'status' }, '200'],
            [{ op: 'listTasks' }, '200'],
            [{ op: 'run', task: 'Night mode' }, '404'],
            [{ op: 'run', task: 'ioBroker: Night mode' }, '200'],
        ] as const) {
            const context = {
                handler_mode: 'execute',
                bridge_file: '/data/user/0/net.dinglisch.android.taskerm/files/iobroker-handler-123.js',
                readFile: () => projectXml.replaceAll('int project = 2;', 'int project = 1;'),
                bridge_request: JSON.stringify(request),
                bridge_tasks: ['Night mode', 'ioBroker: Night mode'],
                global: () => 'on',
            };
            runInNewContext(handler, context);
            assert.equal(Reflect.get(context, 'handler_status'), status);
            if (request.op === 'listTasks') {
                assert.deepEqual(JSON.parse(Reflect.get(context, 'handler_body')).tasks, ['ioBroker: Night mode']);
            } else if (request.op === 'status') {
                assert.deepEqual(JSON.parse(Reflect.get(context, 'handler_body')), { ok: true, display: true });
            }
        }
    });

    it('keeps the original project v1 HTTP task and status behavior', () => {
        const legacyHandler = handlerFor(true);
        const oldTask = 'ioBroker: Existing automation';
        for (const [request, status, expectedTask] of [
            [{ op: 'status' }, '200', ''],
            [{ op: 'listTasks' }, '200', ''],
            [{ op: 'run', task: 'Night mode' }, '404', ''],
            [{ op: 'run', task: oldTask }, '200', oldTask],
        ] as const) {
            const context = {
                handler_mode: 'execute',
                bridge_request: JSON.stringify(request),
                bridge_tasks: ['Night mode', oldTask, 'ioBroker: '],
                global: () => 'on',
            };
            runInNewContext(legacyHandler, context);
            assert.equal(Reflect.get(context, 'handler_status'), status);
            assert.equal(Reflect.get(context, 'handler_task'), expectedTask);
            if (request.op === 'listTasks') {
                assert.deepEqual(JSON.parse(Reflect.get(context, 'handler_body')).tasks, [oldTask]);
            } else if (request.op === 'status') {
                assert.deepEqual(JSON.parse(Reflect.get(context, 'handler_body')), { ok: true, display: true });
            }
        }
    });

    it('encodes UTF-8 project text for the Tasker shell', () => {
        for (const xml of ["<name>Grüße 📷 &amp; 'Task'</name>\n", 'ab', 'a', '']) {
            const encoded = runInNewContext(`${handler}\nencodeBase64(${JSON.stringify(xml)});`, {
                handler_mode: 'selfTest',
            });
            assert.equal(encoded, Buffer.from(xml).toString('base64'));
        }
    });

    it('saves only the signed project and preserves different files in Downloads', () => {
        const existing = 'Download/tasker.prj.xml';
        const competing = 'Download/Tasker (1).prj.xml';
        const expected = 'Download/Tasker (2).prj.xml';
        const files = new Map([[existing, 'another project']]);
        const context = {
            handler_mode: 'execute',
            bridge_request: JSON.stringify({ op: 'status', saveProject: true, path: 'other.xml', xml: 'other' }),
            listFiles: () => [...files.keys()].map(path => `/sdcard/${path}`).join('\n'),
            shell: (command: string, root: boolean) => {
                assert.equal(root, false);
                const read = /^base64 < '\/sdcard\/(Download\/[^']+)'$/.exec(command);
                if (read) {
                    return Buffer.from(files.get(read[1])!).toString('base64');
                }
                const target = /^name='([^']+)'$/m.exec(command);
                const data = /^expected='([A-Za-z0-9+/=]+)'$/m.exec(command);
                assert(target && data);
                const path = `Download/${target[1]}`;
                assert(command.includes('ln -T -- "$staged" "$target"'));
                if (path === competing) {
                    files.set(competing, 'a concurrent download');
                    return 'occupied\n';
                }
                assert(!files.has(path));
                files.set(path, Buffer.from(data[1], 'base64').toString('utf8'));
                return `${target[1]}\n`;
            },
        };
        function send(): void {
            // Tasker can expose request fields as locals when running the handler.
            const execution = { ...context };
            runInNewContext(`const saveProject = true;\n${handler}`, execution);
            assert.deepEqual(JSON.parse(Reflect.get(execution, 'handler_body')), { ok: true, projectPath: expected });
        }
        send();
        assert.deepEqual(
            [...files],
            [
                [existing, 'another project'],
                [competing, 'a concurrent download'],
                [expected, projectXml],
            ],
        );
        files.delete(existing);
        files.delete(competing);
        send();
        assert.deepEqual([...files], [[expected, projectXml]]);
    });

    it('reports a file access failure without marking the signed handler broken', () => {
        const context = {
            handler_mode: 'execute',
            bridge_request: JSON.stringify({ op: 'status', saveProject: true }),
            listFiles: () => '',
            shell: () => undefined,
        };
        runInNewContext(handler, context);
        assert.equal(Reflect.get(context, 'handler_status'), '403');
        assert.equal(Reflect.get(context, 'handler_ready'), '1');
    });

    it('cleans up staged downloads after decoding or publishing fails', function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const download = mkdtempSync(join(tmpdir(), 'tasker-download-'));
        try {
            for (const [failure, diagnostic] of [
                ['mktemp() { return 1; }', /create a folder/],
                ['base64() { echo partial; return 1; }', /write the project file/],
                ['base64() { echo partial; }', /verify the saved project file/],
                ['ln() { return 1; }; mv() { return 1; }', /rename the saved project file/],
            ] as const) {
                const context = {
                    handler_mode: 'execute',
                    bridge_request: JSON.stringify({ op: 'status', saveProject: true }),
                    listFiles: () => '',
                    shell: (command: string) => {
                        const localCommand = command.replaceAll('/sdcard/Download', download.replaceAll("'", "'\\''"));
                        const result = spawnSync('sh', ['-c', `${failure}\n${localCommand}`], { encoding: 'utf8' });
                        assert.ifError(result.error);
                        return result.stdout;
                    },
                };
                runInNewContext(handler, context);
                assert.equal(Reflect.get(context, 'handler_status'), '403');
                assert.equal(Reflect.get(context, 'handler_ready'), '1');
                assert.match(JSON.parse(Reflect.get(context, 'handler_body')).error, diagnostic);
                assert.deepEqual(readdirSync(download), []);
            }
        } finally {
            rmSync(download, { recursive: true, force: true });
        }
    });

    it('never touches a concurrent destination file and reuses a complete copy in a project folder', function () {
        if (process.platform !== 'linux') {
            this.skip();
        }
        const download = mkdtempSync(join(tmpdir(), 'tasker-download-'));
        try {
            const existing = join(download, 'Tasker.prj.xml');
            const send = (): string => {
                const context = {
                    handler_mode: 'execute',
                    bridge_request: JSON.stringify({ op: 'status', saveProject: true }),
                    listFiles: () => readdirSync(download).join('\n'),
                    shell: (command: string) => {
                        if (command.includes('ln -T') && !readdirSync(download).includes('Tasker.prj.xml')) {
                            // Create the destination after listing Downloads, just before publication.
                            writeFileSync(existing, 'concurrent download', { flag: 'wx' });
                        }
                        const localCommand = command.replaceAll('/sdcard/Download', download.replaceAll("'", "'\\''"));
                        // Android 10 Toybox supports mv -n, but lacks mv -T.
                        const oldToybox = 'ln() { return 1; }; mv() { [ "$1" = "-n" ] && command mv "$@"; }';
                        const result = spawnSync('sh', ['-c', `${oldToybox}\n${localCommand}`], {
                            encoding: 'utf8',
                        });
                        assert.ifError(result.error);
                        return result.stdout;
                    },
                };
                runInNewContext(handler, context);
                assert.equal(Reflect.get(context, 'handler_status'), '200');
                return JSON.parse(Reflect.get(context, 'handler_body')).projectPath;
            };
            const saved = send();
            assert.match(saved, /^Download\/ioBroker Tasker-\w{12}\/Tasker\.prj\.xml$/);
            assert.equal(readFileSync(join(download, saved.slice('Download/'.length)), 'utf8'), projectXml);
            assert.equal(readFileSync(existing, 'utf8'), 'concurrent download');
            assert.equal(send(), saved);
            assert.deepEqual(readdirSync(download).sort(), ['Tasker.prj.xml', saved.split('/')[1]].sort());
        } finally {
            rmSync(download, { recursive: true, force: true });
        }
    });

    it('limits the time used by file commands so the handler can report a failed send', () => {
        let elapsed = 0;
        let calls = 0;
        const context = {
            handler_mode: 'execute',
            bridge_request: JSON.stringify({ op: 'status', saveProject: true }),
            Date: { now: () => elapsed },
            listFiles: () => 'Tasker.prj.xml\nTasker (1).prj.xml',
            shell: (_command: string, _root: boolean, timeout: number) => {
                elapsed += timeout * 1000;
                calls++;
                return undefined;
            },
        };
        runInNewContext(handler, context);
        assert.equal(calls, 1);
        assert.equal(Reflect.get(context, 'handler_status'), '403');
        assert.equal(Reflect.get(context, 'handler_ready'), '1');
    });

    it('uses the Tasker error variable in the reply after running a task', () => {
        for (const err of [undefined, '%err', '1']) {
            const context = { bridge_status: '200', bridge_body: '{"ok":true}', err };
            runInNewContext(reply, context);
            assert.equal(context.bridge_status, err === '1' ? '500' : '200');
            assert.equal(JSON.parse(context.bridge_body).ok, err !== '1');
        }
    });

    it('includes only requested task returns and rejects oversized values', () => {
        for (const [returnValue, value, status, expected] of [
            [true, '0', '200', { ok: true, value: '0' }],
            [true, undefined, '200', { ok: true }],
            [false, 'secret', '200', { ok: true }],
            [true, 'x'.repeat(4097), '422', { ok: false, error: 'Tasker return value exceeds 4096 characters.' }],
        ] as const) {
            const context = {
                bridge_status: '200',
                bridge_body: '{"ok":true}',
                bridge_request: JSON.stringify({ returnValue }),
                bridge_result: value,
            };
            runInNewContext(reply, context);
            assert.equal(context.bridge_status, status);
            assert.deepEqual(JSON.parse(context.bridge_body), expected);
        }
    });
});

describe('Tasker releases', () => {
    it('loads the signed package and rejects any modified signature or script', () => {
        const release = loadRelease(directory);
        const legacy = loadRelease(directory, 'legacy');
        const embeddedXmlLiteral = /encodeBase64\(("(?:[^"\\]|\\.)*")\)/.exec(
            Buffer.from(release.script, 'base64').toString('utf8'),
        )?.[1];
        assert(embeddedXmlLiteral);
        const embeddedXml = JSON.parse(embeddedXmlLiteral) as string;
        if (handlerIncludesCurrentProject(release, 'current')) {
            assert.equal(embeddedXml, projectXml);
            assert(handlerIncludesCurrentProject(legacy, 'legacy'));
        } else {
            assert(release.version < project.legacyHandlerVersion);
            assert(legacy.version < release.version);
            const embeddedProjectRevision = Number(
                /int projectRevision = (\d+);/.exec(embeddedXml)?.[1] ?? /int project = (\d+);/.exec(embeddedXml)?.[1],
            );
            assert(embeddedProjectRevision < taskerProjectVersion);
        }
        assert.equal(release.minProjectVersion, project.minProjectVersionForHandler);
        assert.equal(legacy.minProjectVersion, 1);
        assert.equal(Buffer.from(release.script, 'base64').toString('utf8'), handlerFor(false, embeddedXml));
        assert.equal(Buffer.from(legacy.script, 'base64').toString('utf8'), handlerFor(true, embeddedXml));
        for (const { manifest, signature, script } of [release, legacy]) {
            assert(Buffer.byteLength(JSON.stringify({ manifest, signature, script, op: 'update' })) < 65_536);
        }
        const temporaryDirectory = mkdtempSync(join(tmpdir(), 'tasker-signature-'));
        try {
            copyFileSync(join(directory, 'release-public.pem'), join(temporaryDirectory, 'release-public.pem'));
            for (const change of [{ signature: 'YQ==' }, { script: 'YQ==' }]) {
                writeFileSync(
                    join(temporaryDirectory, 'handler-release.json'),
                    JSON.stringify({ ...release, ...change }),
                );
                assert.throws(() => loadRelease(temporaryDirectory), /Invalid Tasker handler/);
            }
        } finally {
            rmSync(temporaryDirectory, { recursive: true, force: true });
        }
    });

    it('requires a new import when a future handler needs a newer project', () => {
        const release = loadRelease(directory);
        const nextProject = taskerProjectVersion + 1;
        const nextRelease = { ...release, version: release.version + 1, minProjectVersion: nextProject };
        const previous: Hello = {
            deviceId: '5861dc5a-30d6-4df1-b90d-524102feb258',
            protocolVersion: 1,
            projectVersion: taskerProjectVersion,
            handlerVersion: release.version,
            highestHandlerVersion: release.version,
        };
        assert.equal(projectNotice({ ...previous, projectVersion: 1 }, release), 'handler');
        assert.equal(projectNotice(previous, release), '');
        assert.equal(projectNotice(previous, nextRelease), 'handler');
        assert(needsProjectReimport(projectNotice(previous, nextRelease)));
        assert.equal(projectNotice({ ...previous, projectVersion: nextProject }, nextRelease), '');
        assert.equal(projectNotice({ ...previous, protocolVersion: 2 }, release), 'adapter');
    });

    it('picks the newest stable APK from the official archive only', () => {
        assert.deepEqual(
            parseDirectReleases(`
            <a href="Tasker.6.10.2.apk">Stable</a>
            <a href="Tasker.6.9.99.apk">Older</a>
            <a href="Tasker.6.11.0-rc.apk">Release candidate</a>
            <a href="https://example.test/Tasker.99.0.0.apk">Unrelated site</a>
        `),
            {
                version: '6.10.2',
                url: 'https://tasker.joaoapps.com/releases/direct/Tasker.6.10.2.apk',
            },
        );
        assert(hasNewerTaskerApp('6.10.2-beta', '6.10.2'));
        assert(!hasNewerTaskerApp('6.11.0-rc', '6.10.2'));
    });
});

describe('Adapter interfaces', () => {
    it('accepts hostnames and IPv6 and rejects URLs and invalid ports', () => {
        assert.equal(deviceUrl('tasker.lan', 1821), 'http://tasker.lan:1821/iobroker');
        assert.equal(deviceUrl('fd00::7', 1821), 'http://[fd00::7]:1821/iobroker');
        assert.throws(() => deviceUrl('http://tasker.lan', 1821), /hostname/);
        assert.throws(() => deviceUrl('tasker.lan', 65536), /port/);
    });

    it('advertises read-only help for the requested instance', () => {
        const response = getAdapterHelp('tasker.4', 42);
        assert.deepEqual(response.commands, [
            { command: 'help', write: false },
            { command: 'runTask', write: true },
        ]);
        assert.match(response.help, /tasker\.4\.devices\.<deviceId>/);
        assert.match(response.help, /42 seconds/);
        assert.doesNotMatch(response.help, /tasker\.0/);
    });
});
