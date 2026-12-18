import type { SecurityHeaderOptions } from '@app/storefront-foundation/bff';
import { answer, answerBody } from '@app/storefront-foundation/bff';
import { Option } from 'effect';

/** What the framework's Node adapter has of a request before it makes a web request of it. */
export interface RawRequest {
  /** The `Host` header (or HTTP/2 `:authority`), exactly as sent. */
  readonly authority?: string | undefined;
  readonly method: string;
  readonly protocol: 'http' | 'https';
  /** The request target: path and query, exactly as sent. */
  readonly target: string;
}

/** A refusal the guard answers itself: the status, the safe headers and the one fixed body of that status. */
export interface EarlyRefusal {
  readonly body: string;
  readonly headers: Headers;
  readonly status: number;
}

/** The methods the framework's own web request refuses to be made with. */
const UNSUPPORTED_METHODS: ReadonlySet<string> = new Set(['CONNECT', 'TRACE', 'TRACK']);

const refusal = (response: Response, method: string): EarlyRefusal => ({
  body: method === 'HEAD' ? '' : answerBody(response.status),
  headers: response.headers,
  status: response.status,
});

/** Whether the framework's Node adapter can make a web request of it, as it does: from the protocol, host and target. */
const canBeRead = Option.liftThrowable(
  ({ authority, method, protocol, target }: RawRequest) =>
    new Request(`${protocol}://${authority}${target}`, { method }),
);

/**
 * The refusal of a request the framework's Node adapter would fail on, before it reads anything of it. That adapter
 * makes a web request of every request it gets and, when that throws, writes a bare 500 with the error text, which names
 * what was sent, and none of the guard's headers; it does so before any middleware runs, so the guard cannot answer it
 * as a middleware. This is the answer instead: a method the web request refuses is not allowed, and an address that
 * cannot be read (credentials in the host, a list of hosts, a character a host cannot hold) is an absent one. Nothing of
 * the request is in the answer. A request that can be read is none: the guard in the framework answers it.
 */
export const refusalBeforeFramework = (
  request: RawRequest,
  security: SecurityHeaderOptions,
): Option.Option<EarlyRefusal> => {
  const method = request.method.toUpperCase();
  if (UNSUPPORTED_METHODS.has(method)) {
    return Option.some(refusal(answer(method, 405, { allow: 'GET, HEAD' }, security), method));
  }
  return Option.isSome(canBeRead({ ...request, method }))
    ? Option.none()
    : Option.some(refusal(answer(method, 404, {}, security), method));
};
