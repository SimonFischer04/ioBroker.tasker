/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global bridge_request, bridge_tasks, handler_mode, http_request_headers, listFiles, shell */
var handler_ready = '0';
var handler_status = '500';
var handler_body = '{"ok":false,"error":"Handler did not respond"}';
var handler_task = '';
var bridgeTaskNames = ['ioBroker Dispatch', 'ioBroker Setup'];
var legacyProject = '@@TASKER_LEGACY_PROJECT@@' === 'true';

function legacyTask(name) {
    return name.startsWith('ioBroker: ') && name.length > 'ioBroker: '.length;
}

function availableTasks() {
    var tasks = typeof bridge_tasks !== 'undefined' && Array.isArray(bridge_tasks) ? bridge_tasks : [];
    return tasks.filter(name => typeof name === 'string' && name.trim() && !bridgeTaskNames.includes(name));
}

function supportsNamedTasks() {
    if (legacyProject || handler_mode === 'selfTest') {
        return !legacyProject;
    }
    // Reimporting a project keeps the active handler on disk. Ask the running
    // HTTP profile for its project version before allowing arbitrary task names.
    var token = String(global('IoBrokerToken') || '');
    var deviceId = String(global('IoBrokerDeviceId') || '');
    if (!/^[a-f0-9]{64}$/.test(token) || !deviceId) {
        return false;
    }
    var ports = new Set();
    var headers =
        typeof http_request_headers !== 'undefined' && Array.isArray(http_request_headers) ? http_request_headers : [];
    for (var header of headers) {
        var host = /^host:\s*\S+:(\d{1,5})\s*$/i.exec(header);
        if (host && Number(host[1]) > 0 && Number(host[1]) <= 65535) {
            ports.add(Number(host[1]));
            break;
        }
    }
    ports.add(1821);
    for (var port of ports) {
        try {
            var request = `POST /iobroker HTTP/1.0\\r\\nHost: localhost\\r\\nAuthorization: Bearer ${token}\\r\\nContent-Type: application/json\\r\\nContent-Length: 14\\r\\nConnection: close\\r\\n\\r\\n{"op":"hello"}`;
            var response = String(shell(`printf '${request}' | nc -w 1 -W 2 127.0.0.1 ${port}`, false, 3) || '');
            var hello = JSON.parse(response.split(/\r?\n\r?\n/)[1]);
            if (hello.ok && hello.protocolVersion === 1 && hello.deviceId === deviceId) {
                return hello.projectVersion >= 2;
            }
        } catch {
            // An unrecognized response cannot authorize an arbitrary task name.
        }
    }
    return false;
}

function writeBundledProject() {
    var projectBase64 = '@@TASKER_PROJECT_XML@@';
    // Leave time for Tasker to return the response before the JavaScript action expires.
    var deadline = Date.now() + 6_000;
    function runFileCommand(command) {
        var seconds = Math.floor((deadline - Date.now()) / 1000);
        if (seconds < 1) {
            throw new Error('Downloads operation timed out.');
        }
        return shell(command, false, seconds);
    }
    try {
        var files = String(listFiles('Download', true) || '')
            .split(/\r?\n/)
            .map(path => path.split('/').pop());
        var occupied = new Set(files.map(name => name.toLowerCase()));
        for (var existing of files) {
            var file = /^ioBroker Tasker-[a-zA-Z0-9]{12}$/.test(existing) ? `${existing}/Tasker.prj.xml` : existing;
            if (file === existing && !/^Tasker(?: \([1-9]\d*\))?\.prj\.xml$/i.test(existing)) {
                continue;
            }
            var contents = runFileCommand(`base64 < '/sdcard/Download/${file}'`);
            if (typeof contents === 'string' && contents.replace(/\s/g, '') === projectBase64) {
                return [200, { ok: true, projectPath: `Download/${file}` }];
            }
        }
        for (var index = 0; ; index++) {
            var name = index === 0 ? 'Tasker.prj.xml' : `Tasker (${index}).prj.xml`;
            if (occupied.has(name.toLowerCase())) {
                continue;
            }
            // A hard link publishes the complete XML without replacing an existing entry.
            // On shared storage without links, publish its uniquely named directory instead.
            var command = [
                "downloads='/sdcard/Download'",
                `name='${name}'`,
                'target="$downloads/$name"',
                'tmp=$(mktemp -d "$downloads/.iobroker-tasker.XXXXXXXXXXXX") || exit 1',
                'trap \'if [ -n "$tmp" ]; then rm -f -- "$tmp/Tasker.prj.xml"; rmdir -- "$tmp"; fi\' EXIT',
                "trap 'exit 1' HUP INT TERM",
                `expected='${projectBase64}'`,
                'echo "$expected" | base64 -d > "$tmp/Tasker.prj.xml" || exit 1',
                '[ "$(base64 < "$tmp/Tasker.prj.xml" | tr -d \'\r\n\')" = "$expected" ] || exit 1',
                'if ln -T -- "$tmp/Tasker.prj.xml" "$target" 2>/dev/null; then',
                '    echo "$name"',
                'elif [ -e "$target" ] || [ -L "$target" ]; then',
                '    echo occupied',
                'else',
                '    folder="ioBroker Tasker-${tmp##*.}"',
                '    if mv -nT -- "$tmp" "$downloads/$folder" && [ ! -e "$tmp" ]; then',
                '        tmp=',
                '        echo "$folder/Tasker.prj.xml"',
                '    fi',
                'fi',
            ].join('\n');
            var result = String(runFileCommand(command) || '').trim();
            if (result === name || /^ioBroker Tasker-[a-zA-Z0-9]{12}\/Tasker\.prj\.xml$/.test(result)) {
                return [200, { ok: true, projectPath: `Download/${result}` }];
            }
            if (result !== 'occupied') {
                break;
            }
        }
    } catch {
        // A storage error must not trigger a rollback of the active handler.
    }
    return [403, { ok: false, error: 'Tasker could not save the project in Downloads. Check its file access.' }];
}

function handle(request) {
    switch (request.op) {
        case 'status': {
            if (request.saveProject === true) {
                return writeBundledProject();
            }
            if (!supportsNamedTasks()) {
                var screen = String(global('SCREEN'));
                return screen === 'on' || screen === 'off'
                    ? [200, { ok: true, display: screen === 'on' }]
                    : [503, { ok: false, error: 'Display state is unavailable.' }];
            }
            return [200, { ok: true }];
        }
        case 'listTasks': {
            var tasks = availableTasks();
            return [200, { ok: true, tasks: supportsNamedTasks() ? tasks : tasks.filter(legacyTask) }];
        }
        case 'run':
            if (
                typeof request.task !== 'string' ||
                !availableTasks().includes(request.task) ||
                (!legacyTask(request.task) && !supportsNamedTasks())
            ) {
                return [404, { ok: false, error: 'Task is missing or reserved for the ioBroker project.' }];
            }
            handler_task = request.task;
            return [200, { ok: true }];
        default:
            return [400, { ok: false, error: 'Unknown operation.' }];
    }
}

if (handler_mode === 'selfTest') {
    var statusTest = handle({ op: 'status' });
    var rejectTest = handle({ op: 'run', task: bridgeTaskNames[0] });
    if ((statusTest[0] === 200 || (legacyProject && statusTest[0] === 503)) && rejectTest[0] === 404) {
        handler_ready = '1';
    }
} else {
    var result = handle(JSON.parse(bridge_request));
    handler_status = String(result[0]);
    handler_body = JSON.stringify(result[1]);
    handler_ready = '1';
}
