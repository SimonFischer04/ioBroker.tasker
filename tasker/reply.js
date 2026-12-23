/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker reads these outputs in the HTTP response action. */
/* global err, bridge_request, bridge_result, bridge_status:writable, bridge_body:writable */
if (typeof err !== 'undefined' && err && err !== '%err') {
    bridge_status = '500';
    bridge_body = '{"ok":false,"error":"Tasker could not perform the requested task."}';
} else if (typeof bridge_result !== 'undefined' && JSON.parse(bridge_request).returnValue === true) {
    var value = String(bridge_result);
    if (value.length > 4096) {
        bridge_status = '422';
        bridge_body = '{"ok":false,"error":"Tasker return value exceeds 4096 characters."}';
    } else {
        bridge_body = JSON.stringify({ ok: true, value });
    }
}
