import project from '../../tasker/project.json';
import { protocolVersion, type Hello, type Release } from './protocol';

export const taskerProjectVersion = project.version;
export const taskerProjectDownloadUrl = '/adapter/tasker/Tasker.prj.xml';
export type ProjectNotice = '' | 'update' | 'appUpdates' | 'handler' | 'protocol' | 'adapter';

export class TaskerProjectImportRequiredError extends Error {
    constructor(
        public readonly installedVersion: number,
        requiredVersion: number,
    ) {
        super(`Import Tasker project v${requiredVersion} before updating its handler.`);
    }
}

export function projectNotice(hello: Hello, release?: Release): ProjectNotice {
    if (hello.protocolVersion > protocolVersion) {
        return 'adapter';
    }
    if (hello.protocolVersion < protocolVersion) {
        return 'protocol';
    }
    if (release && hello.highestHandlerVersion < release.version && hello.projectVersion < release.minProjectVersion) {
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
