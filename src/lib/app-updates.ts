export const directReleaseIndex = 'https://tasker.joaoapps.com/releases/direct/';

export const playStoreUrl = 'https://play.google.com/store/apps/details?id=net.dinglisch.android.taskerm';
const archives = { direct: directReleaseIndex, play: 'https://tasker.joaoapps.com/releases/playstore/' };
export type Edition = keyof typeof archives;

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

export function parseReleases(html: string, edition: Edition): TaskerAppRelease {
    const archive = archives[edition];
    let latest: TaskerAppRelease | undefined;
    for (const match of html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
        const prefix = [archive, new URL(archive).pathname].find(value => match[1].startsWith(value));
        const filename = match[1].slice(prefix?.length ?? 0);
        const path = /^(?:\.\/)?Tasker\.(\d+\.\d+(?:\.\d+)?)\.apk$/i.exec(filename);
        if (path && (!latest || hasNewerTaskerApp(latest.version, path[1]))) {
            latest = { version: path[1], url: edition === 'play' ? playStoreUrl : new URL(filename, archive).href };
        }
    }
    if (!latest) {
        throw new Error('No stable Tasker APK was found in the release archive.');
    }
    return latest;
}

export async function fetchRelease(edition: Edition, signal: AbortSignal): Promise<TaskerAppRelease> {
    const response = await fetch(archives[edition], {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        redirect: 'error',
    });
    if (!response.ok) {
        throw new Error(`Tasker release archive returned HTTP ${response.status}.`);
    }
    return parseReleases(await response.text(), edition);
}
