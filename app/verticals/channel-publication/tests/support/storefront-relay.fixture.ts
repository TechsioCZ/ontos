import { createHash } from 'node:crypto';

import {
  SitemapRelayStatementSchema,
  SITEMAP_RELAY_CONTRACT,
} from '@app/channel-publication-contracts/storefront-relay';
import { NodeHttpServer } from '@effect/platform-node';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';

/*
 * A stand-in Storefront Application that keeps the relay contract for one site scope (#1728, #1737). No deployment
 * imports another, so the publication's side is judged against the contract alone.
 */

export const originOf = (server: HttpServer.HttpServer['Service']) =>
  `http://127.0.0.1:${NetAddress.isInetAddress(server.address) ? server.address.port : 0}`;

export const storefrontOf = Effect.fnUntraced(function* storefrontOf(relay: {
  readonly appId: string;
  readonly applicationId: string;
  readonly documentUrl: string;
  readonly host: string;
  /** The key the statement names; none when the application states no relay at all. */
  readonly statedKey: Option.Option<string>;
}) {
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  const client = Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient);
  const statement = yield* Option.match(relay.statedKey, {
    onNone: () => Effect.succeedNone,
    onSome: (key) =>
      Schema.decodeUnknownEffect(SitemapRelayStatementSchema)({
        application: { storefrontAppId: relay.appId, storefrontApplicationId: relay.applicationId },
        contract: SITEMAP_RELAY_CONTRACT,
        documentKeyDigest: createHash('sha256').update(key).digest('hex'),
        host: relay.host,
        pathPrefix: '/',
      }).pipe(Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(SitemapRelayStatementSchema))), Effect.asSome),
  });
  yield* server.serve(
    Effect.gen(function* passThrough() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.url === '/.well-known/ontos-sitemap-relay.json') {
        return Option.match(statement, {
          onNone: () => HttpServerResponse.empty({ status: 404 }),
          onSome: (stated) => HttpServerResponse.text(stated, { contentType: 'application/json' }),
        });
      }
      const ifNoneMatch = request.headers['if-none-match'];
      const answered = yield* client.get(relay.documentUrl, {
        headers: ifNoneMatch === undefined ? {} : { 'if-none-match': ifNoneMatch },
      });
      return HttpServerResponse.text(yield* answered.text, {
        headers: { 'cache-control': answered.headers['cache-control'] ?? '' },
        status: answered.status,
      });
    }).pipe(Effect.orDie),
  );
  return originOf(server);
});

/** The fetch a host reaches the storefront's public HTTPS address with, sent to the stand-in server instead. */
export const reaching =
  (host: string, origin: string): typeof globalThis.fetch =>
  async (input, init) =>
    await globalThis.fetch(new Request(input, init).url.replace(`https://${host}`, origin), init);
