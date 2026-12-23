export function getAdapterHelp(
    namespace: string,
    interval: number,
): { help: string; commands: { command: string; write: boolean }[] } {
    return {
        commands: [
            { command: 'help', write: false },
            { command: 'runTask', write: true },
        ],
        help: `ioBroker.tasker monitors and controls configured Android devices through Tasker over local HTTP.

Use sendTo('${namespace}', 'help', {}, callback) for this read-only help. Admin's dm:* messages implement the Device Manager protocol.

Find devices under ${namespace}.devices and match their object names and IDs to the intended device. The device state paths below are relative to ${namespace}.devices.<deviceId>.
- ${namespace}.info.connection is true when at least one enabled device is reachable.
- info.online shows per-device reachability. info.lastSeen is the last successful contact in Unix milliseconds. Check info.lastError for device and handler update errors.
- info.lastCommandError records the most recent failed command and its error. Successful polls do not clear it.
- info.lastRunTask, info.lastRunAt, info.lastRunDuration and info.lastRunOutcome describe the most recent task attempt. The start and duration are in milliseconds. Outcomes are success, error or timeout.
- The configured status polling interval is ${interval} seconds.
- control.runTask accepts the exact name of an existing Tasker task as a string with ack false.
- tasks.<actionId> is a write-only boolean button for a configured task. Write true with ack false. Each press can start the task again.
- info.handlerVersion reports the active signed handler. info.updateAvailable is true when the bundled revision exceeds the highest revision Tasker has installed. Choose Handler update in Device Manager and confirm to install an available handler.
- info.projectVersion, info.projectLatestVersion and info.projectUpdateAvailable track the Tasker project. info.projectReimportRequired and info.projectNotice report the need and reason for a manual import. Use Device Manager for the download.
- info.taskerVersion reports the installed Android app. For the direct-download edition, info.taskerLatestVersion, info.taskerUpdateAvailable and info.taskerDownloadUrl report the latest stable APK and its official link on update. This APK must be installed manually.

Use sendTo('${namespace}', 'runTask', { deviceId, task }, callback) to run a task by name and get { ok: true } or { ok: false, error }.

Check that the target device is online before sending a command. Check the acknowledgment or callback afterwards. A timeout can leave task execution uncertain, so verify before trying again.`,
    };
}
