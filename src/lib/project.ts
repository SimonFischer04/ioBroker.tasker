import project from '../../tasker/project.json';
import { protocolVersion, type Hello, type Release } from './protocol';

export const taskerProjectVersion = project.version;
export const minProjectVersionForTasks = project.minProjectVersionForTasks;
export const taskerProjectDownloadUrl = '/adapter/tasker/Tasker.prj.xml';
export type ProjectNotice = '' | 'update' | 'appUpdates' | 'handler' | 'protocol' | 'adapter';

export class TaskerProjectImportRequiredError extends Error {
    constructor(
        public readonly deviceId: string,
        public readonly installedVersion: number,
        requiredVersion: number,
    ) {
        super(`Import Tasker project v${requiredVersion} to use the adapter's task controls.`);
    }
}

export function projectNotice(hello: Hello, release?: Release): ProjectNotice {
    if (hello.protocolVersion > protocolVersion) {
        return 'adapter';
    }
    if (hello.protocolVersion < protocolVersion) {
        return 'protocol';
    }
    if (
        hello.projectVersion < minProjectVersionForTasks ||
        (release && hello.highestHandlerVersion < release.version && hello.projectVersion < release.minProjectVersion)
    ) {
        return 'handler';
    }
    if (hello.projectVersion < project.appUpdatesSince) {
        return 'appUpdates';
    }
    return hello.projectVersion < taskerProjectVersion ? 'update' : '';
}

export function needsProjectReimport(notice: ProjectNotice): boolean {
    return notice === 'appUpdates' || notice === 'handler' || notice === 'protocol';
}
