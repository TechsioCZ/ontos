import { randomUUID } from 'node:crypto';

import { StorefrontApplicationIdSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { ActivateStorefrontSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { ActivateTenantSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-tenant-search-configuration.ts';
import { SaveSearchConfigurationDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import type { ConfigurationRecordIdSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { SaveSearchMerchandisingDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-merchandising-draft.ts';
import { SaveSearchLexiconDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-lexicon-draft.ts';
import { ValidateSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import type { SearchConfigurationCurrentRequest } from '../../../verticals/commerce-search/shared/apis/search-configuration-current.ts';
import type { SearchConfigurationRevisionsRequest } from '../../../verticals/commerce-search/shared/apis/search-configuration-revisions.ts';
import {
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../../verticals/commerce-search/shared/configuration-contracts.ts';
import { LexiconChangesSchema } from '../../../verticals/commerce-search/shared/configuration/lexicon.ts';
import { MerchandisingRulesSchema } from '../../../verticals/commerce-search/shared/configuration/merchandising.ts';
import { SearchOptionsPatchSchema } from '../../../verticals/commerce-search/shared/configuration/policy.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeActivateTenantSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-tenant-search-configuration-action-client.ts';
import { executeSaveStorefrontSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-storefront-search-configuration-draft-action-client.ts';
import { executeSaveTenantSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-tenant-search-configuration-draft-action-client.ts';
import { executeSaveStorefrontSearchLexiconDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-storefront-search-lexicon-draft-action-client.ts';
import { executeSaveStorefrontSearchMerchandisingDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-storefront-search-merchandising-draft-action-client.ts';
import { executeValidateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/validate-storefront-search-configuration-action-client.ts';
import { executeValidateTenantSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/validate-tenant-search-configuration-action-client.ts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

/**
 * Governed configuration steps beyond the storefront option and lexicon drafts: merchandising, rollback to a
 * historical activation, Tenant-level activation and the configuration history read. Each step saves a draft
 * (where it has one), validates READY and activates with the exact expected generation.
 */
export interface DiscoveryGovernanceAccess {
  readonly compositionRevision: string;
  /**
   * An enrolled storefront and language whose current configuration the owner can read. The draft version and the
   * active generation are the Tenant's (one configuration head per Tenant), whichever target a step edits.
   */
  readonly current: { readonly languageTag: string; readonly storefrontAppId: string };
  readonly ownerBaseUrl: (appId: 'commerce-search') => string | URL;
  readonly signBuyer: (audience: 'commerce-search', legalEntity: false) => Effect.Effect<Redacted.Redacted, unknown>;
}
type RecordId = typeof ConfigurationRecordIdSchema.Type;
export interface DiscoveryActivation {
  readonly activationId: RecordId;
  readonly generation: number;
  readonly revisionId: RecordId;
}
type Target = { readonly kind: 'TENANT' } | { readonly kind: 'STOREFRONT'; readonly storefrontAppId: string };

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

const decodeStorefront = (storefrontAppId: string) =>
  Schema.decodeUnknownEffect(StorefrontApplicationIdSchema)(storefrontAppId).pipe(
    Effect.map((decoded) => ({ kind: 'STOREFRONT', storefrontAppId: decoded }) as const),
    Effect.mapError(() => new Error('Discovery governance: invalid storefront')),
  );

const decodeTarget = (target: Target) =>
  target.kind === 'TENANT' ? Effect.succeed({ kind: 'TENANT' } as const) : decodeStorefront(target.storefrontAppId);

const readOwner = Effect.fnUntraced(function* readOwner(
  input: DiscoveryGovernanceAccess,
  read: 'search-configuration-current' | 'search-configuration-revisions',
  request: SearchConfigurationCurrentRequest | SearchConfigurationRevisionsRequest,
) {
  const authorization = yield* input
    .signBuyer(searchOwner, false)
    .pipe(Effect.mapError(() => new Error(`Discovery governance ${read}: authorization unavailable`)));
  const body = yield* HttpBody.json(request).pipe(
    Effect.mapError(() => new Error(`Discovery governance ${read}: body`)),
  );
  const response = yield* HttpClient.post(`${input.ownerBaseUrl(searchOwner)}/reads/${read}`, {
    body,
    headers: {
      authorization: Redacted.value(authorization),
      'x-correlation-id': randomUUID(),
      'x-ontos-composition-revision': input.compositionRevision,
    },
  }).pipe(Effect.mapError(() => new Error(`Discovery governance ${read}: transport failure`)));
  if (response.status !== 200) {
    return yield* Effect.fail(new Error(`Discovery governance ${read}: HTTP ${response.status}`));
  }
  return yield* response.json.pipe(Effect.mapError(() => new Error(`Discovery governance ${read}: unreadable`)));
});

/** The Tenant's draft version and active generation as the owner states them now, as a real client reads them. */
const readCounters = Effect.fnUntraced(function* readCounters(input: DiscoveryGovernanceAccess) {
  const raw = yield* readOwner(input, 'search-configuration-current', {
    languageTag: input.current.languageTag,
    target: { kind: 'STOREFRONT', storefrontAppId: input.current.storefrontAppId },
  });
  const view = yield* Schema.decodeUnknownEffect(ConfigurationViewSchema)(raw).pipe(
    Effect.mapError(() => new Error('Discovery governance search-configuration-current: invalid view')),
  );
  return { expectedDraftVersion: view.draftVersion, generation: view.generation };
});

const validateReady = Effect.fnUntraced(function* validateReady(
  input: DiscoveryGovernanceAccess,
  target: Target,
  revisionId: RecordId,
  generation: number,
) {
  const decoded = yield* decodeTarget(target);
  const action =
    decoded.kind === 'TENANT' ? 'validate-tenant-search-configuration' : 'validate-storefront-search-configuration';
  const validation =
    decoded.kind === 'TENANT'
      ? yield* runDiscoveryOwnerAction(
          action,
          ValidateSearchConfigurationResultSchema,
          executeValidateTenantSearchConfigurationWithAuthorization(
            { expectedGeneration: generation, revisionId, target: decoded },
            ...(yield* credentialsFor(input)(action)),
          ),
        )
      : yield* runDiscoveryOwnerAction(
          action,
          ValidateSearchConfigurationResultSchema,
          executeValidateStorefrontSearchConfigurationWithAuthorization(
            { expectedGeneration: generation, revisionId, target: decoded },
            ...(yield* credentialsFor(input)(action)),
          ),
        );
  if (
    validation.outcome !== 'READY' ||
    validation.observedGeneration !== generation ||
    validation.revisionId !== revisionId
  ) {
    return yield* Effect.fail(
      new Error(`Discovery governance ${action}: ${validation.outcome} ${validation.problems.join(',')}`),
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
const merchandisingDraft = 'save-storefront-search-merchandising-draft';

/**
 * Replace the storefront's merchandising rules in the Tenant's one draft, without validating or activating. No rules
 * remove the storefront's merchandising layer, which is how a draft returns to an active revision that has none.
 */
export const saveDiscoveryMerchandisingDraft = Effect.fn('Discovery.saveMerchandisingDraft')(function* saveDraft(
  input: DiscoveryGovernanceAccess & { readonly storefrontAppId: string },
  rules: typeof MerchandisingRulesSchema.Encoded,
) {
  const target = yield* decodeStorefront(input.storefrontAppId);
  const counters = yield* readCounters(input);
  const decoded = yield* Schema.decodeUnknownEffect(MerchandisingRulesSchema)(rules).pipe(
    Effect.mapError(() => new Error('Discovery governance: invalid merchandising rules')),
  );
  const saved = yield* runDiscoveryOwnerAction(
    merchandisingDraft,
    SaveSearchMerchandisingDraftResultSchema,
    executeSaveStorefrontSearchMerchandisingDraftWithAuthorization(
      { expectedDraftVersion: counters.expectedDraftVersion, rules: decoded, target },
      ...(yield* credentialsFor(input)(merchandisingDraft)),
    ),
  );
  if (saved.draftVersion !== counters.expectedDraftVersion + 1) {
    return yield* unexpected(merchandisingDraft);
  }
  return { counters, saved, target };
});

/**
 * Replace the storefront's lexicon layer in the Tenant's one draft, without validating or activating. This returns
 * the draft to a historical revision's lexicon, for example the synonym-add revision a rollback activated.
 */
export const saveDiscoveryLexiconDraft = Effect.fn('Discovery.saveLexiconDraft')(function* saveLexicon(
  input: DiscoveryGovernanceAccess & { readonly storefrontAppId: string },
  changes: typeof LexiconChangesSchema.Encoded,
) {
  const action = 'save-storefront-search-lexicon-draft';
  const target = yield* decodeStorefront(input.storefrontAppId);
  const counters = yield* readCounters(input);
  const decoded = yield* Schema.decodeUnknownEffect(LexiconChangesSchema)(changes).pipe(
    Effect.mapError(() => new Error('Discovery governance: invalid lexicon changes')),
  );
  const saved = yield* runDiscoveryOwnerAction(
    action,
    SaveSearchLexiconDraftResultSchema,
    executeSaveStorefrontSearchLexiconDraftWithAuthorization(
      { changes: decoded, expectedDraftVersion: counters.expectedDraftVersion, target },
      ...(yield* credentialsFor(input)(action)),
    ),
  );
  if (saved.draftVersion !== counters.expectedDraftVersion + 1) {
    return yield* unexpected(action);
  }
  return { counters, saved, target };
});

export const activateDiscoveryMerchandising = Effect.fn('Discovery.activateMerchandising')(function* merchandising(
  input: DiscoveryGovernanceAccess & { readonly storefrontAppId: string },
  rules: typeof MerchandisingRulesSchema.Encoded,
) {
  const action = merchandisingDraft;
  const { counters, saved, target } = yield* saveDiscoveryMerchandisingDraft(input, rules);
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
) {
  const decoded = yield* decodeTarget(target);
  const action =
    decoded.kind === 'TENANT' ? 'save-tenant-search-configuration-draft' : 'save-storefront-search-configuration-draft';
  const counters = yield* readCounters(input);
  const layer = yield* Schema.decodeUnknownEffect(SearchOptionsPatchSchema)(patch).pipe(
    Effect.mapError(() => new Error('Discovery governance: invalid options')),
  );
  const saved =
    decoded.kind === 'TENANT'
      ? yield* runDiscoveryOwnerAction(
          action,
          SaveSearchConfigurationDraftResultSchema,
          executeSaveTenantSearchConfigurationDraftWithAuthorization(
            {
              expectedDraftVersion: counters.expectedDraftVersion,
              options: [{ kind: 'TENANT', options: layer }],
              target: decoded,
            },
            ...(yield* credentialsFor(input)(action)),
          ),
        )
      : yield* runDiscoveryOwnerAction(
          action,
          SaveSearchConfigurationDraftResultSchema,
          executeSaveStorefrontSearchConfigurationDraftWithAuthorization(
            {
              expectedDraftVersion: counters.expectedDraftVersion,
              options: [{ kind: 'STOREFRONT', options: layer, storefrontAppId: decoded.storefrontAppId }],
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
) {
  const target = { kind: 'STOREFRONT', storefrontAppId: input.storefrontAppId } as const;
  const { generation } = yield* readCounters(input);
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
    const raw = yield* readOwner(
      input,
      'search-configuration-revisions',
      cursor === undefined ? { limit: 100 } : { cursor, limit: 100 },
    );
    const decoded = yield* Schema.decodeUnknownEffect(ConfigurationRevisionsPageSchema)(raw).pipe(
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
