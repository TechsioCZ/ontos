import { createServer } from 'node:http';

import { NodeHttpServer } from '@effect/platform-node';
import { Context, Effect, Layer, Ref, Schema } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

const reportPath = '/record-owner-execution-outcome';
class PrivacyReportRelayUnavailable extends Schema.TaggedError<PrivacyReportRelayUnavailable>()(
  'PrivacyReportRelayUnavailable',
  { message: Schema.String },
) {}

/**
 * A network between the owner worker and the Privacy owner. Everything is forwarded; while `losing`, the answer
 * of an outcome report is dropped after Privacy has answered it, so the report is committed and unacknowledged.
 */
export const startPrivacyReportRelay = Effect.fn('PrivacyReportRelay.start')(function* startRelay(input: {
  /** The one path whose answer may be dropped; every other request is only forwarded. */
  readonly lossPath?: string;
  readonly ownerOrigin: string;
  readonly port: number;
}) {
  const losing = yield* Ref.make(false);
  const reports = yield* Ref.make<readonly Readonly<{ lost: boolean; status: number }>[]>([]);
  const server = Context.get(
    yield* Layer.build(NodeHttpServer.layer(createServer, { host: '127.0.0.1', port: input.port })),
    HttpServer.HttpServer,
  );
  yield* server.serve(
    Effect.gen(function* forwardRequest() {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      for (const name of ['connection', 'host', 'keep-alive', 'transfer-encoding', 'upgrade']) {
        headers.delete(name);
      }
      const init = { body: request.body, duplex: 'half' as const, headers, method: request.method };
      const response = yield* Effect.tryPromise({
        catch: () => new PrivacyReportRelayUnavailable({ message: 'The Privacy owner did not answer the relay' }),
        try: async () => await fetch(new Request(`${input.ownerOrigin}${pathname}${search}`, init)),
      });
      if (!pathname.endsWith(input.lossPath ?? reportPath)) {
        return HttpServerResponse.fromWeb(response);
      }
      const lost = yield* Ref.get(losing);
      yield* Ref.update(reports, (previous) => [...previous, { lost, status: response.status }]);
      return lost ? HttpServerResponse.empty({ status: 503 }) : HttpServerResponse.fromWeb(response);
    }),
  );
  return { lose: (value: boolean) => Ref.set(losing, value), reports: Ref.get(reports) };
});
