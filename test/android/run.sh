#!/usr/bin/env bash
set -euo pipefail

export ANDROID_SERIAL="${ANDROID_SERIAL:-emulator-5554}"
[[ "$ANDROID_SERIAL" =~ ^emulator-[0-9]+$ ]]

export TASKER_E2E_TOKEN_FILE="$RUNNER_TEMP/tasker-e2e-token"
port=''
umask 077

cleanup() {
    local status=$?
    if (( status != 0 )); then
        local diagnostics="$RUNNER_TEMP/tasker-android-diagnostics"
        mkdir -p "$diagnostics"
        adb logcat -d -b main -b system -b crash \
            | sed -E 's/[0-9a-fA-F]{64}/[redacted]/g' > "$diagnostics/logcat.txt" || true
        adb shell uiautomator dump /data/local/tmp/iobroker-tasker-final.xml >/dev/null 2>&1 || true
        adb shell cat /data/local/tmp/iobroker-tasker-final.xml 2>/dev/null \
            | sed -E 's/[0-9a-fA-F]{64}/[redacted]/g' > "$diagnostics/screen.xml" || true
    fi
    if [[ -n "$port" ]]; then
        adb forward --remove "tcp:$port" || true
    fi
    rm -f "$TASKER_E2E_TOKEN_FILE"
}
trap cleanup EXIT

project_file=admin/Tasker.prj.xml
export TASKER_E2E_LEGACY_PROJECT="$RUNNER_TEMP/tasker-project-v1/Tasker.prj.xml"
mkdir -p "$(dirname "$TASKER_E2E_LEGACY_PROJECT")"
git show v0.0.2:admin/Tasker.prj.xml > "$TASKER_E2E_LEGACY_PROJECT"
if [[ "${TASKER_E2E_PROJECT:-bundled}" == legacy ]]; then
    project_file="$TASKER_E2E_LEGACY_PROJECT"
    export TASKER_E2E_LEGACY_RELEASE_DIR="$RUNNER_TEMP/tasker-release-v0.0.2"
    mkdir -p "$TASKER_E2E_LEGACY_RELEASE_DIR"
    for file in handler-release.json release-public.pem; do
        git show "v0.0.2:tasker/$file" > "$TASKER_E2E_LEGACY_RELEASE_DIR/$file"
    done
fi
python3 test/android/setup.py "$RUNNER_TEMP/Tasker.apk" "$TASKER_E2E_TOKEN_FILE" "$project_file"
printf '::add-mask::%s\n' "$(<"$TASKER_E2E_TOKEN_FILE")"
port=$(adb forward tcp:0 tcp:1821)
export TASKER_E2E_PORT="$port"
./node_modules/.bin/mocha test/android/e2e.js --exit
