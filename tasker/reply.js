/* eslint-disable @typescript-eslint/no-unused-vars -- Tasker exports declared locals. */
/* global local */
var bridge_status = local('bridge_status');
var bridge_body = local('bridge_body');
var error = local('err');
if (error && error !== '%err') {
    bridge_status = '500';
    bridge_body = '{"ok":false,"error":"Tasker could not perform the requested task."}';
}
