import { CsrfTokens } from '@app/storefront-foundation/bff';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { CallLimits, D24Reader, StorefrontOwnerFacts, StorefrontTokenProvider } from '@app/storefront-foundation/d24';
import { categoryPageUnavailable, mediaDeliveryBlocked } from '@app/storefront-foundation/render';
import {
  disclosureGateDouble,
  referenceDeployment,
  referenceResolution,
  storefrontLinksDouble,
} from '@app/storefront-foundation/testing';
import { CanonicalPublicUrlSchema } from '@app/storefront-url-contracts';
import type { ReferenceDeploymentOptions } from '@app/storefront-foundation/testing';
import { Config, Console, Effect, Layer, Schema, Stream } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { Stdio } from 'effect/Stdio';

import { decideStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';

/**
 * A probe of the confidential path for a composed suite that must not import the application: it starts one backend
 * the way the application builds it, then answers one page per `page` line on its standard input, each as one line on
 * its standard output that starts with `PROBE `. The deployment statement and the address resolution are the test
 * doubles of the foundation; everything else is the application's own code. Its settings are environment variables.
 */
const ProbeAnswerSchema = Schema.Struct({
  cacheControl: Schema.String,
  kind: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  text: Schema.optionalKey(Schema.String),
  wire: Schema.optionalKey(Schema.String),
});

const encodeAnswer = Schema.encodeEffect(Schema.fromJsonString(ProbeAnswerSchema));
const encodeWire = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const probeOptions = Effect.gen(function* readOptions() {
  const options: ReferenceDeploymentOptions = {
    apiBaseUrl: yield* Config.String('PROBE_API_BASE_URL'),
    application: {
      storefrontAppId: yield* Config.String('PROBE_STOREFRONT_APP_ID'),
      storefrontApplicationId: yield* Config.String('PROBE_STOREFRONT_APPLICATION_ID'),
      tenantId: yield* Config.String('PROBE_TENANT_ID'),
    },
    channel: yield* Config.Literals(['B2B', 'B2C'], 'PROBE_CHANNEL'),
    clientId: yield* Config.String('PROBE_CLIENT_ID'),
    clientSecret: yield* Config.Redacted('PROBE_CLIENT_SECRET'),
    homepageUses: [],
    tokenUrl: yield* Config.String('PROBE_ISSUER_URL'),
  };
  return options;
});

const request = {
  headers: new Headers({ host: 'shop.example.test' }),
  method: 'GET',
  rawPath: '/cs',
  rawQuery: '',
};

const answerOne = Effect.gen(function* answerOnePage() {
  const decision = yield* decideStorefrontRequest(request);
  if (decision.kind === 'ANSWER') {
    const text = yield* Effect.promise(async () => await decision.response.text());
    return yield* encodeAnswer({
      cacheControl: decision.response.headers.get('cache-control') ?? '',
      kind: decision.kind,
      status: decision.response.status,
      text,
    });
  }
  const wire = yield* encodeWire({
    headers: [...decision.headers],
    view: decision.kind === 'RENDER' ? decision.view : null,
  });
  return yield* encodeAnswer({
    cacheControl: decision.headers.get('cache-control') ?? '',
    kind: decision.kind,
    wire,
  });
});

const probe = Effect.gen(function* runProbe() {
  const { stdin } = yield* Stdio;
  yield* stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim() === 'page'),
    Stream.runForEach(() => answerOne.pipe(Effect.flatMap((line) => Console.log(`PROBE ${line}`)))),
  );
});

const backend = Layer.unwrap(
  probeOptions.pipe(
    Effect.map((options) =>
      CsrfTokens.layer.pipe(
        Layer.provideMerge(StorefrontOwnerFacts.layer),
        Layer.provideMerge(D24Reader.layer),
        Layer.provideMerge(CallLimits.layer),
        Layer.provideMerge(StorefrontTokenProvider.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            FetchHttpClient.layer,
            referenceDeployment(options),
            referenceResolution(options),
            storefrontLinksDouble({
              links: [
                {
                  language: 'cs-CZ',
                  target: { kind: 'HOMEPAGE' },
                  url: CanonicalPublicUrlSchema.make('https://shop.example.test/cs'),
                },
              ],
            }),
            disclosureGateDouble(Effect.succeed({ outcome: 'DISCLOSED' })),
            mediaDeliveryBlocked,
            categoryPageUnavailable,
            SecureRandom.layerWebCrypto,
            Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            Kdf.layerWebCrypto,
            Digest.layerWebCrypto,
            StorefrontSecurity.layer,
          ),
        ),
      ),
    ),
  ),
);

NodeRuntime.runMain(
  Effect.scoped(
    Effect.flatMap(Layer.build(backend.pipe(Layer.provideMerge(NodeServices.layer))), (services) =>
      Effect.provideContext(probe, services),
    ),
  ),
);
