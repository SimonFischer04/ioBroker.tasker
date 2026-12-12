/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global bridge_request, bridge_tasks, handler_mode */
var handler_ready = '0';
var handler_status = '500';
var handler_body = '{"ok":false,"error":"Handler did not respond"}';
var handler_task = '';
var bridgeTaskNames = ['ioBroker Dispatch', 'ioBroker Setup'];

function listTasks() {
    var tasks = typeof bridge_tasks !== 'undefined' && Array.isArray(bridge_tasks) ? bridge_tasks : [];
    return tasks.filter(name => typeof name === 'string' && name.trim() && !bridgeTaskNames.includes(name));
}

function handle(request) {
    switch (request.op) {
        case 'status': {
            var screen = String(global('SCREEN'));
            return screen === 'on' || screen === 'off'
                ? [200, { ok: true, display: screen === 'on' }]
                : [503, { ok: false, error: 'Display state is unavailable.' }];
        }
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
    if ([200, 503].includes(statusTest[0]) && rejectTest[0] === 404) {
        handler_ready = '1';
    }
} else {
    var result = handle(JSON.parse(bridge_request));
    handler_status = String(result[0]);
    handler_body = JSON.stringify(result[1]);
    handler_ready = '1';
}
