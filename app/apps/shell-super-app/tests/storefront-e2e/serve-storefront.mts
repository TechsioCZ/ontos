import { Array as Arr, Option, Schema } from 'effect';

import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import { deploymentFixtures } from '../support/storefront-acceptance/fixtures.ts';
import { deploymentProfileOf } from '../support/storefront-acceptance/profiles.ts';

/*
 * The server of the storefront browser project: builds the reference storefront and serves it with the deployment profile
 * of the first deployment of the composed world, in the foreground, so Playwright can start and stop it as its web
 * server. The profile is the one `deploymentProfileOf` builds, decoded by the foundation's own schema before it is
 * used. Only token and host discovery have a loopback fixture. The guard must refuse unknown hosts before it needs
 * a Market, and return 503 for admitted hosts because the Market is offline. This is separate from composed E1.
 */

const childProcess = process.getBuiltinModule('node:child_process');
const nodeProcess = process.getBuiltinModule('node:process');

const served = Option.getOrThrow(Arr.head(deploymentFixtures));

/** Stand-in identifiers: no owner reads them in this project, the profile only has to be one the application accepts. */
const profile = Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema)(
  deploymentProfileOf(
    served,
    {
      applicationUuid: '0b7e3a52-2c1f-4d0e-9d27-1a2b3c4d5e6f',
      marketId: '7d3c5f10-8a64-4b1e-a2d9-5e6f7a8b9c0d',
      sellingLegalEntityId: '3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
      tenantId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    },
    {
      apiBaseUrl: 'http://localhost:9/commerce-storefront-api-api',
      tokenUrl: 'http://localhost:9/api/auth/oauth2/token',
    },
  ),
);

const {
  application,
  approvedHosts,
  contentUses,
  d24,
  defaultLanguage,
  ingress,
  languages,
  queryClasses: { measurementParameters, measurementPrefixes },
  reservedPaths,
} = profile;
const discovery = process.getBuiltinModule('node:http').createServer((request, response) => {
  const path = request.url?.split('?')[0];
  response.setHeader('content-type', 'application/json');
  if (path === '/token') {
    response.end(JSON.stringify({ access_token: 'fixture-only', expires_in: 300, token_type: 'Bearer' }));
  } else if (path?.endsWith('/pages') === true) {
    response.end(
      JSON.stringify({
        binding: {
          ...application,
          hosts: approvedHosts.map(({ host }) => ({ host, revision: 1 })),
          routing: { defaultLanguage, indexable: false, languages },
        },
        context: { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' },
        page: { _tag: 'UNKNOWN' },
      }),
    );
  } else {
    response.writeHead(503).end();
  }
});
discovery.listen(0, 'localhost');
await process.getBuiltinModule('node:events').once(discovery, 'listening');
const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(discovery.address());
const origin = `http://localhost:${port}`;

const environment = {
  ...nodeProcess.env,
  NODE_ENV: 'production' as const,
  ONTOS_CI_TYPECHECK_SEPARATE: '1',
  ONTOS_STOREFRONT_CLIENT_ID: 'playwright-client',
  ONTOS_STOREFRONT_CLIENT_SECRET: 'playwright-secret',
  ONTOS_STOREFRONT_DEPLOYMENT_PROFILE: JSON.stringify({
    application,
    contentUses,
    d24: { ...d24, apiBaseUrl: `${origin}/api`, tokenUrl: `${origin}/token` },
    ingress,
    queryClasses: { measurementParameters, measurementPrefixes },
    reservedPaths,
  }),
};
const options = { cwd: '../storefront-reference', env: environment, stdio: 'inherit' } as const;

const built = childProcess.spawnSync('./node_modules/.bin/modern', ['build', '--deploy-target', 'node'], options);
if (built.status !== 0) {
  nodeProcess.exit(built.status ?? 1);
}
const server = childProcess.spawn('./node_modules/.bin/modern', ['serve'], options);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  nodeProcess.on(signal, () => {
    server.kill(signal);
  });
}
server.on('exit', (code) => {
  nodeProcess.exit(code ?? 0);
});
