import { env } from 'cloudflare:workers';
import { Effect, Layer, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpClient } from 'effect/http';

import { SpiceDbConfigError } from './config-error.ts';
import { spiceDbHttpRpc } from './spicedb-http-rpc.ts';
import type { SpiceDbRpcError, SpiceDbTransport } from './spicedb-rpc.ts';

/**
 * workerd has no HTTP/2 client for gRPC, so SpiceDB is reached through its HTTP gateway. This
 * module is the runtime's composition root for that client: the Effect `HttpClient` is the fetch
 * client bound to the `SPICEDB` Workers VPC binding, because workerd's global fetch cannot reach
 * private origins. In a Worker, `SPICEDB_ENDPOINT` names the HTTP gateway's TLS server name (stage:
 * `ontos-stage-spicedb.<zone>`), not the gRPC endpoint Node uses; each runtime has its own
 * environment. The request is always HTTPS: the Workers VPC service sends it to the gateway's TLS
 * port and verifies the gateway certificate for that name.
 */
export const spiceDbTransport: SpiceDbTransport = Object.freeze<SpiceDbTransport>({
  open: (configuration, timeoutMilliseconds) => {
    const binding = env.SPICEDB;
    if (binding === undefined) {
      throw new SpiceDbConfigError({ reason: 'The SPICEDB Worker binding is required' });
    }
    const vpcFetch = binding.fetch.bind(binding);
    const overVpc = <Response>(
      call: Effect.Effect<Response, SpiceDbRpcError, HttpClient.HttpClient>,
    ): Effect.Effect<Response, SpiceDbRpcError> =>
      Layer.build(FetchHttpClient.layer).pipe(
        Effect.flatMap((services) => Effect.provideContext(call, services)),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.Fetch, vpcFetch),
      );
    const rpc = spiceDbHttpRpc({
      origin: new URL(`https://${configuration.endpoint}`),
      preSharedKey: Redacted.make(configuration.preSharedKey),
      timeoutMilliseconds,
    });
    return {
      checkBulkPermissions: (request) => overVpc(rpc.checkBulkPermissions(request)),
      checkPermission: (request) => overVpc(rpc.checkPermission(request)),
      close: () => {
        // Each call is a standalone request on the binding; there is no connection to release.
      },
      diffSchema: (request) => overVpc(rpc.diffSchema(request)),
      readRelationships: (request) => overVpc(rpc.readRelationships(request)),
      readSchema: (request) => overVpc(rpc.readSchema(request)),
      writeRelationships: (request) => overVpc(rpc.writeRelationships(request)),
      writeSchema: (request) => overVpc(rpc.writeSchema(request)),
    };
  },
});
