![Logo](admin/tasker.png)
# ioBroker.tasker

[![NPM version](https://img.shields.io/npm/v/iobroker.tasker.svg)](https://www.npmjs.com/package/iobroker.tasker)
[![Downloads](https://img.shields.io/npm/dm/iobroker.tasker.svg)](https://www.npmjs.com/package/iobroker.tasker)
![Number of Installations](https://iobroker.live/badges/tasker-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/tasker-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.tasker.png?downloads=true)](https://nodei.co/npm/iobroker.tasker/)

**Tests:** ![Test and Release](https://github.com/SimonFischer04/ioBroker.tasker/workflows/Test%20and%20Release/badge.svg)

## tasker adapter for ioBroker

Control Android devices with Tasker over the local network. One ioBroker instance can manage multiple phones and tablets in the Device Manager.

[Tasker website](https://tasker.joaoapps.com/)

## Requirements

- Node.js 22 or newer, js-controller 6.0.11 or newer, and ioBroker Admin 7.8.20 or newer.
- Tasker 6.6.18 or newer on each device. The project uses the HTTP Request event and the Java Code action.
- A trusted LAN or VPN between the ioBroker host and the Android device. The project uses local HTTP with a per-device bearer token and defaults to TCP port 1821.

## Set up a device

1. Download `Tasker.prj.xml` in the Tasker instance settings or use [the bundled file](admin/Tasker.prj.xml). In Tasker, long-press a project tab and import the file. Enable the **ioBroker HTTP** profile.
2. Run **ioBroker Setup**. It copies the bearer token to the clipboard. The token can also be found in Tasker's `%IoBrokerToken` global.
3. Choose **Add Tasker device** under the **Devices** tab or in the Device Manager. Enter the phone's address, port and token. The adapter installs the signed handler automatically.
4. On the device card, choose **Load tasks**. Select existing named Tasker tasks to expose as buttons. To create a display switch, optionally select two existing tasks that turn the screen on and off.

The bearer token authorizes commands at the Tasker endpoint. The Device Manager selection controls which task buttons ioBroker exposes.

Devices using Tasker project v1 need a one-time import of v2 to use arbitrary task names. Open the **Project** indicator on the device card to download the project, import it in Tasker, and replace the **ioBroker** project. Enable the **ioBroker HTTP** profile and run **ioBroker Setup**. Setup restores the device ID and token, so the existing ioBroker device and its assignments can be reused.

## Data points

Device IDs remain stable when their name or network address changes. Each device has the following states under `tasker.0.devices.<deviceId>`.

| ID | Use |
| --- | --- |
| `tasks.<actionId>` | Write `true` with `ack: false` for each task press. |
| `control.display` | Write `true` or `false` with `ack: false` to request display on or off. Available when both display tasks are assigned. |
| `status.display` | Screen state observed by Tasker, polled and read again after a display command. |
| `info.online`, `info.lastSeen`, `info.lastError` | Reachability, timestamp of the last successful contact and current device or handler update error. |
| `info.lastCommandError` | Most recent failed command and its error. Successful status polls leave it available for diagnosis. |
| `info.handlerVersion`, `info.updateAvailable` | Active signed handler version and whether the bundled revision exceeds the highest revision Tasker has installed. |
| `info.projectVersion`, `info.projectLatestVersion`, `info.projectUpdateAvailable`, `info.projectReimportRequired`, `info.projectNotice` | Tasker project revisions and reimport diagnostics. |
| `info.taskerVersion`, `info.taskerLatestVersion`, `info.taskerUpdateAvailable`, `info.taskerDownloadUrl` | Installed Tasker app version and direct-download update information. |

Write to `control.display` from your VIS widget or automation in place of separate `/on` and `/off` requests. The adapter acknowledges the write (`ack: true`) after Tasker returns success. If the device is unreachable or Tasker rejects the command, the write stays unacknowledged. The adapter logs a warning and stores the error in `info.lastCommandError`. Each command is attempted once. Use `status.display` to check the screen state reported by Tasker. If a command times out, check the device before retrying because the task may already have run.

## MCP help

The adapter advertises `common.supportedMessages.help` for clients using ioBroker's `adapter_help`. The read-only response lists the instance's states and provides operation instructions.

```javascript
sendTo('tasker.0', 'help', {}, response => log(response.help));
```

## Updates

- **Handler.** The adapter ships a signed handler and installs compatible updates over HTTP. Tasker verifies the package and self-tests it before activation. After a rollback, the adapter waits for a signed revision newer than the highest revision Tasker has installed.
- **Project.** The Device Manager compares the installed and bundled project revisions. It shows the reason for a manual reimport and links to the XML. Import it in Tasker and confirm replacing the **ioBroker** project. Run **ioBroker Setup** to restore the saved token if needed.
- **Tasker app.** The adapter checks the [official direct-download archive](https://tasker.joaoapps.com/releases/direct/) about once a day after detecting a direct build. Use **Check for Tasker app updates** for an immediate check. The download link points to the latest stable APK when an update is available. Install it manually on Android.

## Development

```sh
npm run check
npm run lint
npm test
npm run build
npm run test:integration
```

For changes to the handler or its minimum project version, increase `handlerVersion` in `tasker/project.json`. For changes to the importable Tasker project, increase `version` in the same file. Run `npm run build:phone -- /path/to/release-private.pem` and commit the regenerated `tasker/handler-release.json` and any changes to `admin/Tasker.prj.xml`. PR tests verify the checked-in bundle's signature, source and revision metadata using the public key. Store the private key outside the repository.

To rotate the signing key, increase both versions and run `npm run build:phone -- /path/to/new-key.pem <handlerVersion> --new-project-key`. Commit the updated public key and generated files. Devices need to reimport the project that pins the new key.

### Release signing

Add the private PEM that matches `tasker/release-public.pem` as the repository Actions secret `TASKER_RELEASE_PRIVATE_KEY`. Use **Settings → Secrets and variables → Actions** or the GitHub CLI.

```sh
gh secret set TASKER_RELEASE_PRIVATE_KEY --repo SimonFischer04/ioBroker.tasker < /path/to/release-private.pem
```

After the tag passes the regular tests, the deploy job signs `tasker/handler-release.json` from the tagged source and includes the generated file in the npm package. The job checks the pinned public key, the committed project XML and handler revisions from earlier tags. An unchanged handler can keep its revision. A handler with different content or compatibility metadata needs a higher revision. Only the tag-deploy signing step receives the repository secret.

Before a release, verify import, pairing, display and task control, a signed upgrade and rollback on a physical Android device. The HTTP Request and Tasker action layouts were cross-checked against the [TaskerMCP project](https://github.com/pmaxhogan/tasker-mcp/blob/main/scripts/build-phone-project.ts) and Tasker's action documentation.

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**

- (SimonFischer04) Select existing Tasker tasks by name in Device Manager and report transport errors consistently on the device card.

### 0.0.2 (2026-12-12)

- (SimonFischer04) Add local Tasker control, multi-device management, signed handler and project updates, direct APK update checks and MCP help.

### 0.0.1

- (SimonFischer04) Initialize the adapter repository.

[Older changelog entries](CHANGELOG_OLD.md)

## License

MIT License

Copyright (c) 2026 SimonFischer04 <simi.fischa@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
