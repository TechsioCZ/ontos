import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, decodeJson, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): the demo storefronts' live changes through the governed
 * `storefront-live-changes` route (contract `storefront-live-changes.ts`), relayed from the Shell's stream.
 */

const SHELL_STREAM = '/shell-super-app-api/live-changes';
/** The Shell's frames: its retry hint and greeting comment, then a change naming owners (`hub.ts`). */
const frame = 'retry: 3000\n: connected\n\nid: 1765612800000.4\nevent: change\ndata: catalog,merchandise\n\n';

const listen = (owners: string, headers: Readonly<Record<string, string | null>> = {}): Sent => ({
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN, ...headers },
  method: 'GET',
  path: `/live-changes?owners=${owners}`,
});

const shell: Owners = ({ pathname }) =>
  pathname === SHELL_STREAM
    ? new Response(frame, { headers: { 'content-type': 'text/event-stream' }, status: 200 })
    : undefined;

describe('Storefront live changes (demo)', () => {
  it.live('RD-01 relays the Shell stream of the named owners for the storefront', () =>
    Effect.gen(function* stream() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, shell);
      const answer = yield* wire.send(listen('merchandise,catalog'));
      expect(answer.status).toBe(200);
      expect(answer.headers['content-type']).toContain('text/event-stream');
      expect(answer.text).toBe(frame);
      const opened = wire.calls.find(({ pathname }) => pathname === SHELL_STREAM);
      expect(opened?.headers).toMatchObject({ 'x-ontos-live-audiences': 'merchandise,catalog' });
    }),
  );

  it.live('relays a stream past the owner response budget, which bounds owner answers, never the relayed feed', () =>
    Effect.gen(function* longFeed() {
      // More than the 8 MiB one owner answer may carry: a feed reaches that after hours of small frames.
      const feed = `${frame}id: 1765612800001.0\nevent: change\ndata: ${'catalog,'.repeat(1_200_000)}merchandise\n\n`;
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === SHELL_STREAM
          ? new Response(feed, { headers: { 'content-type': 'text/event-stream' }, status: 200 })
          : undefined,
      );
      const answer = yield* wire.send(listen('merchandise,catalog'));
      expect(answer.status).toBe(200);
      expect(answer.text.length).toBe(feed.length);
    }),
  );

  it.live('ID-03 RD-08 refuses a stream without a token, from an unlisted origin, or for malformed owners', () =>
    Effect.gen(function* refused() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, shell);
      const missing = yield* wire.send(listen('merchandise', { authorization: null }));
      const foreign = yield* wire.send(listen('merchandise', { origin: 'https://evil.example' }));
      const malformed = yield* wire.send(listen('Merchandise;drop'));
      expect([missing.status, foreign.status, malformed.status]).toStrictEqual([401, 403, 400]);
      expect(wire.calls).toStrictEqual([]);
    }),
  );

  it.live('answers the Shell refusing the stream as the storefront’s own refusal', () =>
    Effect.gen(function* shellRefusal() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === SHELL_STREAM ? new Response(null, { status: 403 }) : undefined,
      );
      const answer = yield* wire.send(listen('merchandise'));
      expect(answer.status).toBe(403);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'STOREFRONT_NOT_PERMITTED' });
    }),
  );
});
