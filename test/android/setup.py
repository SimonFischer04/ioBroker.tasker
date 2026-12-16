"""Install Tasker and import the two projects on a disposable English-language AVD."""

import os
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path
from xml.etree import ElementTree as ET

PACKAGE = 'net.dinglisch.android.taskerm'
SERIAL = os.environ.get('ANDROID_SERIAL', 'emulator-5554')
ROOT = Path(__file__).resolve().parents[2]
UI_DUMP = '/data/local/tmp/iobroker-tasker-ui.xml'


def adb(*args, check=True):
    result = subprocess.run(
        ['adb', '-s', SERIAL, *args], capture_output=True, text=True, timeout=90, check=check
    )
    return result.stdout.strip()


def shell(*args, check=True):
    return adb('shell', shlex.join(args), check=check)


def screen():
    shell('rm', '-f', UI_DUMP)
    shell('uiautomator', 'dump', UI_DUMP, check=False)
    tree = shell('cat', UI_DUMP, check=False)
    return ET.fromstring(tree).findall('.//node') if tree.startswith('<?xml') else []


def find(nodes, **attributes):
    return next((node for node in nodes if all(node.get(key) == value for key, value in attributes.items())), None)


def press(node, long=False):
    left, top, right, bottom = map(int, re.findall(r'\d+', node.get('bounds', '')))
    x, y = str((left + right) // 2), str((top + bottom) // 2)
    if long:
        shell('input', 'swipe', x, y, x, y, '900')
    else:
        shell('input', 'tap', x, y)


def wait_node(**attributes):
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        node = find(screen(), **attributes)
        if node is not None:
            return node
        time.sleep(0.5)
    raise RuntimeError(f'Tasker did not show {attributes}')


def tap(**attributes):
    press(wait_node(**attributes))


def launch():
    shell('am', 'start', '-n', f'{PACKAGE}/.Tasker')


def key(name):
    shell('input', 'keyevent', f'KEYCODE_{name}')


def dismiss_dialog(nodes):
    for label in ("Don't Show Again", 'STOP REMINDING', 'Got it', 'Dismiss', 'OK', 'Ok'):
        button = find(nodes, text=label)
        if button is not None:
            press(button)
            return True
    return False


def finish_onboarding():
    launch()
    deadline = time.monotonic() + 180
    scrolled = 0
    previous_screen = None
    while time.monotonic() < deadline:
        nodes = screen()
        app = nodes[0].get('package', '') if nodes else ''
        labels = [node.get('text') for node in nodes if node.get('text')]
        description = (app, labels)
        if description != previous_screen:
            print(f'Tasker onboarding ({app or "transition"}): {" | ".join(labels)[:400]}', flush=True)
            previous_screen = description

        if "Pixel Launcher isn't responding" in labels:
            press(wait_node(**{'resource-id': 'android:id/aerr_close'}))
            launch()
        elif app == 'com.android.settings':
            if 'Placeholder - Please Disable' in labels and (row := find(nodes, text='Show notifications')) is not None:
                toggle = find(nodes, **{'class': 'android.widget.Switch'})
                if toggle is None or toggle.get('checked') == 'true':
                    press(row)
                    time.sleep(1)
            key('BACK')
        elif app == 'com.android.chrome':
            key('BACK')
        elif app in {'com.android.permissioncontroller', 'com.google.android.permissioncontroller'}:
            button = next((node for node in nodes if node.get('text') in {'While using the app', 'Allow'}), None)
            if button is not None:
                press(button)
        elif app and app not in {PACKAGE, 'android'}:
            launch()
        elif find(nodes, text='Make Your Choice') is not None:
            press(wait_node(**{'content-desc': 'Tasker'}))
        elif find(nodes, text='Check all checkboxes to proceed') is not None:
            box = find(nodes, **{'class': 'android.widget.CheckBox', 'checked': 'false'})
            if box is not None:
                press(box)
            else:
                start, end = ('1750', '600') if scrolled % 4 < 2 else ('600', '1750')
                shell('input', 'swipe', '540', start, '540', end, '350')
                scrolled += 1
        elif (button := find(nodes, text='Accept')) is not None and (
            'Disclaimer' in labels or "Don't Accept" in labels
        ):
            press(button)
        elif (button := find(nodes, text='Proceed')) is not None:
            press(button)
        elif dismiss_dialog(nodes):
            pass
        elif find(nodes, text='TASKS') is not None and find(nodes, **{'content-desc': 'More options'}) is not None:
            return
        elif app == PACKAGE and len(nodes) == 1 and not labels:
            # Tasker can leave its transparent activity in front when Settings closes.
            launch()
        time.sleep(1)
    raise RuntimeError('Tasker onboarding did not reach the main tabs')


def import_project(file, project):
    folder = '/sdcard/Tasker/projects'
    shell('mkdir', '-p', folder)
    adb('push', str(file), f'{folder}/{file.name}')
    wait_node(text='TASKS')
    anchor = find(screen(), **{'content-desc': 'Default Project'})
    if anchor is None:
        anchor = wait_node(**{'resource-id': f'{PACKAGE}:id/tab_icon'})
    press(anchor, long=True)
    tap(text='Import Project')
    tap(text=file.name.removesuffix('.prj.xml'))
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        nodes = screen()
        if not dismiss_dialog(nodes) and find(nodes, text=project, **{'resource-id': f'{PACKAGE}:id/tab_text'}) is not None:
            return
        time.sleep(0.5)
    raise RuntimeError(f'Tasker did not import project {project}')


def apply_projects():
    apply = find(screen(), **{'content-desc': 'Apply'})
    if apply is not None:
        press(apply)
    key('BACK')


def reimport_project(file):
    finish_onboarding()
    tab = {'text': 'ioBroker', 'resource-id': f'{PACKAGE}:id/tab_text'}
    press(wait_node(**tab), long=True)
    tap(text='Delete')
    tap(text='Delete Contents')
    deadline = time.monotonic() + 40
    while find(screen(), **tab) is not None:
        if time.monotonic() >= deadline:
            raise RuntimeError('Tasker did not remove the v2 project')
        time.sleep(0.5)
    import_project(file, 'ioBroker')
    apply_projects()


def prepare(apk, token_path, project):
    if not re.fullmatch(r'emulator-\d+', SERIAL):
        raise RuntimeError('The test requires an Android emulator serial')
    adb('root')
    adb('wait-for-device')
    if shell('id', '-u') != '0':
        raise RuntimeError('The test requires a Google APIs emulator with adb root')
    adb('logcat', '-G', '8M')
    adb('logcat', '-c')
    adb('install', '-g', str(apk))
    for operation in ('MANAGE_EXTERNAL_STORAGE', 'SYSTEM_ALERT_WINDOW', 'WRITE_SETTINGS'):
        shell('appops', 'set', PACKAGE, operation, 'allow')
    shell('dumpsys', 'deviceidle', 'whitelist', f'+{PACKAGE}')
    shell('settings', 'put', 'system', 'screen_off_timeout', '600000')
    shell('locksettings', 'set-disabled', 'true')
    shell('wm', 'size', '1080x2400')
    shell('wm', 'dismiss-keyguard', check=False)

    print('Opening Tasker', flush=True)
    finish_onboarding()
    tap(**{'content-desc': 'More options'})
    tap(text='Preferences')
    tap(text='MISC')
    allow_external = wait_node(**{'resource-id': f'{PACKAGE}:id/allow_ext_checkbox'})
    if allow_external.get('checked') != 'true':
        press(allow_external)
        time.sleep(1)
        nodes = screen()
        confirmation = find(nodes, text='Yes')
        if confirmation is not None:
            press(confirmation)
        elif not dismiss_dialog(nodes) and find(nodes, **{'content-desc': 'Navigate up'}) is None:
            key('BACK')
    tap(**{'content-desc': 'Navigate up'})

    print('Importing Tasker projects', flush=True)
    import_project(project, 'ioBroker')
    import_project(ROOT / 'test' / 'android' / 'Smoke.prj.xml', 'Smoke')
    apply_projects()
    time.sleep(2)

    print('Running ioBroker Setup in Tasker', flush=True)
    shell(
        'am', 'broadcast', '-a', 'net.dinglisch.android.tasker.ACTION_TASK',
        '--es', 'version_number', '1.1', '--es', 'task_name', 'ioBroker Setup', '--ei', 'task_priority', '5',
    )
    deadline = time.monotonic() + 30
    prefs = f'/data/user/0/{PACKAGE}/shared_prefs/iobroker.tasker.identity.xml'
    while time.monotonic() < deadline:
        data = shell('cat', prefs, check=False)
        if data:
            token = ET.fromstring(data).findtext("string[@name='token']", '')
            if re.fullmatch(r'[0-9a-f]{64}', token):
                token_path.write_text(token, encoding='ascii')
                return
        time.sleep(0.5)
    raise RuntimeError('ioBroker Setup did not save its pairing token')


if __name__ == '__main__':
    try:
        if sys.argv[1] in {'--launch', '--reimport'}:
            if not re.fullmatch(r'emulator-\d+', SERIAL):
                raise RuntimeError('The test requires an Android emulator serial')
            if sys.argv[1] == '--launch':
                finish_onboarding()
                # Tasker starts monitoring after leaving its editor.
                key('BACK')
            else:
                reimport_project(Path(sys.argv[2]))
        else:
            prepare(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))
    except subprocess.CalledProcessError as error:
        detail = re.sub(r'[0-9a-fA-F]{64}', '[redacted]', f'{error.stdout}\n{error.stderr}')
        sys.exit(f'adb exited with code {error.returncode}\n{detail.strip()}')
