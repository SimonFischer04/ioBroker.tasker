import { createHash, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';

export const protocolVersion = 1;
export const deviceIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const tokenPattern = /^[a-f0-9]{64}$/;

export interface Endpoint {
    host: string;
    port: number;
    token: string;
}

export interface TaskParameters {
    par1?: string;
    par2?: string;
}

export interface TaskRunOptions extends TaskParameters {
    returnValue?: boolean;
}

export const maxTaskParameterLength = 4096;

export function isTaskParameter(value: unknown): value is string | undefined {
    return value === undefined || (typeof value === 'string' && value.length <= maxTaskParameterLength);
}

export interface TaskerApp {
    version: string;
    edition: 'direct' | 'play' | 'unknown';
}

export interface Hello {
    deviceId: string;
    protocolVersion: number;
    projectVersion: number;
    handlerVersion: number;
    /** Highest installed revision, including a revision that has since been rolled back. */
    highestHandlerVersion: number;
    taskerApp?: TaskerApp;
}

export interface Release {
    manifest: string;
    signature: string;
    script: string;
    version: number;
    minProjectVersion: number;
}

export type ReleaseVariant = 'current' | 'legacy';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVersion(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
}

export function taskId(task: string): string {
    return createHash('sha256').update(task).digest('hex').slice(0, 24);
}

export function isTaskName(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function deviceUrl(host: string, port: number): string {
    const address = host.trim();
    const ip = isIP(address);
    if (!ip && !/^(?=.{1,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/i.test(address)) {
        throw new Error('Enter a hostname or IP address without a scheme or path.');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Enter a port between 1 and 65535.');
    }
    return `http://${ip === 6 ? `[${address}]` : address}:${port}/iobroker`;
}

export function loadRelease(directory: string, variant: ReleaseVariant = 'current'): Release {
    const bundle: unknown = JSON.parse(readFileSync(join(directory, 'handler-release.json'), 'utf8'));
    const data = variant === 'legacy' && isRecord(bundle) ? bundle.legacy : bundle;
    if (
        !isRecord(data) ||
        typeof data.manifest !== 'string' ||
        typeof data.signature !== 'string' ||
        typeof data.script !== 'string'
    ) {
        throw new Error('Invalid Tasker handler package.');
    }
    const source = Buffer.from(data.script, 'base64');
    const manifest: unknown = JSON.parse(data.manifest);
    if (
        !isRecord(manifest) ||
        manifest.protocolVersion !== protocolVersion ||
        !isVersion(manifest.version) ||
        manifest.version < 1 ||
        !isVersion(manifest.minProjectVersion) ||
        manifest.minProjectVersion < 1 ||
        source.length < 1 ||
        source.length > 65_536 ||
        manifest.size !== source.length ||
        manifest.sha256 !== createHash('sha256').update(source).digest('hex') ||
        !verify(
            'sha256',
            Buffer.from(data.manifest),
            readFileSync(join(directory, 'release-public.pem')),
            Buffer.from(data.signature, 'base64'),
        )
    ) {
        throw new Error('Invalid Tasker handler signature or manifest.');
    }
    return {
        manifest: data.manifest,
        signature: data.signature,
        script: data.script,
        version: manifest.version,
        minProjectVersion: manifest.minProjectVersion,
    };
}

export class TaskerConnectionError extends Error {}

function transportDetails(error: unknown, body: string, startedAt: number, responseStatus: number | undefined): string {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = isRecord(cause) ? cause.code : undefined;
    const transportCode =
        typeof code === 'string' && /^(?:UND_ERR_[A-Z_]{1,32}|E[A-Z0-9]{2,20})$/.test(code) ? `${code}, ` : '';
    const stage =
        responseStatus === undefined ? 'before HTTP response headers' : `reading HTTP ${responseStatus} response`;
    return ` [${transportCode}${stage}, ${Buffer.byteLength(body)}-byte request, ${Math.round(performance.now() - startedAt)} ms]`;
}

export class TaskerClient {
    private readonly url: string;

    constructor(
        private readonly endpoint: Endpoint,
        private readonly signal?: AbortSignal,
    ) {
        this.url = deviceUrl(endpoint.host, endpoint.port);
        if (!tokenPattern.test(endpoint.token)) {
            throw new Error('Enter the 64-character token from Tasker.');
        }
    }

    private async request(
        op: string,
        input: Record<string, unknown> = {},
        timeout = 6000,
    ): Promise<Record<string, unknown>> {
        const deadline = AbortSignal.timeout(timeout);
        const body = JSON.stringify({ ...input, op });
        const startedAt = performance.now();
        let response: Response;
        let responseStatus: number | undefined;
        let result: unknown;
        try {
            response = await fetch(this.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.endpoint.token}` },
                body,
                signal: this.signal ? AbortSignal.any([this.signal, deadline]) : deadline,
                redirect: 'error',
            });
            responseStatus = response.status;
            if (response.status === 401) {
                await response.body?.cancel();
                throw new Error('Tasker rejected the device token.');
            }
            result = await response.json();
        } catch (error) {
            const details =
                op === 'update' || op === 'listTasks' ? transportDetails(error, body, startedAt, responseStatus) : '';
            if (deadline.aborted) {
                throw new TaskerConnectionError(`Tasker ${op} timed out.${details}`, { cause: error });
            }
            if (error instanceof TypeError) {
                throw new TaskerConnectionError(`Could not connect to the Tasker HTTP profile (${op}).${details}`, {
                    cause: error,
                });
            }
            if (error instanceof SyntaxError) {
                throw new Error(`Tasker ${op} returned an invalid response.`);
            }
            throw error;
        }
        if (!response.ok || !isRecord(result) || result.ok !== true) {
            const detail = isRecord(result) && typeof result.error === 'string' ? result.error.slice(0, 160) : '';
            const safeDetail = detail.replaceAll(this.endpoint.token, '[redacted]');
            throw new Error(`Tasker ${op} (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : ''}`);
        }
        return result;
    }

    async hello(): Promise<Hello> {
        const {
            deviceId,
            protocolVersion: protocol,
            projectVersion,
            handlerVersion,
            highestHandlerVersion = handlerVersion,
            taskerApp,
        } = await this.request('hello');
        if (
            typeof deviceId !== 'string' ||
            !deviceIdPattern.test(deviceId) ||
            !isVersion(protocol) ||
            !isVersion(projectVersion) ||
            !isVersion(handlerVersion) ||
            !isVersion(highestHandlerVersion) ||
            highestHandlerVersion < handlerVersion
        ) {
            throw new Error('The endpoint did not return a valid Tasker device identity.');
        }
        const edition = isRecord(taskerApp) ? taskerApp.edition : undefined;
        const app: TaskerApp | undefined =
            isRecord(taskerApp) &&
            typeof taskerApp.version === 'string' &&
            /^[a-z0-9.+_-]{1,48}$/i.test(taskerApp.version)
                ? {
                      version: taskerApp.version,
                      edition: edition === 'direct' || edition === 'play' ? edition : ('unknown' as const),
                  }
                : undefined;
        return {
            deviceId,
            protocolVersion: protocol,
            projectVersion,
            handlerVersion,
            highestHandlerVersion,
            taskerApp: app,
        };
    }

    async install({ manifest, signature, script }: Release): Promise<void> {
        await this.request('update', { manifest, signature, script }, 25_000);
    }

    async listTasks(): Promise<string[]> {
        const { tasks } = await this.request('listTasks');
        if (!Array.isArray(tasks) || !tasks.every(isTaskName)) {
            throw new Error('Tasker returned an invalid task list.');
        }
        return Array.from(new Set<string>(tasks)).sort((a, b) => a.localeCompare(b));
    }

    async saveProject(): Promise<string> {
        // Allow time for Tasker to dispatch the request and reply after the file operation.
        const { projectPath } = await this.request('status', { saveProject: true }, 15_000);
        if (
            typeof projectPath !== 'string' ||
            !/^Download\/(?:Tasker(?: \([1-9]\d*\))?|ioBroker Tasker-[a-zA-Z0-9]{12}\/Tasker)\.prj\.xml$/i.test(
                projectPath,
            )
        ) {
            throw new Error('Tasker did not confirm where it saved the project.');
        }
        return projectPath;
    }

    async run(task: string, { par1, par2, returnValue }: TaskRunOptions = {}): Promise<string | undefined> {
        const { value } = await this.request(
            'run',
            { task, par1: par1 || undefined, par2: par2 || undefined, returnValue: returnValue || undefined },
            35_000,
        );
        if (returnValue && value !== undefined) {
            if (typeof value !== 'string' || value.length > 4096) {
                throw new Error('Tasker returned an invalid task return value.');
            }
            return value;
        }
        return undefined;
    }
}
