import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import {
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
} from '@app/storefront-foundation/host';
import { Deferred, Effect, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

/**
 * The application's own production server (`modern serve` over the build) as a B2B deployment and as a B2C one, asked for
 * the B2B product address (E29 #1998, #2004). The Storefront API is not there at all (its address is a closed port): the B2B
 * pages read nothing on the server, so a page that answers proves no B2C read was made, and one that did would be a 503.
 */
const APP = fileURLToPath(new URL('../../', import.meta.url));
const HOST = 'localhost';
const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';

class ApplicationNotBuiltError extends Schema.TaggedError<ApplicationNotBuiltError>()('ApplicationNotBuiltError', {
  message: Schema.String,
}) {}

const profileOf = (channel: 'B2B' | 'B2C') =>
  JSON.stringify({
    application: {
      storefrontAppId: 'reference-shop',
      storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
      tenantId: '0198c000-0000-7000-8000-000000000001',
    },
    approvedHosts: [{ host: HOST, origin: `http://${HOST}` }],
    contentUses: { homepage: [], product: [] },
    d24: {
      apiBaseUrl: 'http://localhost:1/commerce-storefront-api-api',
      channel,
      tokenUrl: 'http://localhost:1/token',
    },
    ingress: { hostSource: 'TRUSTED_FORWARDED_HOST' },
    languages: [
      {
        catalogLocale: 'cs-CZ',
        language: 'cs-CZ',
        namespaces: { content: 'cs-content', product: 'cs-product', productCategory: 'cs-category' },
        preferredHost: HOST,
        urlSegment: 'cs',
      },
    ],
    profileVersion: 1,
    queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
    reservedPaths: ['/health', '/cart'],
  });

/** A port per process and channel of the test run, so parallel runs on one machine do not meet. */
const portOf = (channel: 'B2B' | 'B2C'): number => 20_000 + (process.pid % 30_000) + (channel === 'B2B' ? 7 : 11);

const serving = (channel: 'B2B' | 'B2C') =>
  Effect.gen(function* start() {
    if (!existsSync(`${APP}dist/server/modern.server.js`)) {
      return yield* new ApplicationNotBuiltError({
        message: 'The application is not built: run its build first. A served test never passes without a server.',
      });
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const port = portOf(channel);
    const handle = yield* spawner.spawn(
      ChildProcess.make('./node_modules/.bin/modern', ['serve'], {
        cwd: APP,
        env: {
          NODE_ENV: 'production',
          [STOREFRONT_CLIENT_ID_ENV]: 'served-test-client',
          [STOREFRONT_CLIENT_SECRET_ENV]: 'served-test-secret-that-never-reaches-a-client',
          [STOREFRONT_DEPLOYMENT_PROFILE_ENV]: profileOf(channel),
          STOREFRONT_PORT: String(port),
        },
        extendEnv: true,
        stderr: 'pipe',
        stdin: 'ignore',
        stdout: 'pipe',
      }),
    );
    const listening = yield* Deferred.make<boolean>();
    yield* Effect.forkScoped(
      Stream.runForEach(Stream.decodeText(Stream.merge(handle.stdout, handle.stderr)), (chunk) =>
        chunk.includes('Local:') ? Deferred.succeed(listening, true) : Effect.void,
      ),
    );
    yield* Deferred.await(listening);
    return port;
  });

const get = (port: number, path: string) =>
  Effect.promise(async () => {
    const response = await fetch(`http://${HOST}:${port}${path}`, {
      headers: { 'x-forwarded-host': HOST },
      redirect: 'manual',
    });
    return { body: await response.text(), headers: response.headers, status: response.status };
  });

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'serves the B2B product page of a B2B deployment, never indexed, with no B2C read',
    () =>
      Effect.gen(function* b2b() {
        const port = yield* serving('B2B');
        const page = yield* get(port, `/b2b/product/${PRODUCT}`);
        expect(page.status).toBe(200);
        expect(page.headers.get('content-type')).toContain('text/html');
        expect(page.headers.get('x-robots-tag')).toBe('noindex');
        const cart = yield* get(port, '/cart');
        expect(cart.status).toBe(200);
        // An address of the B2C page pipeline is the typed "not available" state, not a refused Channel.
        const homepage = yield* get(port, '/cs');
        expect(homepage.status).toBe(404);
        expect(homepage.headers.get('x-storefront-state')).toBe('NOT_AVAILABLE_ON_THIS_STOREFRONT');
        expect(homepage.body).toContain('Tato stránka není v tomto obchodě dostupná.');
        expect((yield* get(port, '/b2b/product/not-a-uuid')).status).toBe(404);
      }),
    { timeout: 120_000 },
  );

  suite.effect(
    'does not serve the B2B product address on a B2C deployment',
    () =>
      Effect.gen(function* b2c() {
        const port = yield* serving('B2C');
        const page = yield* get(port, `/b2b/product/${PRODUCT}`);
        expect(page.status).toBe(404);
        expect(page.headers.get('x-storefront-state')).toBeNull();
        expect((yield* get(port, `/_bff/b2b/products/${PRODUCT}`)).status).toBe(404);
      }),
    { timeout: 120_000 },
  );
});
