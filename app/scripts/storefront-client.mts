#!/usr/bin/env node
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '../packages/core-runtime/src/access/ids.ts';
import { GatewayContextResponseSchema, shellGatewayContextContract } from '../packages/shared-contracts/src/index.ts';
import { StorefrontApplicationIdSchema } from '../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { executeRegisterStorefrontClientBindingWithAuthorization } from '../verticals/storefront-registry/src/api/register-storefront-client-binding-action-client.ts';
import { executeRevokeStorefrontClientBindingWithAuthorization } from '../verticals/storefront-registry/src/api/revoke-storefront-client-binding-action-client.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from './application-composition-authority-publication.mts';
import { StorefrontClientCore, StorefrontClientCoreLive } from './storefront-client-core.mts';
import { StorefrontClientCommandError } from './storefront-client-error.mts';

/*
 * The operator command that connects one Storefront Client, and ends it, in any deployment (#1417). The binding of the
 * client Principal to its Tenant, Storefront application and Selling Legal Entities is Storefront Registry's record: the
 * command calls Registry's Action as the operator, authenticated by the operator's own managed API key
 * (`ONTOS_OPERATOR_API_KEY`), so the record names that Principal, never free text. The Core workload bindings that let
 * the client use the token endpoint are then written over the administrative database identity, from that record's
 * answer. Runbook: `docs/runbooks/commerce-storefront-client-credentials.md`.
 */

export { StorefrontClientCommandError } from './storefront-client-error.mts';

const LOWERCASE_PATTERN = /^[^A-Z]*$/u;
const MAX_REASON_LENGTH = 500;
const REGISTRY_AUDIENCE = 'storefront-registry';

const lowercase = Schema.isPattern(LOWERCASE_PATTERN);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The operator's API key travels to this origin, so clear text is for a Shell on this machine only. */
const ShellOriginSchema = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) &&
    url.pathname === '/' &&
    url.search === ''
      ? undefined
      : 'The Shell origin is a bare https origin, or http on localhost, 127.0.0.1 or ::1',
  ),
);
const BoundedText = (maximum: number) =>
  Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), Schema.isPattern(/^[^\r\n\t]*$/u));
const distinct = Schema.makeFilter((values: readonly string[]) =>
  new Set(values).size === values.length ? undefined : 'Selling Legal Entities must be listed once',
);

export const RegisterArgumentsSchema = Schema.Struct({
  legalEntityIds: Schema.Array(LegalEntityIdSchema.check(lowercase)).check(Schema.isMinLength(1), distinct),
  principalId: PrincipalIdSchema.check(lowercase),
  reason: BoundedText(MAX_REASON_LENGTH),
  shellOrigin: ShellOriginSchema,
  storefrontAppId: StorefrontApplicationIdSchema,
  tenantId: TenantIdSchema.check(lowercase),
});
export type RegisterFlags = typeof RegisterArgumentsSchema.Encoded;

export const RevokeArgumentsSchema = Schema.Struct({
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  principalId: PrincipalIdSchema.check(lowercase),
  reason: BoundedText(MAX_REASON_LENGTH),
  shellOrigin: ShellOriginSchema,
  tenantId: TenantIdSchema.check(lowercase),
});
export type RevokeFlags = typeof RevokeArgumentsSchema.Encoded;

const argumentsRefused = () =>
  new StorefrontClientCommandError({
    reason:
      'Expected lowercase --tenant-id, --principal-id and --legal-entity-id UUIDs, a bare https --shell-origin (http only on loopback), a ' +
      `--storefront-app-id and a single-line --reason of at most ${String(MAX_REASON_LENGTH)} characters`,
  });

/** Validates operator input before any connection is opened. */
export const decodeRegisterArguments = (flags: RegisterFlags) =>
  Schema.decodeEffect(RegisterArgumentsSchema)(flags).pipe(Effect.mapError(argumentsRefused));
export const decodeRevokeArguments = (flags: RevokeFlags) =>
  Schema.decodeEffect(RevokeArgumentsSchema)(flags).pipe(Effect.mapError(argumentsRefused));

const OperatorClaimsSchema = Schema.Struct({
  principal: Schema.Struct({ principalId: PrincipalIdSchema, tenantId: TenantIdSchema }),
});
const decodeClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(OperatorClaimsSchema));

/** The Principal and Tenant the Shell signed into the operator's own assertion; the Registry checks them again. */
const claimsOf = (token: string) =>
  Effect.fromNullishOr(token.split('.')[1]).pipe(
    Effect.flatMap((payload) => decodeClaims(Buffer.from(payload, 'base64url').toString('utf-8'))),
    Effect.mapError(() => new StorefrontClientCommandError({ reason: 'The Shell issued an unreadable assertion' })),
  );

const unreachable = (what: string) => (error: { readonly _tag: string }) =>
  new StorefrontClientCommandError({ reason: `${what} failed (${error._tag}); nothing was recorded by this step` });

/** The operator's own context for the Registry: its API key, never a flag, so it cannot reach shell history. */
const operatorRegistryContext = Effect.fn('StorefrontClientCommand.registryContext')(function* registryContext(input: {
  readonly shellOrigin: URL;
  readonly tenantId: string;
}) {
  const key = yield* Config.Redacted('ONTOS_OPERATOR_API_KEY').pipe(
    Effect.mapError(
      () =>
        new StorefrontClientCommandError({
          reason: 'Set ONTOS_OPERATOR_API_KEY to the operator’s own managed API key',
        }),
    ),
  );
  const core = yield* StorefrontClientCore;
  const compositionRevision = yield* core.activeCompositionRevision;
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const request = HttpClientRequest.post(
    new URL(shellGatewayContextContract.issueApiKeyGatewayContextPath, input.shellOrigin).toString(),
  ).pipe(
    HttpClientRequest.setHeader('x-api-key', Redacted.value(key)),
    HttpClientRequest.bodyJsonUnsafe({ audience: REGISTRY_AUDIENCE, compositionRevision }),
  );
  const context = yield* client.execute(request).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(GatewayContextResponseSchema)),
    Effect.mapError(unreachable('The Shell refused the operator’s API key or')),
  );
  const claims = yield* claimsOf(context.token);
  if (claims.principal.tenantId !== input.tenantId) {
    return yield* new StorefrontClientCommandError({
      reason: 'The operator’s API key belongs to another Tenant than --tenant-id; nothing was changed',
    });
  }
  return {
    authorization: `Bearer ${context.token}`,
    baseUrl: new URL(context.apiBaseUrl, input.shellOrigin).toString(),
    compositionRevision: context.compositionRevision,
  };
});

const newIdempotencyKey = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const registryRefused = (what: string) => (error: { readonly _tag: string }) =>
  new StorefrontClientCommandError({ reason: `Storefront Registry refused to ${what} (${error._tag})` });

const listed = (workloadKeys: readonly string[]) => (workloadKeys.length === 0 ? 'none' : workloadKeys.join(', '));

/**
 * Registers one client: Core's refusals first, so nothing final is recorded for a Principal that cannot be a client;
 * then Storefront Registry's record, as the operator; then the Core workloads, with that operator as their evidence.
 */
export const registerStorefrontClient = Effect.fn('StorefrontClientCommand.register')(function* register(
  input: typeof RegisterArgumentsSchema.Type,
  options: { readonly identityProvider: boolean },
) {
  const core = yield* StorefrontClientCore;
  yield* core.preview({
    identityProvider: options.identityProvider,
    principalId: input.principalId,
    tenantId: input.tenantId,
  });
  const context = yield* operatorRegistryContext(input);
  const recorded = yield* executeRegisterStorefrontClientBindingWithAuthorization(
    {
      clientPrincipalId: input.principalId,
      reason: input.reason,
      sellingLegalEntityIds: input.legalEntityIds,
      storefrontAppId: input.storefrontAppId,
    },
    context.authorization,
    'storefront-client-register',
    {
      baseUrl: context.baseUrl,
      compositionRevision: context.compositionRevision,
      idempotencyKey: yield* newIdempotencyKey,
    },
  ).pipe(Effect.mapError(registryRefused('record the client')));
  if (Predicate.isTagged(recorded, 'ActionProposalAccepted')) {
    return yield* new StorefrontClientCommandError({ reason: 'Storefront Registry parked the command as a proposal' });
  }
  const receipt = yield* core.change({
    action: 'register',
    identityProvider: options.identityProvider,
    operator: recorded.actingPrincipalId,
    principalId: input.principalId,
    reason: input.reason,
    rebindRevoked: false,
    tenantId: input.tenantId,
  });
  yield* Console.log(
    `Registered as ${recorded.actingPrincipalId}: Registry binding of ${input.principalId} to ${input.storefrontAppId} ` +
      `is revision ${String(recorded.revision)} (revoke needs it). Core workloads bound now: ${listed(receipt.changedWorkloads)}. ` +
      `Active workloads of the Principal: ${listed(receipt.activeWorkloads)}`,
  );
  return receipt;
});

/** Revokes one client: Registry's final record first, so the token endpoint stops, then the Core workloads. */
export const revokeStorefrontClient = Effect.fn('StorefrontClientCommand.revoke')(function* revoke(
  input: typeof RevokeArgumentsSchema.Type,
) {
  const core = yield* StorefrontClientCore;
  const context = yield* operatorRegistryContext(input);
  const recorded = yield* executeRevokeStorefrontClientBindingWithAuthorization(
    { clientPrincipalId: input.principalId, expectedRevision: input.expectedRevision, reason: input.reason },
    context.authorization,
    'storefront-client-revoke',
    {
      baseUrl: context.baseUrl,
      compositionRevision: context.compositionRevision,
      idempotencyKey: yield* newIdempotencyKey,
    },
  ).pipe(Effect.mapError(registryRefused('revoke the client')));
  if (Predicate.isTagged(recorded, 'ActionProposalAccepted')) {
    return yield* new StorefrontClientCommandError({ reason: 'Storefront Registry parked the command as a proposal' });
  }
  const receipt = yield* core.change({
    action: 'revoke',
    operator: recorded.actingPrincipalId,
    principalId: input.principalId,
    reason: input.reason,
    tenantId: input.tenantId,
  });
  yield* Console.log(
    `Revoked as ${recorded.actingPrincipalId}: Registry binding of ${input.principalId} is final at revision ` +
      `${String(recorded.revision)}. Core workloads ended now: ${listed(receipt.changedWorkloads)}`,
  );
  return receipt;
});

const identityFlags = {
  principalId: Flag.String('principal-id').pipe(Flag.withDescription('The service Principal that is the client_id')),
  reason: Flag.String('reason').pipe(Flag.withDescription('Why, recorded with the change')),
  shellOrigin: Flag.String('shell-origin').pipe(
    Flag.withDescription('Origin of the Shell, e.g. https://shell.example'),
  ),
  tenantId: Flag.String('tenant-id').pipe(Flag.withDescription('Tenant of the Principal and of the operator')),
};

/** The runtime logs a typed failure without its fields, so the operator is told the reason first. */
const sayWhy = <Value, Failure extends { readonly reason: string }, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) => Effect.tapError(effect, ({ reason }) => Console.error(`Nothing was changed: ${reason}`));

const commandServices = () =>
  Layer.mergeAll(
    StorefrontClientCoreLive.pipe(
      Layer.provide(Layer.mergeAll(ApplicationCompositionAuthorityAdminDatabaseLive, NodeCrypto.layer)),
    ),
    NodeCrypto.layer,
    FetchHttpClient.layer,
  );

const registerCommand = Command.make(
  'register',
  {
    ...identityFlags,
    identityProvider: Flag.Boolean('identity-provider').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Also bind core.identity-provider, which a storefront with signed-in customers needs'),
    ),
    legalEntityIds: Flag.String('legal-entity-id').pipe(
      Flag.atLeast(1),
      Flag.withDescription('A Selling Legal Entity the client may sell for; repeat for each'),
    ),
    storefrontAppId: Flag.String('storefront-app-id').pipe(
      Flag.withDescription('The Storefront Registry application the client serves'),
    ),
  },
  ({ identityProvider, ...flags }) =>
    decodeRegisterArguments(flags).pipe(
      Effect.flatMap((input) => registerStorefrontClient(input, { identityProvider })),
      sayWhy,
    ),
).pipe(
  Command.withDescription(
    'Register one service Principal as a Storefront Client, as the operator the API key authenticates',
  ),
  Command.provide(commandServices),
);

const revokeCommand = Command.make(
  'revoke',
  {
    ...identityFlags,
    expectedRevision: Flag.Int('expected-revision').pipe(
      Flag.withDescription('The binding revision `register` reported; a changed binding is refused'),
    ),
  },
  (flags) =>
    decodeRevokeArguments(flags).pipe(
      Effect.flatMap((input) => revokeStorefrontClient(input)),
      sayWhy,
    ),
).pipe(
  Command.withDescription('End the client for good: its Registry binding is final and its workloads are revoked'),
  Command.provide(commandServices),
);

const cli = Command.make('storefront-client').pipe(Command.withSubcommands([registerCommand, revokeCommand]));

export const main = Command.run({ version: '2.0.0' })(cli);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
