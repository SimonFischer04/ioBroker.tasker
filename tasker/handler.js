/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global local, bridge_tasks */
var handler_ready = '0';
var handler_status = '500';
var handler_body = '{"ok":false,"error":"Handler did not respond"}';
var handler_task = '';

function listTasks() {
    var tasks = typeof bridge_tasks !== 'undefined' && Array.isArray(bridge_tasks) ? bridge_tasks : [];
    if (!tasks.length) {
        for (var index = 1; index <= 1024; index++) {
            var name = local(`bridge_tasks${index}`);
            if (!name || name === `%bridge_tasks${index}`) {
                break;
            }
            tasks.push(name);
        }
    }
    return tasks.map(String).filter(name => name.startsWith('ioBroker: ') && name.length > 10);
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
                return [404, { ok: false, error: 'Task is missing or not approved.' }];
            }
            handler_task = request.task;
            return [200, { ok: true }];
        default:
            return [400, { ok: false, error: 'Unknown operation.' }];
    }
}

if (local('handler_mode') === 'selfTest') {
    var statusTest = handle({ op: 'status' });
    var rejectTest = handle({ op: 'run', task: 'Unapproved example' });
    if ([200, 503].includes(statusTest[0]) && rejectTest[0] === 404) {
        handler_ready = '1';
    }
} else {
    var result = handle(JSON.parse(local('bridge_request')));
    handler_status = String(result[0]);
    handler_body = JSON.stringify(result[1]);
    handler_ready = '1';
}
