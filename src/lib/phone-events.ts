import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { deviceIdPattern, tokenPattern } from './protocol';

const maxBodyBytes = 8192;
const eventNamePattern = /^[a-z][a-z0-9_-]{0,62}$/;
const eventTypes = ['number', 'boolean', 'string'] as const;

export interface EventDefinition {
    id: string;
    type: (typeof eventTypes)[number];
}

export function parseEventDefinitions(text: string): EventDefinition[] {
    const definitions = new Map<string, EventDefinition>();
    for (const line of text
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)) {
        const [id, type, extra] = line.split(':').map(part => part.trim());
        const valueType = eventTypes.find(value => value === type);
        if (extra !== undefined || !eventNamePattern.test(id) || !valueType || definitions.has(id)) {
            throw new Error(
                'Use one unique event per line in the form name:type. Types are number, boolean and string.',
            );
        }
        definitions.set(id, { id, type: valueType });
        if (definitions.size > 32) {
            throw new Error('Configure up to 32 events per device.');
        }
    }
    return [...definitions.values()];
}

export function formatEventDefinitions(definitions: EventDefinition[]): string {
    return definitions.map(({ id, type }) => `${id}:${type}`).join('\n');
}

export function matchesPhoneToken(expected: string, provided: string): boolean {
    return tokenPattern.test(provided) && timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

export interface PhoneRequest {
    deviceId: string;
    token: string;
    action: 'events' | 'check-in';
    remoteAddress?: string;
    body: unknown;
    signal: AbortSignal;
}

function reply(response: ServerResponse, status: number): void {
    response.writeHead(status, { Connection: 'close' }).end();
}

async function receive(
    request: IncomingMessage,
    response: ServerResponse,
    publish: (message: PhoneRequest) => Promise<number>,
): Promise<void> {
    const match = /^\/iobroker\/([^/]+)\/(events|check-in)$/.exec(request.url ?? '');
    if (!match || !deviceIdPattern.test(match[1])) {
        reply(response, 404);
        return;
    }
    if (request.method !== 'POST') {
        reply(response, 405);
        return;
    }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) {
        reply(response, 401);
        return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) {
            reply(response, 413);
            return;
        }
        chunks.push(chunk);
    }
    let body: unknown;
    try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        reply(response, 400);
        return;
    }
    if (response.destroyed) {
        return;
    }
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    const status = await publish({
        deviceId: match[1],
        token,
        action: match[2] === 'check-in' ? 'check-in' : 'events',
        remoteAddress: request.socket.remoteAddress,
        body,
        signal: abort.signal,
    });
    if (!response.destroyed) {
        reply(response, status);
    }
}

export function createPhoneReceiver(publish: (message: PhoneRequest) => Promise<number>): Server {
    const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, (request, response) => {
        void receive(request, response, publish).catch(() => {
            if (!response.destroyed && !response.headersSent) {
                reply(response, 500);
            }
        });
    });
    server.maxConnections = 32;
    server.setTimeout(10_000, socket => socket.destroy());
    return server;
}
