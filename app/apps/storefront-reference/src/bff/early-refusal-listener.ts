import type { SecurityHeaderOptions } from '@app/storefront-foundation/bff';
import { EventEmitter } from 'node:events';

import { Option, Schema } from 'effect';

import { refusalBeforeFramework } from './early-refusal.ts';
import type { EarlyRefusal, RawRequest } from './early-refusal.ts';

/** What the guard reads of a request of a Node HTTP or HTTP/2 (compatibility API) server. */
interface NodeRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly method?: string | undefined;
  readonly socket: object;
  readonly url?: string | undefined;
}

/** What the guard writes to a response of a Node HTTP or HTTP/2 (compatibility API) server. */
interface NodeResponse {
  readonly end: (body: string) => void;
  readonly writeHead: (status: number, headers: Record<string, string>) => void;
}

/** The Node server of the framework's server context (an HTTP or HTTP/2 server is an event emitter), which a runtime without one does not have. */
export const NodeServerSchema = Schema.instanceOf(EventEmitter);

const headerText = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value.join(', ') : value;

/** A request as the framework's Node adapter builds its address from it: the protocol, the `Host` or `:authority`, the target. */
export const rawRequestOf = (request: NodeRequest): RawRequest => ({
  authority: headerText(request.headers[':authority'] ?? request.headers['host']),
  method: request.method ?? 'GET',
  protocol: 'encrypted' in request.socket && request.socket.encrypted === true ? 'https' : 'http',
  target: request.url ?? '/',
});

const writeRefusal = (response: NodeResponse, { body, headers, status }: EarlyRefusal): void => {
  response.writeHead(status, Object.fromEntries(headers));
  response.end(body);
};

/**
 * Puts the guard in front of the framework's own request listener, on the Node server itself. The framework's adapter
 * makes a web request of every request before any of its middleware runs, and a method it refuses (TRACE) or a host it
 * cannot read (credentials in it, a comma list) throws there: the visitor gets a bare 500 that echoes the error, with none
 * of the guard's headers, and no middleware can change that. Such a request is answered here, with the safe headers; every
 * other one reaches the framework's listener as before.
 */
export const refuseBeforeFramework = (server: EventEmitter, security: SecurityHeaderOptions): void => {
  const frameworkListeners = server.rawListeners('request');
  server.removeAllListeners('request');
  server.on('request', (request: NodeRequest, response: NodeResponse) => {
    const refusal = refusalBeforeFramework(rawRequestOf(request), security);
    if (Option.isSome(refusal)) {
      writeRefusal(response, refusal.value);
      return;
    }
    for (const listener of frameworkListeners) {
      listener.call(server, request, response);
    }
  });
};
