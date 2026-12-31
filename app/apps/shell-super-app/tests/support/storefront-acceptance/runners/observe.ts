import { relayedContentIds } from './page-answer.ts';
import { Effect } from 'effect';

import type { StartedDeployment } from '../deployments.ts';
import type { RelayedCall } from '../owner-relay.ts';
import { headerValue, headerValues } from '../raw-http.ts';
import type { RawRequest, RawResponse } from '../raw-http.ts';
import type { ExchangeMeta } from '../recorder.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { RunContext } from './context.ts';
import { exchange } from './e1-deployment.ts';

/* The observations several rows make, in one place so every row means the same by them. */

export const show = (values: readonly string[]): string =>
  values.length === 0 ? 'none' : [...new Set(values)].join(', ');

export const statusIs = (label: string, expected: number, { status }: RawResponse): Check =>
  check(`${label} answers ${expected}`, status === expected, String(expected), String(status));

export const locationIs = (label: string, expected: string, response: RawResponse): Check => {
  const location = headerValue(response, 'location') ?? 'none';
  return check(`${label} leads to ${expected}`, location === expected, expected, location);
};

/** A derived page is never stored and states no validator a later request could be answered 304 by. */
export const neverStored = (label: string, response: RawResponse): Check => {
  const validators = [...headerValues(response, 'etag'), ...headerValues(response, 'last-modified')];
  const caching = headerValue(response, 'cache-control') ?? 'no cache-control';
  return check(
    `${label} is never stored and states no validator`,
    caching.includes('no-store') && validators.length === 0,
    'no-store, no validator',
    `${caching}, ${validators.length} validators`,
  );
};

/** The opening tags the framework writes the nonce of a response on. */
const NONCED_TAG = /<(?:script|style|link)\s[^<>]*>/giu;

/**
 * The body without the nonce its own policy states, and only where the framework writes it: as an attribute of a script,
 * style or link tag. It is random, so any three letters may turn up in it, also those of a currency.
 */
const withoutOwnNonce = (response: Pick<RawResponse, 'body' | 'headers'>): string => {
  const policy = headerValue(response, 'content-security-policy') ?? '';
  const nonce = /'nonce-(?<value>[^']+)'/u.exec(policy)?.groups?.['value'];
  return nonce === undefined
    ? response.body
    : response.body.replaceAll(NONCED_TAG, (tag) => tag.replace(` nonce="${nonce}"`, ''));
};

/** Whether none of the words a page must not show is in it. */
export const holdsNone = (
  label: string,
  response: Pick<RawResponse, 'body' | 'headers'>,
  words: readonly string[],
): Check => {
  const stated = withoutOwnNonce(response);
  const found = words.filter((word) => stated.includes(word));
  return check(`${label} holds nothing it must not`, found.length === 0, 'none', show(found));
};

/** Asks a deployment for a path of one of its hosts, as a first Guest. */
export const ask = (
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  host: string,
  request: Pick<RawRequest, 'headers' | 'method' | 'path' | 'timeoutMillis'>,
  note: string,
  asked: Partial<Pick<ExchangeMeta, 'caller'>> & Pick<ExchangeMeta, 'injection' | 'language' | 'statedToCaller'> = {},
) => exchange(context, row, deployment, { ...request, host: deployment.hostHeader(host) }, note, asked);

/** A request a server that compared validators would answer 304: any entity tag, and a date ahead. */
export const CONDITIONAL = {
  'if-modified-since': 'Fri, 01 Jan 2100 00:00:00 GMT',
  'if-none-match': '*',
} as const;

/** GET, HEAD and a conditional GET of one address. */
export const threeWays = Effect.fn('Acceptance.threeWays')(function* threeWays(
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  { host, path }: { readonly host: string; readonly path: string },
  label: string,
  asked: Pick<ExchangeMeta, 'injection' | 'language'>,
  /** A 200 page is attributed to the one owner call of its render; non-200 answers may overlap. */
  parallel: boolean,
) {
  const requests = [
    { note: `GET: ${label}`, request: { path } },
    { note: `HEAD: ${label}`, request: { method: 'HEAD', path } },
    { note: `conditional GET: ${label}`, request: { headers: CONDITIONAL, path } },
  ] as const;
  const [got, head, conditional] = yield* Effect.forEach(
    requests,
    ({ note, request }) => ask(context, row, deployment, host, request, note, asked),
    { concurrency: parallel ? 'unbounded' : 1, discard: false },
  );
  if (got === undefined || head === undefined || conditional === undefined) {
    return yield* Effect.die('threeWays returned no answer');
  }
  const artifacts: readonly Artifact[] = [got.artifact, head.artifact, conditional.artifact];
  return {
    all: [got, head, conditional] as const,
    artifacts,
    conditional: conditional.response,
    get: got.response,
    head: head.response,
  };
});

/** Records a call a deployment made of the Storefront API as the owner side of a row. */
export const recordOwnerCall = (context: RunContext, row: string, call: RelayedCall, note: string) =>
  context.recorder.recordRaw(row, call.request, call.response, {
    caller: 'a storefront deployment, server to server',
    declaredBodyIds: relayedContentIds(context, call),
    note,
  });
