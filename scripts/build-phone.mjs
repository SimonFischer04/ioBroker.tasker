import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = relative => new URL(`../${relative}`, import.meta.url);
const read = relative => readFileSync(file(relative), 'utf8').trimEnd();
const projectFile = 'admin/Tasker.prj.xml';
const handlerFile = 'tasker/handler-release.json';
const publicKeyFile = 'tasker/release-public.pem';
const [keyPath, versionArg, ...flags] = process.argv.slice(2);
const releaseBuild = keyPath === '--release' && versionArg === undefined;
const projectOnly = keyPath === '--project-only' && versionArg === undefined;
const replacingKey = flags.length === 1 && flags[0] === '--new-project-key';
const project = JSON.parse(read('tasker/project.json'));
const handlerVersion = versionArg === undefined ? project.handlerVersion : Number(versionArg);
const positiveRevision = value => Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647;

if (
    !keyPath ||
    (keyPath === '--release' && !releaseBuild) ||
    (keyPath === '--project-only' && !projectOnly) ||
    (versionArg !== undefined && !/^[1-9]\d*$/.test(versionArg)) ||
    !positiveRevision(handlerVersion) ||
    (flags.length && !replacingKey)
) {
    throw new Error(
        'Usage: npm run build:phone -- <RSA private key PEM> [handler version] [--new-project-key], --release, or --project-only',
    );
}
if (
    !positiveRevision(project.version) ||
    !positiveRevision(project.legacyHandlerVersion) ||
    project.legacyHandlerVersion >= handlerVersion ||
    project.minProjectVersionForHandler <= 1 ||
    ![
        project.appUpdatesSince,
        project.minProjectVersionForHandler,
        project.minProjectVersionForTasks,
        project.minProjectVersionForParameters,
        project.minProjectVersionForReturns,
    ].every(value => positiveRevision(value) && value <= project.version)
) {
    throw new Error('Invalid Tasker project revision metadata.');
}

let key;
if (releaseBuild) {
    const pem = process.env.TASKER_RELEASE_PRIVATE_KEY?.trim();
    delete process.env.TASKER_RELEASE_PRIVATE_KEY;
    if (!pem) {
        throw new Error('Set the TASKER_RELEASE_PRIVATE_KEY Actions secret to the release private key in PEM format.');
    }
    if (!existsSync(file(publicKeyFile))) {
        throw new Error('Commit the Tasker release public key before signing in CI.');
    }
    try {
        key = createPrivateKey(pem);
    } catch {
        throw new Error('TASKER_RELEASE_PRIVATE_KEY must contain a valid private key in PEM format.');
    }
} else if (!projectOnly) {
    key = createPrivateKey(readFileSync(keyPath));
}
const publicKey = key ? createPublicKey(key) : createPublicKey(readFileSync(file(publicKeyFile)));
if (publicKey.asymmetricKeyType !== 'rsa' || publicKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('Use an RSA release key with at least 2048 bits.');
}
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const publicDer = publicKey.export({ type: 'spki', format: 'der' });
const keyId = createHash('sha256').update(publicDer).digest('hex').slice(0, 20);
const sameKey = !existsSync(file(publicKeyFile)) || readFileSync(file(publicKeyFile), 'utf8') === publicPem;
if (!sameKey && !replacingKey) {
    throw new Error(
        'This key requires a project reimport. Use the same key or bump the project revision and specify --new-project-key.',
    );
}

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const string = (id, value = '') => `<Str sr="arg${id}" ve="3">${escape(value)}</Str>`;
const int = (id, value) =>
    typeof value === 'number'
        ? `<Int sr="arg${id}" val="${value}"/>`
        : `<Int sr="arg${id}"><var>${escape(value)}</var></Int>`;

const bundle =
    '<Bundle sr="arg0"><Vals sr="val">' +
    '<net.dinglisch.android.tasker.RELEVANT_VARIABLES>&lt;StringArray sr="" /&gt;</net.dinglisch.android.tasker.RELEVANT_VARIABLES>' +
    '<net.dinglisch.android.tasker.RELEVANT_VARIABLES-type>[Ljava.lang.String;</net.dinglisch.android.tasker.RELEVANT_VARIABLES-type>' +
    '</Vals></Bundle>';
const action = (code, args = [], options = {}) => ({ code, args, ...options });
const js = source => action(129, [string(0, source), string(1), int(2, 1), int(3, 10)]);
const java = source => action(474, [string(0, source), string(1), int(2, 0)]);
const block = (lhs, rhs, ...steps) => [action(37, [], { condition: { lhs, rhs } }), ...steps, action(38)];
const route = (value, ...steps) => block('%bridge_route', value, ...steps);

const storage = read('tasker/storage.java')
    .replace('@@PUBLIC_KEY@@', publicDer.toString('base64'))
    .replace('@@PROJECT_VERSION@@', String(project.version))
    .replace('@@KEY_ID@@', keyId);
const prepare = java(`${storage}\n\n${read('tasker/prepare.java')}`);
const complete = java(`${storage}\n\n${read('tasker/complete.java')}`);
const execute = action(131, [string(0, '%bridge_file'), string(1), int(2, 1), int(3, 10)], { continueOnError: true });
const performTask = (mode, par1, par2) =>
    block(
        '%bridge_parameters',
        mode,
        action(
            130,
            [
                string(0, '%handler_task'),
                int(1, '%priority+1'),
                string(2, par1),
                string(3, par2),
                string(4, '%bridge_result'),
                int(5, 0),
                int(6, 0),
                string(7),
                int(8, 1),
                int(9, 0),
                int(10, 0),
            ],
            { continueOnError: true },
        ),
        js(read('tasker/reply.js')),
    );
const sendResponse = action(
    380,
    [
        bundle,
        string(1, '%http_request_id'),
        string(2, '%bridge_status'),
        string(3),
        int(4, 0),
        string(5, '%bridge_body'),
        string(6, 'application/json'),
        string(7),
        int(8, 0),
        string(9),
    ],
    { continueOnError: true },
);

const dispatch = [
    js(read('tasker/authorize.js')),
    ...route('prepare', prepare),
    ...route(
        'handler',
        ...block(
            '%handler_mode',
            'execute',
            action(347, [int(0, 7), string(1), string(2, '%bridge_tasks')], { continueOnError: true }),
        ),
        execute,
        complete,
        ...block(
            '%bridge_run',
            '1',
            action(549, [string(0, '%err'), int(1, 0), int(2, 1), int(3, 0)]),
            // Tasker leaves an unset variable reference as text. Use blank fields for omitted parameters.
            ...performTask('none', '', ''),
            ...performTask('1', '%bridge_par1', ''),
            ...performTask('2', '', '%bridge_par2'),
            ...performTask('12', '%bridge_par1', '%bridge_par2'),
        ),
    ),
    sendResponse,
];
const setup = [
    java(read('tasker/setup.java')),
    action(105, [string(0, '%IoBrokerToken'), int(1, 0), string(2), int(3, 1)]),
];
function actions(steps) {
    return steps
        .map(({ code, args, condition, continueOnError }, index) => {
            const rule = condition
                ? `<ConditionList sr="if"><Condition sr="c0" ve="3"><lhs>${escape(condition.lhs)}</lhs><op>0</op><rhs>${escape(condition.rhs)}</rhs></Condition></ConditionList>`
                : '';
            return `    <Action sr="act${index}" ve="7"><code>${code}</code>${continueOnError ? '<se>false</se>' : ''}${args.join('')}${rule}</Action>`;
        })
        .join('\n');
}

const stamp = 1795910400000;
const dates = `<cdate>${stamp}</cdate><edate>${stamp}</edate>`;
const xml = `<TaskerData sr="" dvi="1" tv="6.6.18">
  <Profile sr="prof9010" ve="2">
    ${dates}<flags>8</flags><id>9010</id><mid0>9001</mid0><nme>ioBroker HTTP</nme><pri>50</pri>
    <Event sr="con0" ve="2"><code>2089</code><pri>0</pri>${bundle}${int(1, 1821)}${string(2, 'POST')}${string(3, '/iobroker')}${string(4)}${int(5, 45)}${int(6, 0)}${string(7)}</Event>
  </Profile>
  <Project sr="proj0" ve="2">
    <cdate>${stamp}</cdate><name>ioBroker</name><pids>9010</pids><tids>9001,9002</tids>
  </Project>
  <Task sr="task9001">
    ${dates}<id>9001</id><nme>ioBroker Dispatch</nme><pri>50</pri><rty>2</rty>
${actions(dispatch)}
  </Task>
  <Task sr="task9002">
    ${dates}<id>9002</id><nme>ioBroker Setup</nme><pri>10</pri>
${actions(setup)}
  </Task>
</TaskerData>
`;

if (releaseBuild) {
    if (!existsSync(file(projectFile)) || readFileSync(file(projectFile), 'utf8') !== xml) {
        throw new Error('Generate and commit the current Tasker project XML before signing a release.');
    }
} else if (existsSync(file(projectFile))) {
    const previousXml = readFileSync(file(projectFile), 'utf8');
    const previousProject = Number(
        /int projectRevision = (\d+);/.exec(previousXml)?.[1] ?? /int project = (\d+);/.exec(previousXml)?.[1] ?? 0,
    );
    if (previousProject > project.version || (previousProject === project.version && previousXml !== xml)) {
        throw new Error('Increase the Tasker project revision before changing the importable XML.');
    }
}

if (projectOnly) {
    writeFileSync(file(projectFile), xml);
    process.exit(0);
}

function renderHandler(source, readProject, legacy = false) {
    const xml = readProject();
    return Buffer.from(
        source
            .toString('utf8')
            // Releases before the XML was embedded as text used base64 inside the signed script.
            .replace("'@@TASKER_PROJECT_XML@@'", () => JSON.stringify(Buffer.from(xml).toString('base64')))
            .replace("'@@TASKER_PROJECT_XML_TEXT@@'", () => JSON.stringify(xml))
            .replace("'@@TASKER_LEGACY_PROJECT@@'", JSON.stringify(String(legacy))),
    );
}

function manifestFor(source, version, minProjectVersion) {
    return JSON.stringify({
        protocolVersion: 1,
        minProjectVersion,
        version,
        size: source.length,
        sha256: createHash('sha256').update(source).digest('hex'),
    });
}

const source = readFileSync(file('tasker/handler.js'));
function signHandler(version, minProjectVersion, legacy) {
    const script = renderHandler(source, () => xml, legacy);
    if (script.length < 1 || script.length > 65_536) {
        throw new Error('The handler must contain 1 to 65536 bytes.');
    }
    const manifest = manifestFor(script, version, minProjectVersion);
    const signed = {
        manifest,
        signature: sign('sha256', Buffer.from(manifest), key).toString('base64'),
        script: script.toString('base64'),
    };
    if (Buffer.byteLength(JSON.stringify({ ...signed, op: 'update' })) >= 65_536) {
        throw new Error('The signed Tasker update request must be smaller than 64 KiB.');
    }
    return signed;
}
const release = signHandler(handlerVersion, project.minProjectVersionForHandler, false);
release.legacy = signHandler(project.legacyHandlerVersion, 1, true);

function checkHandlerRevision(next, previous, sameSigningKey, reference) {
    const nextVersion = JSON.parse(next).version;
    const previousManifest = JSON.parse(previous);
    if (
        nextVersion < previousManifest.version ||
        (nextVersion === previousManifest.version && (!sameSigningKey || next !== JSON.stringify(previousManifest)))
    ) {
        throw new Error(`Increase the handler version before signing a change to the handler from ${reference}.`);
    }
}

function checkHandlerRevisions(previous, sameSigningKey, reference) {
    checkHandlerRevision(release.manifest, previous.manifest, sameSigningKey, reference);
    // Both variants use the same on-device revision counter. An updated pair must
    // allocate its legacy revision above the preceding pair's newest revision.
    const unchangedLegacy =
        release.manifest === previous.manifest && release.legacy.manifest === previous.legacy?.manifest;
    const legacyBaseline = unchangedLegacy ? previous.legacy.manifest : previous.manifest;
    checkHandlerRevision(release.legacy.manifest, legacyBaseline, sameSigningKey, reference);
}

if (existsSync(file(handlerFile))) {
    checkHandlerRevisions(JSON.parse(read(handlerFile)), sameKey, 'the checked-in package');
}

if (releaseBuild && process.env.GITHUB_REF_TYPE === 'tag') {
    const gitOptions = { cwd: file(''), stdio: ['ignore', 'pipe', 'ignore'] };
    const tags = execFileSync('git', ['tag', '--list', 'v*'], gitOptions).toString('utf8').trim().split('\n');
    const show = (tag, path) => execFileSync('git', ['show', `${tag}:${path}`], gitOptions);
    // A previous CI release can have shipped a handler newer than the bundle in Git.
    for (const tag of tags) {
        if (tag === process.env.GITHUB_REF_NAME || !/^v\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(tag)) {
            continue;
        }
        let tagProject;
        try {
            tagProject = JSON.parse(show(tag, 'tasker/project.json'));
        } catch (error) {
            if (error.status === 128) {
                continue; // This tag predates the Tasker project.
            }
            throw error;
        }
        let taggedPackage;
        if (tagProject.handlerVersion === undefined) {
            taggedPackage = JSON.parse(show(tag, handlerFile));
        } else {
            const tagSource = show(tag, 'tasker/handler.js');
            const tagXml = show(tag, projectFile).toString('utf8');
            taggedPackage = {
                manifest: manifestFor(
                    renderHandler(tagSource, () => tagXml),
                    tagProject.handlerVersion,
                    tagProject.minProjectVersionForHandler,
                ),
            };
            if (tagProject.legacyHandlerVersion !== undefined) {
                taggedPackage.legacy = {
                    manifest: manifestFor(
                        renderHandler(tagSource, () => tagXml, true),
                        tagProject.legacyHandlerVersion,
                        1,
                    ),
                };
            }
        }
        checkHandlerRevisions(taggedPackage, show(tag, publicKeyFile).toString('utf8') === publicPem, tag);
    }
}

if (!releaseBuild) {
    writeFileSync(file(projectFile), xml);
    writeFileSync(file(publicKeyFile), publicPem);
}
writeFileSync(file(handlerFile), `${JSON.stringify(release, null, 2)}\n`);
