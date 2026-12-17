/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global bridge_file, bridge_request, bridge_tasks, handler_mode, listFiles, readFile, shell */
var handler_ready = '0';
var handler_status = '500';
var handler_body = '{"ok":false,"error":"Handler did not respond"}';
var handler_task = '';
var bridgeTaskNames = ['ioBroker Dispatch', 'ioBroker Setup'];
var legacyProject = '@@TASKER_LEGACY_PROJECT@@' === 'true';

function executingProject() {
    if (legacyProject) {
        return 1;
    }
    if (handler_mode === 'selfTest') {
        return 2;
    }
    // Both installed dispatchers stage the script in Tasker's private files directory.
    // Read the dispatcher from the configuration Tasker loads at startup.
    var file = typeof bridge_file === 'string' ? bridge_file : '';
    if (!/^\/data\/(?:user\/\d+|data)\/[\w.]+\/files\/iobroker-handler-[\w-]+\.js$/.test(file)) {
        return 0;
    }
    try {
        var config = readFile(file.replace(/[^/]+$/, 'autobackup.xml'));
        if (typeof config !== 'string') {
            return 0;
        }
        var dispatchers = (config.match(/<Task\b[^>]*>[\s\S]*?<\/Task>/g) || []).filter(task =>
            /<nme>ioBroker Dispatch<\/nme>/.test(task),
        );
        if (dispatchers.length === 1) {
            var revisions = [...dispatchers[0].matchAll(/\bint project = ([12]);/g)];
            if (revisions.length === 3 && revisions.every(revision => revision[1] === revisions[0][1])) {
                return Number(revisions[0][1]);
            }
        }
    } catch {
        // A missing or unreadable configuration cannot establish support for arbitrary task names.
    }
    return 0;
}

function listTasks(projectVersion) {
    var tasks = typeof bridge_tasks !== 'undefined' && Array.isArray(bridge_tasks) ? bridge_tasks : [];
    return tasks.filter(
        name =>
            typeof name === 'string' &&
            name.trim() &&
            !bridgeTaskNames.includes(name) &&
            (projectVersion === 2 || (name.startsWith('ioBroker: ') && name.length > 'ioBroker: '.length)),
    );
}

function encodeBase64(text) {
    var bytes = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var encoded = '';
    for (var index = 0; index < bytes.length; index += 3) {
        var first = bytes.charCodeAt(index);
        var second = bytes.charCodeAt(index + 1);
        var third = bytes.charCodeAt(index + 2);
        encoded += alphabet[first >> 2];
        encoded += alphabet[((first & 3) << 4) | (second >> 4)];
        encoded += index + 1 < bytes.length ? alphabet[((second & 15) << 2) | (third >> 6)] : '=';
        encoded += index + 2 < bytes.length ? alphabet[third & 63] : '=';
    }
    return encoded;
}

function writeBundledProject() {
    // Keep the signed package compact while passing only a single line of data to Tasker's shell.
    var projectBase64 = encodeBase64('@@TASKER_PROJECT_XML_TEXT@@');
    // Leave time for Tasker to return the response before the JavaScript action expires.
    var deadline = Date.now() + 6_000;
    var failure = 'Tasker returned no result while saving the project in Downloads.';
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
            // On shared storage without links, rename the verified file inside its reserved directory.
            var command = [
                "downloads='/sdcard/Download'",
                `name='${name}'`,
                'target="$downloads/$name"',
                'tmp=$(mktemp -d "$downloads/ioBroker Tasker-XXXXXXXXXXXX") || { echo mkdir-failed; exit 0; }',
                'staged="$tmp/.Tasker.prj.xml"',
                'trap \'if [ -n "$tmp" ]; then rm -f -- "$staged"; rmdir -- "$tmp"; fi\' EXIT',
                "trap 'exit 1' HUP INT TERM",
                `expected='${projectBase64}'`,
                'echo "$expected" | base64 -d > "$staged" || { echo write-failed; exit 0; }',
                '[ "$(base64 < "$staged" | tr -d \'\r\n\')" = "$expected" ] || { echo verify-failed; exit 0; }',
                'if ln -T -- "$staged" "$target" 2>/dev/null; then',
                '    echo "$name"',
                'elif [ -e "$target" ] || [ -L "$target" ]; then',
                '    echo occupied',
                'else',
                '    folder="${tmp##*/}"',
                '    destination="$tmp/Tasker.prj.xml"',
                '    if [ ! -e "$destination" ] && [ ! -L "$destination" ] &&',
                '        mv -n -- "$staged" "$destination" && [ ! -e "$staged" ] && [ -f "$destination" ]; then',
                '        tmp=',
                '        echo "$folder/Tasker.prj.xml"',
                '    else',
                '        echo publish-failed',
                '    fi',
                'fi',
            ].join('\n');
            var result = String(runFileCommand(command) || '').trim();
            if (result === name || /^ioBroker Tasker-[a-zA-Z0-9]{12}\/Tasker\.prj\.xml$/.test(result)) {
                return [200, { ok: true, projectPath: `Download/${result}` }];
            }
            if (result !== 'occupied') {
                var failures = {
                    'mkdir-failed': 'Tasker could not create a folder in Downloads. Check its file access.',
                    'write-failed': 'Tasker could not write the project file in Downloads.',
                    'verify-failed': 'Tasker could not verify the saved project file.',
                    'publish-failed': 'Tasker could not rename the saved project file in Downloads.',
                };
                if (Object.prototype.hasOwnProperty.call(failures, result)) {
                    failure = failures[result];
                }
                break;
            }
        }
    } catch {
        // A storage error must not trigger a rollback of the active handler.
        failure = 'Tasker could not finish the Downloads operation.';
    }
    return [403, { ok: false, error: failure }];
}

function handle(request) {
    switch (request.op) {
        case 'status': {
            if (request.saveProject === true) {
                return writeBundledProject();
            }
            if (legacyProject || (handler_mode !== 'selfTest' && executingProject() === 1)) {
                var screen = String(global('SCREEN'));
                return screen === 'on' || screen === 'off'
                    ? [200, { ok: true, display: screen === 'on' }]
                    : [503, { ok: false, error: 'Display state is unavailable.' }];
            }
            return [200, { ok: true }];
        }
        case 'listTasks':
            return [200, { ok: true, tasks: listTasks(executingProject()) }];
        case 'run':
            if (typeof request.task !== 'string' || !listTasks(executingProject()).includes(request.task)) {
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
