import { Clock, Effect, Schema } from 'effect';
import { HttpEffect, HttpServerResponse } from 'effect/http';

import { startNativeHttpServer } from '../native-http-server.ts';
import type { RawRequest, RawResponse } from './raw-http.ts';

/*
 * A recording pass-through between the storefront deployments and the Storefront API edge. It changes nothing: the
 * method, path, headers and body are forwarded as they arrived, and the answer goes back with its status, headers and
 * bytes. What it adds is the owner side of a page: which D24 calls a deployment made for it, with which credential and
 * what was answered.
 */

export interface RelayedCall {
  /** When the call arrived, in milliseconds since the epoch. */
  readonly at: number;
  readonly request: Omit<RawRequest, 'timeoutMillis'>;
  readonly response: RawResponse;
}

export interface OwnerRelay {
  /**
   * Arms the loss of one reply: the next call whose method and path match is served by the edge as usual and recorded, but
   * the reply never reaches the caller, whose connection ends mid-answer.
   */
  /** Runs `action` just before the next call that matches is forwarded: a fault that must start in the middle of a visit. */
  readonly beforeNext: (
    matches: (call: { readonly method: string; readonly path: string }) => boolean,
    action: Effect.Effect<void>,
  ) => void;
  /** Every call relayed so far, oldest first. */
  readonly calls: () => readonly RelayedCall[];
  readonly loseNextReply: (matches: (call: { readonly method: string; readonly path: string }) => boolean) => void;
  /** The base a deployment is given instead of the edge's own origin. */
  readonly origin: string;
}

/** The framing headers of one hop, which the next hop states for itself. */
const HOP_HEADERS = ['connection', 'content-encoding', 'content-length', 'host', 'keep-alive', 'transfer-encoding'];

const forwarded = (headers: Headers): Headers => {
  const kept = new Headers(headers);
  for (const name of HOP_HEADERS) {
    kept.delete(name);
  }
  return kept;
};

interface Forwarding {
  /** The action armed to run before the next matching call is forwarded, if any. */
  readonly before: {
    armed: {
      readonly action: Effect.Effect<void>;
      readonly matches: (call: { readonly method: string; readonly path: string }) => boolean;
    } | null;
  };
  readonly calls: RelayedCall[];
  readonly edgeOrigin: string;
  /** The armed loss of a reply, if any. */
  readonly losing: { matches: ((call: { readonly method: string; readonly path: string }) => boolean) | null };
  /** Told every bearer token a deployment sends, so the run's leak scan looks for the tokens really in use. */
  readonly onToken: (token: string) => void;
}

const relayed = Effect.fn('StorefrontAcceptance.relayOwnerCall')(function* relay(
  { before, calls, edgeOrigin, losing, onToken }: Forwarding,
  request: Request,
) {
  const at = yield* Clock.currentTimeMillis;
  const url = new URL(request.url);
  const token = /^Bearer (?<token>\S+)$/u.exec(request.headers.get('authorization') ?? '')?.groups?.['token'];
  if (token !== undefined) {
    onToken(token);
  }
  const { armed } = before;
  if (armed?.matches({ method: request.method, path: `${url.pathname}${url.search}` }) === true) {
    before.armed = null;
    yield* armed.action;
  }
  const sent = request.body === null ? undefined : yield* Effect.promise(async () => await request.text());
  const answer = yield* Effect.promise(
    async () =>
      await fetch(`${edgeOrigin}${url.pathname}${url.search}`, {
        body: sent ?? null,
        headers: forwarded(request.headers),
        method: request.method,
        redirect: 'manual',
      }),
  );
  const bytes = new Uint8Array(yield* Effect.promise(async () => await answer.arrayBuffer()));
  const elapsed = (yield* Clock.currentTimeMillis) - at;
  const headers = forwarded(answer.headers);
  const edge = new URL(edgeOrigin);
  calls.push({
    at,
    request: {
      body: sent,
      headers: Object.fromEntries(request.headers),
      host: edge.host,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      port: Number(edge.port),
    },
    response: {
      body: new TextDecoder().decode(bytes),
      bytes,
      chunks: [{ atMs: elapsed, bytes: bytes.length }],
      endAtMs: elapsed,
      firstByteAtMs: elapsed,
      headers: [...answer.headers],
      status: answer.status,
      statusText: answer.statusText,
    },
  });
  if (losing.matches?.({ method: request.method, path: `${url.pathname}${url.search}` }) === true) {
    losing.matches = null;
    // The status line goes out and the body fails: the caller's connection ends before the answer is whole.
    return HttpServerResponse.fromWeb(
      new Response(
        new ReadableStream({
          start: (controller) => {
            controller.error(new Error('reply lost'));
          },
        }),
        { headers, status: answer.status },
      ),
    );
  }
  return HttpServerResponse.fromWeb(
    new Response(bytes.length === 0 ? null : bytes, { headers, status: answer.status }),
  );
});

export class OwnerRelayFailure extends Schema.TaggedError<OwnerRelayFailure>()('OwnerRelayFailure', {
  reason: Schema.String,
}) {}

/** Listens on a free loopback port for as long as the scope lasts. */
export const openOwnerRelay = Effect.fn('StorefrontAcceptance.openOwnerRelay')(function* open(
  edgeOrigin: string,
  onToken: (token: string) => void,
) {
  const calls: RelayedCall[] = [];
  const losing: Forwarding['losing'] = { matches: null };
  const before: Forwarding['before'] = { armed: null };
  const forwarding = { before, calls, edgeOrigin, losing, onToken };
  const server = yield* startNativeHttpServer(
    async (request) => await HttpEffect.toWebHandler(relayed(forwarding, request))(new Request(request.url)),
  ).pipe(Effect.mapError((failure) => new OwnerRelayFailure({ reason: failure.message })));
  return {
    beforeNext: (matches, action) => {
      before.armed = { action, matches };
    },
    calls: () => calls,
    loseNextReply: (matches) => {
      losing.matches = matches;
    },
    origin: server.origin,
  } satisfies OwnerRelay;
});
