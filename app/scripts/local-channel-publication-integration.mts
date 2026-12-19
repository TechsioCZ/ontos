#!/usr/bin/env node
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Console, Effect, FileSystem, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';

import { TenantIdSchema } from '../packages/core-runtime/src/access/ids.ts';
import { changePublicationIntegrationEnrollment } from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from './application-composition-authority-publication.mts';
import { LOCAL_DEVELOPMENT_CONTEXT, loadRootConfiguration } from './initialize-local-development.mts';
import { signIn } from './search-local/session.mts';

/*
 * The publication integration of the local Tenant, as an operator provisions it before a deploy (#1722): as the local
 * owner through the running Shell, one `integration` Principal, its owner-reads binding (the same audited write
 * `pnpm channel-publication:integration register` makes) and one managed API key. The file it writes is the value of
 * `ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS` of the local Channel Publication worker. Local development only:
 * the configuration is refused unless it is a loopback development setup.
 */

class LocalPublicationIntegrationError extends Schema.TaggedError<LocalPublicationIntegrationError>()(
  'LocalPublicationIntegrationError',
  { reason: Schema.String },
) {}

const CredentialsJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ apiKey: Schema.RedactedFromValue(Schema.String), tenantId: TenantIdSchema })),
);

const provision = Effect.fn('LocalPublicationIntegration.provision')(function* provisionLocalIntegration(out: string) {
  const configuration = yield* loadRootConfiguration();
  const session = yield* signIn('environment', configuration.authBaseUrl, {
    email: configuration.email,
    legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
    password: configuration.password,
  });
  // every run takes a Principal and a key of its own
  const nonce = (yield* Clock.currentTimeMillis).toString(36);
  const { principalId } = yield* session.client.identity.createNonHumanPrincipal({
    headers: { 'idempotency-key': `publication-integration:${nonce}` },
    payload: { displayName: `Local publication integration ${nonce}`, kind: 'integration' },
  });
  if (principalId === undefined) {
    return yield* new LocalPublicationIntegrationError({ reason: 'No Principal was created for the integration' });
  }
  const { executor } = yield* CoreDatabase;
  yield* changePublicationIntegrationEnrollment(executor, {
    action: 'register',
    operator: session.principalId,
    principalId,
    reason: 'Local development publication integration',
    rebindRevoked: false,
    tenantId: session.tenantId,
  });
  const key = yield* session.client.identity.issueManagedApiKey({
    headers: { 'idempotency-key': `publication-integration-key:${nonce}` },
    payload: { name: `publication-${nonce.slice(-8)}`, principalId, scope: 'tenant-managed' },
  });
  if (!('secret' in key)) {
    return yield* new LocalPublicationIntegrationError({ reason: 'The key was not issued' });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(
    out,
    yield* Schema.encodeEffect(CredentialsJson)([
      { apiKey: key.secret, tenantId: TenantIdSchema.make(session.tenantId) },
    ]),
    { mode: 0o600 },
  );
  return yield* Console.log(
    `Publication integration ${principalId} of Tenant ${session.tenantId}; the value of ` +
      `ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS is in ${out}`,
  );
});

const cli = Command.make(
  'local-channel-publication-integration',
  {
    out: Flag.String('out').pipe(Flag.withDescription('Where the credential is written (outside the repository)')),
  },
  ({ out }) => provision(out),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ApplicationCompositionAuthorityAdminDatabaseLive,
          FetchHttpClient.layer,
          NodeCrypto.layer,
          NodeServices.layer,
        ),
      ),
    ),
  );
}
