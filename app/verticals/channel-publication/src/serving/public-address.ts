import type { PublicDocumentKey } from '@app/channel-publication-contracts/public-document';
import { Config, Context, Duration, Effect, Layer, Option, Schema, Stream } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';

import { PublicDocumentNotFoundProblemSchema } from '../../shared/public-documents-api.ts';
import { statedConfig } from '../refresh/stated-config.ts';
import { ORIGIN_MARK_HEADER } from './origin-mark.ts';

/*
 * Asking a public address from outside, as a channel would (#1737). The public key is in the address, so a request for it
 * is neither traced nor logged with its address.
 */

/**
 * The API base of this unit as channels reach it, for example `https://host/channel-publication-api`. Without it no
 * public address of this deployment can be asked.
 */
export const PUBLIC_BASE_URL_VARIABLE = 'ONTOS_CHANNEL_PUBLICATION_PUBLIC_BASE_URL';

/** Plain HTTP only reaches this machine; every other address is HTTPS. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

const baseOf = (value: string): Option.Option<string> => {
  const url = URL.parse(value);
  const usable =
    url !== null &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) &&
    url.username === '' &&
    url.password === '' &&
    !/[?#]/u.test(value);
  return usable ? Option.some(url.href.replace(/(?<!\/)\/+$/u, '')) : Option.none();
};

export const publicBaseUrlConfig = statedConfig(PUBLIC_BASE_URL_VARIABLE).pipe(Config.map(Option.flatMap(baseOf)));

export const publicDocumentUrl = (base: string, key: PublicDocumentKey): string =>
  `${base}/channel-publication/public/${key}`;

/** How long an observation waits for an address: it is asked while a withdrawal is being confirmed. */
export const OBSERVATION_TIMEOUT = Duration.seconds(5);

/** The text of a small answer; one longer than the bound is cut off and so never decodes. */
export const boundedText = (response: HttpClientResponse.HttpClientResponse, maximumBytes = 4096) => {
  let received = 0;
  return response.stream.pipe(
    Stream.takeWhile((chunk) => {
      received += chunk.byteLength;
      return received <= maximumBytes;
    }),
    Stream.decodeText,
    Stream.mkString,
  );
};

/** The same fetch, which takes nothing from a cache and follows no redirect. */
const strictly =
  <Answer>(send: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => Answer) =>
  (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Answer =>
    send(input, { ...init, cache: 'no-store', redirect: 'manual' });

/**
 * The client the public addresses are observed with. It needs nothing of the composition it is built in, so no other
 * client's settings reach it.
 */
export const observationClient = Layer.build(FetchHttpClient.layer).pipe(
  Effect.map((context) =>
    Context.get(context, HttpClient.HttpClient).pipe(
      HttpClient.transform((response) => Effect.updateService(response, FetchHttpClient.Fetch, strictly)),
    ),
  ),
);

const decodeNotFound = Schema.decodeEffect(Schema.fromJsonString(PublicDocumentNotFoundProblemSchema));

/**
 * Whether the address answers a revalidation of any stored copy as the publication's own not found, which no cache may
 * store. `*` matches every entity tag, so a document that would still be served is answered without its bytes. With an
 * `originMark`, only the not found of the database that gives this mark counts: another deployment's says nothing.
 */
export const answersNotFound = (client: HttpClient.HttpClient, address: string, originMark?: string) =>
  client.get(address, { headers: { 'if-none-match': '*' } }).pipe(
    Effect.flatMap((response) =>
      response.status === 404 &&
      response.headers['cache-control'] === 'no-store' &&
      (originMark === undefined || response.headers[ORIGIN_MARK_HEADER] === originMark)
        ? boundedText(response).pipe(Effect.flatMap(decodeNotFound), Effect.as(true))
        : Effect.succeed(false),
    ),
    Effect.timeout(OBSERVATION_TIMEOUT),
    Effect.updateService(HttpClient.TracerDisabledWhen, () => () => true),
    Effect.orElseSucceed(() => false),
  );
