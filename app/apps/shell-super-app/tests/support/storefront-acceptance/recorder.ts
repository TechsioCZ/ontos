import { Clock, Effect, FileSystem, Path, Schema } from 'effect';

import { madeBy } from './callers.ts';
import { sha256Hex, sha256OfBytes } from './digest.ts';
import { ExchangeSchema, excerptOf, redactText } from './exchange.ts';
import type { Exchange, OwnerCall } from './exchange.ts';
import type { RelayedCall } from './owner-relay.ts';
import type { Injection, RawRequest, RawResponse, RecordedRequest } from './raw-http.ts';
import { recordRaw } from './raw-http.ts';
import type { Artifact, ExchangeOrigin } from './scenario.ts';

/*
 * Where the evidence of one run goes. Every exchange a scenario observes is written, sanitized, as its own file below
 * the run directory, and its digest becomes the artifact the report cites. The raw, unsanitized texts stay in memory for
 * the leak scan of the run and are never written.
 */

/** One text a browser or a log could show: scanned for secrets, never persisted. */
export interface Surface {
  readonly name: string;
  /** Ids this text states to its authenticated caller by contract: finding them in it is not a leak. */
  readonly statedToCaller?: readonly string[] | undefined;
  readonly text: string;
}

/** What an exchange is in its scenario: who asked and why it was made. Which side answered follows from where it went. */
export interface ExchangeMeta {
  /** The deployment fixture and Tenant that asked, as the report names them. */
  readonly caller: string;
  readonly declaredBodyIds?: readonly string[] | undefined;
  readonly injection?: Injection | undefined;
  /** The language of the public page asked, when the request is for one. */
  readonly language?: string | undefined;
  readonly note: string;
  /**
   * The ids the contract states to and takes from this caller, an authenticated address consumer: its own Tenant and
   * application. A call that names them carries its credential on purpose, as a call to the Storefront API edge does.
   */
  readonly statedToCaller?: readonly string[] | undefined;
}

/** An answer of the world's own `send`, with the time it took the caller to get it. */
export interface Answer {
  readonly elapsedMillis: number;
  readonly headers: Headers;
  readonly status: number;
  readonly text: string;
}

/** Runs an effect that yields an answer and measures how long it took: the answer carries its own timing into the record. */
export const timed = Effect.fn('StorefrontAcceptance.timed')(function* timed<Failure, Requirements>(
  call: Effect.Effect<
    { readonly headers: Headers; readonly status: number; readonly text: string },
    Failure,
    Requirements
  >,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const answer = yield* call;
  const finishedAt = yield* Clock.currentTimeMillis;
  return {
    elapsedMillis: finishedAt - startedAt,
    headers: answer.headers,
    status: answer.status,
    text: answer.text,
  } satisfies Answer;
});

export interface Recorder {
  /** Adds a value no recorded file or scanned surface may hold from now on (an access token obtained during the run). */
  readonly addSecret: (value: string) => void;
  /** Adds a text a browser or a log could show, to be scanned and never persisted: a deployment's log, for one. */
  readonly addSurface: (name: string, text: string) => void;
  readonly directory: string;
  /** Records an answer of the Shell or the Storefront API edge, with the timing the caller measured. */
  readonly recordAnswer: (
    scenarioId: string,
    input: RecordedRequest,
    answer: Answer,
    meta: ExchangeMeta,
  ) => Effect.Effect<Artifact>;
  readonly recordRaw: (
    scenarioId: string,
    input: RawRequest,
    response: RawResponse,
    meta: ExchangeMeta,
  ) => Effect.Effect<Artifact>;
  /** Secrets of the run that no written file may contain. */
  readonly secrets: readonly string[];
  /** Every raw text recorded in this run. */
  readonly surfaces: () => readonly Surface[];
}

/** How much of an owner's answer an exchange keeps: enough to read what the page was made from. */
const OWNER_EXCERPT_LIMIT = 2048;

/** The calls that arrived while the request of an answer was open, both ends included. */
const calledWhile = Effect.fn('StorefrontAcceptance.ownerCallsOfAnswer')(function* calledWhile(
  calls: readonly RelayedCall[],
  { endAtMs, sentAtMs }: { readonly endAtMs: number; readonly sentAtMs: number },
  secrets: readonly string[],
) {
  return yield* Effect.forEach(
    calls.filter(({ at }) => at >= sentAtMs && at <= sentAtMs + endAtMs),
    Effect.fn(function* ownerCall({ at, request, response }) {
      return {
        afterMs: at - sentAtMs,
        bodyExcerpt: excerptOf(response.body, secrets, OWNER_EXCERPT_LIMIT),
        bodySha256: yield* sha256OfBytes(response.bytes),
        correlation: request.headers?.['x-correlation-id'],
        method: request.method ?? 'GET',
        path: redactText(request.path, secrets),
        status: response.status,
      } satisfies OwnerCall;
    }),
  );
});

/**
 * One surface per header: scanned together, a header that names only a scheme (`www-authenticate: Bearer`) would run
 * into the next header's name and read as a credential.
 */
const headerSurfaces = (name: string, headers: readonly (readonly [string, string])[]): readonly Surface[] =>
  headers.map(([header, value]) => ({ name: `${name} ${header}`, text: `${header}: ${value}` }));

export const openRecorder = Effect.fn('StorefrontAcceptance.openRecorder')(function* openRecorder(
  directory: string,
  /** The secrets of the run; the recorder adds to this very list, so whoever holds it sees what is learned later. */
  secrets: string[],
  /** The client Principal of each deployment, by the port it serves on: an owner call is of the page only when made by it. */
  deploymentClients: ReadonlyMap<number, string>,
  /** Every call the deployments have made of the Storefront API so far, as the pass-through recorded them. */
  ownerCalls: () => readonly RelayedCall[] = () => [],
) {
  const originOf = (port: number): ExchangeOrigin => (deploymentClients.has(port) ? 'DEPLOYMENT' : 'EDGE');
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(directory, 'exchanges'), { recursive: true }).pipe(Effect.orDie);
  const surfaces: Surface[] = [];
  const counters = new Map<string, number>();
  const encode = Schema.encodeEffect(Schema.fromJsonString(ExchangeSchema));

  const write = Effect.fn('StorefrontAcceptance.writeExchange')(function* write(
    scenarioId: string,
    exchange: Exchange,
  ) {
    const next = (counters.get(scenarioId) ?? 0) + 1;
    counters.set(scenarioId, next);
    const file = `exchanges/${scenarioId}-${String(next).padStart(3, '0')}.json`;
    const text = yield* encode(exchange).pipe(Effect.orDie);
    // A recorded file must never hold a secret of the run: a leak here would defeat the scan that follows it.
    for (const secret of secrets) {
      if (secret.length >= 6 && text.includes(secret)) {
        return yield* Effect.die(`The sanitized exchange ${file} still holds a secret of the run`);
      }
    }
    yield* fileSystem.writeFileString(path.join(directory, file), `${text}\n`).pipe(Effect.orDie);
    return { file, kind: 'HTTP_EXCHANGE', sha256: yield* sha256Hex(`${text}\n`) } satisfies Artifact;
  });

  const keep = (
    scenarioId: string,
    input: RecordedRequest,
    response: RawResponse,
    origin: ExchangeOrigin,
    { declaredBodyIds, statedToCaller }: ExchangeMeta,
  ) => {
    // The request line is what a URL leak would show; the request headers are scanned only where a browser sent them,
    // because a call to the Storefront API edge carries its token on purpose.
    surfaces.push(
      {
        name: `${scenarioId} ${input.method ?? 'GET'} request line`,
        statedToCaller,
        text: `${input.method ?? 'GET'} ${input.path}`,
      },
      {
        name: `${scenarioId} ${input.path} body`,
        statedToCaller: declaredBodyIds ?? statedToCaller,
        text: response.body,
      },
      ...headerSurfaces(`${scenarioId} ${input.path} response header`, response.headers),
    );
    if (origin === 'DEPLOYMENT' && statedToCaller === undefined) {
      surfaces.push(
        ...headerSurfaces(`${scenarioId} ${input.path} request header`, Object.entries(input.headers ?? {})),
      );
    }
  };

  const recorder: Recorder = {
    addSecret: (value) => {
      if (value.length >= 6 && !secrets.includes(value)) {
        secrets.push(value);
      }
    },
    addSurface: (name, text) => {
      surfaces.push({ name, text });
    },
    directory,
    recordAnswer: (scenarioId, input, answer, meta) =>
      Effect.gen(function* recordAnswer() {
        const body = Buffer.byteLength(answer.text);
        // The answer arrived whole when the caller's call returned: the record states that time, not a chunk's.
        const response: RawResponse = {
          body: answer.text,
          bytes: new TextEncoder().encode(answer.text),
          chunks: [{ atMs: answer.elapsedMillis, bytes: body }],
          endAtMs: answer.elapsedMillis,
          firstByteAtMs: answer.elapsedMillis,
          headers: [...answer.headers],
          status: answer.status,
          statusText: '',
        };
        const origin = originOf(input.port);
        keep(scenarioId, input, response, origin, meta);
        const options = { ...meta, origin, scenario: scenarioId, secrets };
        return yield* write(scenarioId, yield* recordRaw(input, response, options));
      }),
    recordRaw: (scenarioId, input, response, meta) =>
      Effect.gen(function* recordRawExchange() {
        const origin = originOf(input.port);
        keep(scenarioId, input, response, origin, meta);
        const options = { ...meta, origin, scenario: scenarioId, secrets };
        const exchange = yield* recordRaw(input, response, options);
        const { endAtMs, sentAtMs } = response;
        const principalId = deploymentClients.get(input.port);
        if (principalId === undefined || sentAtMs === undefined) {
          return yield* write(scenarioId, exchange);
        }
        const own = ownerCalls().filter((call) => madeBy(principalId, call));
        return yield* write(scenarioId, {
          ...exchange,
          ownerCalls: yield* calledWhile(own, { endAtMs, sentAtMs }, secrets),
        });
      }),
    secrets,
    surfaces: () => surfaces,
  };
  return recorder;
});
