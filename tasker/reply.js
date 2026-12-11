/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker reads these outputs in the HTTP response action. */
/* global err, bridge_status:writable, bridge_body:writable */
if (typeof err !== 'undefined' && err && err !== '%err') {
    bridge_status = '500';
    bridge_body = '{"ok":false,"error":"Tasker could not perform the requested task."}';
}
