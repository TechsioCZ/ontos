import { randomUUID } from 'node:crypto';

import { StorefrontApplicationIdSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { ActivateStorefrontSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { ActivateTenantSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-tenant-search-configuration.ts';
import { SaveSearchConfigurationDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import type { ConfigurationRecordIdSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { SaveSearchMerchandisingDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-merchandising-draft.ts';
import { ValidateSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { ConfigurationRevisionsPageSchema } from '../../../verticals/commerce-search/shared/configuration-contracts.ts';
import { MerchandisingRulesSchema } from '../../../verticals/commerce-search/shared/configuration/merchandising.ts';
import { SearchOptionsPatchSchema } from '../../../verticals/commerce-search/shared/configuration/policy.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeActivateTenantSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-tenant-search-configuration-action-client.ts';
import { executeSaveSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-search-configuration-draft-action-client.ts';
import { executeSaveSearchMerchandisingDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-search-merchandising-draft-action-client.ts';
import { executeValidateSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/validate-search-configuration-action-client.ts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

/**
 * Governed configuration steps beyond the storefront option and lexicon drafts: merchandising, rollback to a
 * historical activation, Tenant-level activation and the configuration history read. Each step saves a draft
 * (where it has one), validates READY and activates with the exact expected generation.
 */
export interface DiscoveryGovernanceAccess {
  readonly compositionRevision: string;
  readonly ownerBaseUrl: (appId: 'commerce-search') => string | URL;
  readonly signBuyer: (audience: 'commerce-search', legalEntity: false) => Effect.Effect<Redacted.Redacted, unknown>;
}
type RecordId = typeof ConfigurationRecordIdSchema.Type;
export interface DiscoveryActivation {
  readonly activationId: RecordId;
  readonly generation: number;
  readonly revisionId: RecordId;
}
/** The counters a target's draft and activation head stand at before the step. */
export interface DiscoveryCounters {
  readonly expectedDraftVersion: number;
  readonly generation: number;
}
type Target = { readonly kind: 'TENANT' } | { readonly kind: 'STOREFRONT'; readonly storefrontAppId: string };

const validate = 'validate-search-configuration';
const searchOwner = 'commerce-search';
const unexpected = (action: string) =>
  Effect.fail(new Error(`Discovery governance ${action}: unexpected owner receipt`));

const credentialsFor = (input: DiscoveryGovernanceAccess) =>
  Effect.fnUntraced(function* credentials(action: string) {
    const authorization = yield* input
      .signBuyer(searchOwner, false)
      .pipe(Effect.mapError(() => new Error(`Discovery governance ${action}: buyer authorization unavailable`)));
    return [
      Redacted.value(authorization),
      randomUUID(),
      {
        baseUrl: input.ownerBaseUrl(searchOwner),
        compositionRevision: input.compositionRevision,
        idempotencyKey: randomUUID(),
      },
    ] as const;
  });

const decodeTarget = (target: Target) =>
  target.kind === 'TENANT'
    ? Effect.succeed({ kind: 'TENANT' } as const)
    : Schema.decodeUnknownEffect(StorefrontApplicationIdSchema)(target.storefrontAppId).pipe(
        Effect.map((storefrontAppId) => ({ kind: 'STOREFRONT', storefrontAppId }) as const),
        Effect.mapError(() => new Error('Discovery governance: invalid storefront')),
      );

const validateReady = Effect.fnUntraced(function* validateReady(
  input: DiscoveryGovernanceAccess,
  target: Target,
  revisionId: RecordId,
  generation: number,
) {
  const decoded = yield* decodeTarget(target);
  const validation = yield* runDiscoveryOwnerAction(
    validate,
    ValidateSearchConfigurationResultSchema,
    executeValidateSearchConfigurationWithAuthorization(
      { expectedGeneration: generation, revisionId, target: decoded },
      ...(yield* credentialsFor(input)(validate)),
    ),
  );
  if (
    validation.outcome !== 'READY' ||
    validation.observedGeneration !== generation ||
    validation.revisionId !== revisionId
  ) {
    return yield* Effect.fail(
      new Error(`Discovery governance ${validate}: ${validation.outcome} ${validation.problems.join(',')}`),
    );
  }
  return validation.validationId;
});

type Operation =
  | { readonly kind: 'ACTIVATE'; readonly revisionId: RecordId; readonly validationId: RecordId }
  | { readonly activationId: RecordId; readonly kind: 'ROLLBACK'; readonly validationId: RecordId };

const activate = Effect.fnUntraced(function* activate(
  input: DiscoveryGovernanceAccess,
  target: Target,
  generation: number,
  operation: Operation,
) {
  const credentials = credentialsFor(input);
  const decoded = yield* decodeTarget(target);
  const action =
    decoded.kind === 'TENANT' ? 'activate-tenant-search-configuration' : 'activate-storefront-search-configuration';
  const activation =
    decoded.kind === 'TENANT'
      ? yield* runDiscoveryOwnerAction(
          action,
          ActivateTenantSearchConfigurationResultSchema,
          executeActivateTenantSearchConfigurationWithAuthorization(
            { expectedGeneration: generation, operation },
            ...(yield* credentials(action)),
          ),
        )
      : yield* runDiscoveryOwnerAction(
          action,
          ActivateStorefrontSearchConfigurationResultSchema,
          executeActivateStorefrontSearchConfigurationWithAuthorization(
            { expectedGeneration: generation, operation, storefrontAppId: decoded.storefrontAppId },
            ...(yield* credentials(action)),
          ),
        );
  if (activation.generation !== generation + 1) {
    return yield* unexpected(action);
  }
  return {
    activationId: activation.activationId,
    generation: activation.generation,
    revisionId: activation.revisionId,
  } satisfies DiscoveryActivation;
});

/** Replace the storefront's merchandising rules in a new draft, validate it and activate it. */
export const activateDiscoveryMerchandising = Effect.fn('Discovery.activateMerchandising')(function* merchandising(
  input: DiscoveryGovernanceAccess & { readonly storefrontAppId: string },
  rules: typeof MerchandisingRulesSchema.Encoded,
  counters: DiscoveryCounters,
) {
  const action = 'save-search-merchandising-draft';
  const target = yield* decodeTarget({ kind: 'STOREFRONT', storefrontAppId: input.storefrontAppId });
  const decoded = yield* Schema.decodeUnknownEffect(MerchandisingRulesSchema)(rules).pipe(
    Effect.mapError(() => new Error('Discovery governance: invalid merchandising rules')),
  );
  const saved = yield* runDiscoveryOwnerAction(
    action,
    SaveSearchMerchandisingDraftResultSchema,
    executeSaveSearchMerchandisingDraftWithAuthorization(
      { expectedDraftVersion: counters.expectedDraftVersion, rules: decoded, target },
      ...(yield* credentialsFor(input)(action)),
    ),
  );
  if (saved.draftVersion !== counters.expectedDraftVersion + 1) {
    return yield* unexpected(action);
  }
  const validationId = yield* validateReady(input, target, saved.revisionId, counters.generation);
  const activation = yield* activate(input, target, counters.generation, {
    kind: 'ACTIVATE',
    revisionId: saved.revisionId,
    validationId,
  });
  return activation.revisionId === saved.revisionId ? activation : yield* unexpected(action);
});

/** Save one options layer for a Tenant or a storefront, validate it and activate it. */
export const activateDiscoveryOptions = Effect.fn('Discovery.activateOptions')(function* options(
  input: DiscoveryGovernanceAccess,
  target: Target,
  patch: typeof SearchOptionsPatchSchema.Encoded,
  counters: DiscoveryCounters,
) {
  const action = 'save-search-configuration-draft';
  const decoded = yield* decodeTarget(target);
  const layer = yield* Schema.decodeUnknownEffect(SearchOptionsPatchSchema)(patch).pipe(
    Effect.mapError(() => new Error('Discovery governance: invalid options')),
  );
  const saved = yield* runDiscoveryOwnerAction(
    action,
    SaveSearchConfigurationDraftResultSchema,
    executeSaveSearchConfigurationDraftWithAuthorization(
      {
        expectedDraftVersion: counters.expectedDraftVersion,
        options: [{ ...decoded, options: layer }],
        target: decoded,
      },
      ...(yield* credentialsFor(input)(action)),
    ),
  );
  if (saved.draftVersion !== counters.expectedDraftVersion + 1) {
    return yield* unexpected(action);
  }
  const validationId = yield* validateReady(input, decoded, saved.revisionId, counters.generation);
  const activation = yield* activate(input, decoded, counters.generation, {
    kind: 'ACTIVATE',
    revisionId: saved.revisionId,
    validationId,
  });
  return activation.revisionId === saved.revisionId ? activation : yield* unexpected(action);
});

/** A rollback is a new activation of the historical revision, after a fresh validation of that revision. */
export const rollbackDiscoveryStorefront = Effect.fn('Discovery.rollbackStorefront')(function* rollback(
  input: DiscoveryGovernanceAccess & { readonly storefrontAppId: string },
  source: DiscoveryActivation,
  generation: number,
) {
  const target = { kind: 'STOREFRONT', storefrontAppId: input.storefrontAppId } as const;
  const validationId = yield* validateReady(input, target, source.revisionId, generation);
  const activation = yield* activate(input, target, generation, {
    activationId: source.activationId,
    kind: 'ROLLBACK',
    validationId,
  });
  return activation.revisionId === source.revisionId ? activation : yield* unexpected('rollback');
});

/** Every activation in the Tenant's configuration history, through the governed revisions read. */
export const readDiscoveryActivations = Effect.fn('Discovery.readActivations')(function* readActivations(
  input: DiscoveryGovernanceAccess,
) {
  const activations: (typeof ConfigurationRevisionsPageSchema.Type)['items'][number][] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const authorization = yield* input
      .signBuyer(searchOwner, false)
      .pipe(Effect.mapError(() => new Error('Discovery governance history: authorization unavailable')));
    const body = yield* HttpBody.json(cursor === undefined ? { limit: 100 } : { cursor, limit: 100 });
    const response = yield* HttpClient.post(`${input.ownerBaseUrl(searchOwner)}/reads/search-configuration-revisions`, {
      body,
      headers: {
        authorization: Redacted.value(authorization),
        'x-correlation-id': randomUUID(),
        'x-ontos-composition-revision': input.compositionRevision,
      },
    }).pipe(Effect.mapError(() => new Error('Discovery governance history: transport failure')));
    if (response.status !== 200) {
      return yield* Effect.fail(new Error(`Discovery governance history: HTTP ${response.status}`));
    }
    const decoded = yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ConfigurationRevisionsPageSchema)),
      Effect.mapError(() => new Error('Discovery governance history: invalid page')),
    );
    activations.push(...decoded.items.filter((item) => item.kind === 'ACTIVATION'));
    if (decoded.next === undefined) {
      return activations.flatMap((item) => (item.kind === 'ACTIVATION' ? [item.activation] : []));
    }
    cursor = decoded.next;
  }
  return yield* Effect.fail(new Error('Discovery governance history: too many pages'));
});
