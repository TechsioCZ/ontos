import { Effect, Option } from 'effect';
import { HttpServerRequest } from 'effect/http';
import type { Headers } from 'effect/http';

/**
 * The headers that say from where and with what browser a request was made, as Core's audit evidence reads them.
 * They only describe the client: none may decide access or enter a cache or deduplication key.
 */
const CLIENT_HEADERS = [
  'x-real-ip',
  'x-forwarded-for',
  'user-agent',
  'accept-language',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-model',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
  'referer',
] as const;
/** The device cookie's pair in a `cookie` header. */
const DEVICE_COOKIE = /(?:^|;)\s*(?<pair>ontos-device=[^;]*)/u;

/** The client-description headers of one request, unchanged; an absent header stays absent. No cookie is among them. */
export const clientHeadersOf = (headers: Headers.Headers): Readonly<Record<string, string>> =>
  Object.fromEntries(
    CLIENT_HEADERS.flatMap((name) => {
      const value = headers[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
  );

/** The device cookie's own `name=value` pair of a `cookie` header, never another cookie beside it. */
export const deviceCookieOf = (cookieHeader = ''): string | undefined =>
  DEVICE_COOKIE.exec(cookieHeader)?.groups?.['pair']?.trimEnd();

/**
 * What a module call made while serving a request passes on about the person's client: the description headers and the
 * device cookie. It reads the request the fiber serves, so forked children keep it and concurrent requests cannot
 * mix; work that serves no request describes nobody.
 */
export const servedClientDescription = Effect.serviceOption(HttpServerRequest.HttpServerRequest).pipe(
  Effect.map(
    Option.match({
      onNone: (): Readonly<Record<string, string>> => ({}),
      onSome: ({ headers }) => {
        const cookie = deviceCookieOf(headers['cookie']);
        return cookie === undefined ? clientHeadersOf(headers) : { ...clientHeadersOf(headers), cookie };
      },
    }),
  ),
);
