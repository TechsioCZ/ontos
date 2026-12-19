import { REDACTED_HEADER_NAMES, redactingLogger, redactingTracer } from '@app/storefront-foundation/bff';
import { NodeFileSystem, NodePath, NodeStdio, NodeTerminal } from '@effect/platform-node';
import { Effect, Layer, Logger, ManagedRuntime, References, Tracer } from 'effect';
import { Digest } from 'effect/crypto';
import { Headers } from 'effect/http';

import { storefrontServerLayer } from '../entry.storefront-backend.ts';
import { deploymentSecrets } from '../bff/deployment-secrets.ts';
import { FrameworkScripts } from '../bff/framework-scripts.ts';

/**
 * What the backend's logs and traces show of a request: the deployment's own secrets and the identifier of every person or
 * account in a URL are withheld, and so are the session and the anti-forgery header of a request.
 */
const observability = Layer.unwrap(
  Effect.gen(function* observe() {
    const secrets = yield* deploymentSecrets;
    return Layer.mergeAll(
      Logger.layer([redactingLogger(secrets)]),
      Layer.succeed(Tracer.Tracer, redactingTracer),
      Layer.succeed(Headers.CurrentRedactedNames, REDACTED_HEADER_NAMES),
      Layer.succeed(References.MinimumLogLevel, 'Info'),
    );
  }),
);

/**
 * The composition root of the storefront's guard: the deployment, the Storefront API client, the owner fact ports and the
 * address resolution of `storefrontServerLayer`, built once on the first use (when the server starts: its `onPrepare`
 * runs the startup checks), with the redacting logger and tracer beside it and nothing logged below Info. The file system and the digest serve the
startup, which names the build's own inline scripts for the content security policy.
 */
export const storefrontServerRuntime = ManagedRuntime.make(
  Layer.mergeAll(
    storefrontServerLayer,
    observability,
    Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeStdio.layer, NodeTerminal.layer),
    Digest.layerWebCrypto,
    FrameworkScripts.layer,
  ),
);
