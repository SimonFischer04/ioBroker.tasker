/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global bridge_request, bridge_tasks, handler_mode, listFiles, readFile, writeFile */
var handler_ready = '0';
var handler_status = '500';
var handler_body = '{"ok":false,"error":"Handler did not respond"}';
var handler_task = '';
var bridgeTaskNames = ['ioBroker Dispatch', 'ioBroker Setup'];

function listTasks() {
    var tasks = typeof bridge_tasks !== 'undefined' && Array.isArray(bridge_tasks) ? bridge_tasks : [];
    return tasks.filter(name => typeof name === 'string' && name.trim() && !bridgeTaskNames.includes(name));
}

function writeBundledProject() {
    var projectXml = '@@TASKER_PROJECT_XML@@';
    try {
        var files = String(listFiles('Download', true) || '')
            .split(/\r?\n/)
            .map(path => path.split('/').pop());
        for (var index = 0; index <= files.length; index++) {
            var name = index === 0 ? 'Tasker.prj.xml' : `Tasker (${index}).prj.xml`;
            var path = `Download/${name}`;
            if (files.includes(name)) {
                if (readFile(path) === projectXml) {
                    return [200, { ok: true, projectPath: path }];
                }
            } else {
                if (writeFile(path, projectXml, false)) {
                    return [200, { ok: true, projectPath: path }];
                }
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
        case 'status':
            return request.saveProject === true ? writeBundledProject() : [200, { ok: true }];
        case 'listTasks':
            return [200, { ok: true, tasks: listTasks() }];
        case 'run':
            if (typeof request.task !== 'string' || !listTasks().includes(request.task)) {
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
    if (statusTest[0] === 200 && rejectTest[0] === 404) {
        handler_ready = '1';
    }
} else {
    var result = handle(JSON.parse(bridge_request));
    handler_status = String(result[0]);
    handler_body = JSON.stringify(result[1]);
    handler_ready = '1';
}
