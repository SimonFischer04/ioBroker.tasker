void completeRequest() throws Exception {
    boolean ready = "1".equals(tasker.getVariable("handler_ready"));
    JSONObject request = new JSONObject(tasker.getVariable("bridge_request"));
    if ("update".equals(request.getString("op"))) {
        if (!ready) {
            reject(422, "The candidate handler failed its self-test.");
            return;
        }
        JSONObject candidate = verifiedPackage(request);
        synchronized (context.getApplicationContext()) {
            JSONObject storage = storedHandler();
            JSONObject active = storage.optJSONObject("active");
            int revision = candidate.getInt("version");
            if (active != null && active.getString("manifest").equals(candidate.getString("manifest"))) {
                respond(200, new JSONObject().put("ok", true));
                return;
            }
            if (revision <= storage.optInt("highest", 0)) {
                reject(409, "The handler version is no longer newer.");
                return;
            }
            JSONObject next = new JSONObject().put("active", candidate).put("highest", revision);
            if (active != null) {
                next.put("previous", active);
            }
            writeStore(next);
        }
        respond(200, new JSONObject().put("ok", true));
        return;
    }
    if (!ready) {
        synchronized (context.getApplicationContext()) {
            JSONObject storage = storedHandler();
            JSONObject active = storage.optJSONObject("active");
            JSONObject previous = storage.optJSONObject("previous");
            if (active != null && Integer.toString(active.getInt("version")).equals(tasker.getVariable("bridge_active_version"))) {
                storage.remove("previous");
                if (previous == null) {
                    storage.remove("active");
                } else {
                    storage.put("active", previous);
                }
                writeStore(storage);
            }
        }
        reject(503, "The active handler failed to execute.");
        return;
    }
    int status = Integer.parseInt(tasker.getVariable("handler_status"));
    JSONObject body = new JSONObject(tasker.getVariable("handler_body"));
    respond(status, body);
    String task = tasker.getVariable("handler_task");
    // The verified handler checks Tasker's task list and excludes the bridge's own tasks.
    if ("run".equals(request.getString("op")) && status == 200 && body.optBoolean("ok")
            && task != null && !task.isEmpty() && task.equals(request.optString("task"))) {
        tasker.setVariable("bridge_run", "1");
    }
}

try {
    completeRequest();
} catch (Exception unavailableStorage) {
    reject(503, "Could not complete the Tasker handler operation.");
} finally {
    String path = tasker.getVariable("bridge_file");
    if (path != null && path.startsWith(files.getAbsolutePath() + "/iobroker-handler-")) {
        new File(path).delete();
    }
}
