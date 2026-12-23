JSONObject taskerApp() throws Exception {
    PackageManager packages = context.getPackageManager();
    String packageName = context.getPackageName();
    PackageInfo info = packages.getPackageInfo(packageName, PackageManager.GET_PERMISSIONS);
    // The official direct build requests APK installation. The Play build omits it.
    String edition = "unknown";
    if (info.requestedPermissions != null
            && Arrays.asList(info.requestedPermissions).contains("android.permission.REQUEST_INSTALL_PACKAGES")) {
        edition = "direct";
    } else if ("com.android.vending".equals(packages.getInstallerPackageName(packageName))
            || info.applicationInfo.targetSdkVersion >= 33) {
        edition = "play";
    }
    return new JSONObject().put("version", info.versionName).put("edition", edition);
}

void prepareRequest() throws Exception {
    JSONObject request = new JSONObject(tasker.getVariable("bridge_request"));
    String operation = request.getString("op");
    JSONObject storage;
    synchronized (context.getApplicationContext()) {
        storage = storedHandler();
    }
    JSONObject active = storage.optJSONObject("active");
    if ("hello".equals(operation)) {
        String id = tasker.getVariable("IoBrokerDeviceId");
        if (id == null || !id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) {
            reject(503, "Run ioBroker Setup in Tasker first.");
            return;
        }
        int handlerVersion = active == null ? 0 : active.getInt("version");
        JSONObject hello = new JSONObject().put("ok", true).put("deviceId", id)
            .put("protocolVersion", 1).put("projectVersion", projectRevision)
            .put("handlerVersion", handlerVersion)
            .put("highestHandlerVersion", storage.optInt("highest", handlerVersion));
        try {
            hello.put("taskerApp", taskerApp());
        } catch (Exception unavailableAppMetadata) {
            // Keep the bridge available if Tasker cannot determine its app metadata.
        }
        respond(200, hello);
        return;
    }
    if ("update".equals(operation)) {
        JSONObject candidate;
        try {
            candidate = verifiedPackage(request);
        } catch (Exception invalidPackage) {
            reject(422, "Invalid or incompatible signed handler.");
            return;
        }
        int revision = candidate.getInt("version");
        if (active != null && active.getString("manifest").equals(candidate.getString("manifest"))) {
            respond(200, new JSONObject().put("ok", true));
            return;
        }
        if (revision <= storage.optInt("highest", 0)) {
            reject(409, "Increase the handler version before installing again.");
            return;
        }
        tasker.setVariable("handler_mode", "selfTest");
        tasker.setVariable("bridge_file", stageScript(candidate).getAbsolutePath());
        tasker.setVariable("bridge_route", "selfTest");
        return;
    }
    if (active == null) {
        reject(503, "No Tasker handler is installed.");
        return;
    }
    tasker.setVariable("handler_mode", "execute");
    tasker.setVariable("bridge_active_version", Integer.toString(active.getInt("version")));
    tasker.setVariable("bridge_file", stageScript(active).getAbsolutePath());
    tasker.setVariable("bridge_route", "execute");
}

tasker.setVariable("bridge_route", "respond");
try {
    prepareRequest();
} catch (Exception unavailableStorage) {
    reject(503, "Could not read or stage the Tasker handler.");
}
