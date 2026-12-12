export const directReleaseIndex = 'https://tasker.joaoapps.com/releases/direct/';

export interface TaskerAppRelease {
    version: string;
    url: string;
}

function versionParts(version: string): number[] | undefined {
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?([a-z_-][a-z\d._-]*)?$/i.exec(version);
    return (match && [Number(match[1]), Number(match[2]), Number(match[3] ?? 0), match[4] ? 0 : 1]) || undefined;
}

export function hasNewerTaskerApp(current: string, latest: string): boolean {
    const installed = versionParts(current);
    const available = versionParts(latest);
    if (!installed || !available) {
        return false;
    }
    const difference = available.map((part, index) => part - installed[index]).find(part => part !== 0);
    return difference !== undefined && difference > 0;
}

export function parseDirectReleases(html: string): TaskerAppRelease {
    let latest: TaskerAppRelease | undefined;
    for (const match of html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
        const path =
            /^(?:https:\/\/tasker\.joaoapps\.com\/releases\/direct\/|\/releases\/direct\/|\.\/)?Tasker\.(\d+\.\d+(?:\.\d+)?)\.apk$/i.exec(
                match[1],
            );
        if (path && (!latest || hasNewerTaskerApp(latest.version, path[1]))) {
            latest = { version: path[1], url: new URL(match[1], directReleaseIndex).href };
        }
    }
    if (!latest) {
        throw new Error('No stable Tasker APK was found in the direct-download archive.');
    }
    return latest;
}

export async function fetchDirectRelease(signal: AbortSignal): Promise<TaskerAppRelease> {
    const response = await fetch(directReleaseIndex, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        redirect: 'error',
    });
    if (!response.ok) {
        throw new Error(`Tasker release archive returned HTTP ${response.status}.`);
    }
    return parseDirectReleases(await response.text());
}
