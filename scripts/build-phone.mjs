import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = relative => new URL(`../${relative}`, import.meta.url);
const read = relative => readFileSync(file(relative), 'utf8').trimEnd();
const projectFile = 'admin/Tasker.prj.xml';
const handlerFile = 'tasker/handler-release.json';
const publicKeyFile = 'tasker/release-public.pem';
const [keyPath, versionArg, ...flags] = process.argv.slice(2);
const replacingKey = flags.length === 1 && flags[0] === '--new-project-key';
const project = JSON.parse(read('tasker/project.json'));
const positiveRevision = value => Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647;

if (
    !keyPath ||
    !/^[1-9]\d*$/.test(versionArg ?? '') ||
    !positiveRevision(Number(versionArg)) ||
    (flags.length && !replacingKey)
) {
    throw new Error(
        'Usage: npm run build:phone -- <RSA private key PEM> <positive handler version> [--new-project-key]',
    );
}
if (
    !positiveRevision(project.version) ||
    ![project.appUpdatesSince, project.minProjectVersionForHandler].every(
        value => positiveRevision(value) && value <= project.version,
    )
) {
    throw new Error('Invalid Tasker project revision metadata.');
}

const key = createPrivateKey(readFileSync(keyPath));
if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('Use an RSA release key with at least 2048 bits.');
}
const publicKey = createPublicKey(key);
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const publicDer = publicKey.export({ type: 'spki', format: 'der' });
const keyId = createHash('sha256').update(publicDer).digest('hex').slice(0, 20);
const sameKey = !existsSync(file(publicKeyFile)) || readFileSync(file(publicKeyFile), 'utf8') === publicPem;
if (!sameKey && !replacingKey) {
    throw new Error(
        'This key requires a project reimport. Use the same key or bump the project revision and specify --new-project-key.',
    );
}

const script = readFileSync(file('tasker/handler.js'));
if (script.length < 1 || script.length > 65_536) {
    throw new Error('The handler must contain 1 to 65536 bytes.');
}
const manifest = JSON.stringify({
    protocolVersion: 1,
    minProjectVersion: project.minProjectVersionForHandler,
    version: Number(versionArg),
    size: script.length,
    sha256: createHash('sha256').update(script).digest('hex'),
});
if (existsSync(file(handlerFile))) {
    const oldManifest = JSON.parse(JSON.parse(read(handlerFile)).manifest);
    if (
        Number(versionArg) < oldManifest.version ||
        (Number(versionArg) === oldManifest.version && (!sameKey || manifest !== JSON.stringify(oldManifest)))
    ) {
        throw new Error('Increase the handler version before signing a different handler.');
    }
}
const release = {
    manifest,
    signature: sign('sha256', Buffer.from(manifest), key).toString('base64'),
    script: script.toString('base64'),
};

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
const performTask = action(
    130,
    [
        string(0, '%handler_task'),
        int(1, '%priority+1'),
        string(2),
        string(3),
        string(4),
        int(5, 0),
        int(6, 0),
        string(7),
        int(8, 0),
        int(9, 0),
        int(10, 0),
    ],
    { continueOnError: true },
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
    ...route('selfTest', execute, complete),
    ...route(
        'execute',
        action(347, [int(0, 7), string(1), string(2, '%bridge_tasks')], { continueOnError: true }),
        execute,
        complete,
        ...block(
            '%bridge_run',
            '1',
            action(549, [string(0, '%err'), int(1, 0), int(2, 1), int(3, 0)]),
            performTask,
            js(read('tasker/reply.js')),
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

if (existsSync(file(projectFile))) {
    const previousXml = readFileSync(file(projectFile), 'utf8');
    const previousProject = Number(/int project = (\d+);/.exec(previousXml)?.[1] ?? 0);
    if (previousProject > project.version || (previousProject === project.version && previousXml !== xml)) {
        throw new Error('Increase the Tasker project revision before changing the importable XML.');
    }
}
writeFileSync(file(projectFile), xml);
writeFileSync(file(handlerFile), `${JSON.stringify(release, null, 2)}\n`);
writeFileSync(file(publicKeyFile), publicPem);
