/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global local, http_request_headers */
var bridge_route = 'respond';
var bridge_status = '500';
var bridge_body = '{"ok":false,"error":"Tasker bridge did not respond"}';
var bridge_request = '';
var bridge_file = '';
var handler_mode = '';
var handler_ready = '0';
var handler_status = '500';
var handler_body = '';
var handler_task = '';
var bridge_run = '0';

function rejectRequest(status, error) {
    bridge_status = String(status);
    bridge_body = JSON.stringify({ ok: false, error });
}

function authorized(token) {
    var headers =
        typeof http_request_headers !== 'undefined' && Array.isArray(http_request_headers) ? http_request_headers : [];
    if (!headers.length) {
        for (var index = 1; index <= 128; index++) {
            var header = local(`http_request_headers${index}`);
            if (!header || header === `%http_request_headers${index}`) {
                break;
            }
            headers.push(header);
        }
    }
    var match;
    for (var i = 0; i < headers.length; i++) {
        var item = /^\s*authorization\s*:\s*bearer\s+([0-9a-f]{64})\s*$/i.exec(String(headers[i]));
        if (!item) {
            continue;
        }
        if (match) {
            return false;
        }
        match = item[1];
    }
    if (!match) {
        return false;
    }
    var difference = 0;
    for (var position = 0; position < token.length; position++) {
        difference |= token.charCodeAt(position) ^ match.charCodeAt(position);
    }
    return difference === 0;
}

function readRequest() {
    var token = String(global('IoBrokerToken') || '');
    if (!/^[0-9a-f]{64}$/.test(token)) {
        rejectRequest(503, 'Run ioBroker Setup in Tasker first.');
        return;
    }
    if (!authorized(token)) {
        rejectRequest(401, 'Unauthorized.');
        return;
    }
    var raw = String(local('http_request_body') || '');
    if (raw.length > 100_000) {
        rejectRequest(413, 'Request is too large.');
        return;
    }
    try {
        var request = JSON.parse(raw);
        if (!request || !['hello', 'update', 'listTasks', 'status', 'run'].includes(request.op)) {
            rejectRequest(400, 'Unknown operation.');
            return;
        }
        bridge_request = raw;
        bridge_route = 'prepare';
    } catch {
        rejectRequest(400, 'Invalid JSON request.');
    }
}

readRequest();
