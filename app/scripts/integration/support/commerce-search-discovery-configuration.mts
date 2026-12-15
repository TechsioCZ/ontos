import { createHash, randomUUID } from 'node:crypto';

import {
  StorefrontApplicationIdSchema,
  StorefrontRegistryTenantIdSchema,
} from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { Effect, Redacted, Schema } from 'effect';

import { ActivateStorefrontSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { SaveSearchConfigurationDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { ValidateSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeSaveSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-search-configuration-draft-action-client.ts';
import { executeValidateSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/validate-search-configuration-action-client.ts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

interface DiscoveryConfigurationAccess {
  readonly compositionRevision: string;
  readonly groupsProof: DiscoveryGroupsProof;
  readonly ownerBaseUrl: (appId: 'commerce-search') => string | URL;
  readonly signBuyer: (audience: 'commerce-search', legalEntity: false) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const ConfigurationProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryConfigurationProof'));
export type DiscoveryConfigurationProof = typeof ConfigurationProof.Type;
const receipts = new WeakMap<
  object,
  {
    readonly compositionRevision: string;
    readonly groupsProof: DiscoveryGroupsProof;
    readonly revision: string;
  }
>();

/** A successful activation belongs to this deployment and to the preceding enabled-group observation. */
export const discoveryConfigurationRevision = (
  proof: typeof Schema.Unknown.Type,
  groupsProof: DiscoveryGroupsProof,
  compositionRevision: string,
) => {
  const receipt = Schema.is(ConfigurationProof)(proof) ? receipts.get(proof) : undefined;
  return receipt?.groupsProof === groupsProof && receipt.compositionRevision === compositionRevision
    ? receipt.revision
    : null;
};

const unexpected = (action: string) => Effect.fail(new Error(`Discovery fixture ${action}: unexpected owner receipt`));

export const activateDiscoveryProductsOnly = Effect.fn('Discovery.activateProductsOnly')(function* activate(
  input: DiscoveryConfigurationAccess,
) {
  const tenantId = yield* Schema.decodeUnknownEffect(StorefrontRegistryTenantIdSchema)(input.tenantId);
  const storefrontAppId = yield* Schema.decodeUnknownEffect(StorefrontApplicationIdSchema)(input.storefrontAppId);
  const target = { kind: 'STOREFRONT', storefrontAppId } as const;
  const baseUrl = input.ownerBaseUrl('commerce-search');
  const { compositionRevision } = input;
  const credentials = Effect.fnUntraced(function* credentials(action: string) {
    const authorization = yield* input
      .signBuyer('commerce-search', false)
      .pipe(Effect.mapError(() => new Error(`Discovery fixture ${action}: buyer authorization unavailable`)));
    return [
      Redacted.value(authorization),
      randomUUID(),
      { baseUrl, compositionRevision, idempotencyKey: randomUUID() },
    ] as const;
  });
  const save = 'save-search-configuration-draft';
  const saved = yield* runDiscoveryOwnerAction(
    save,
    SaveSearchConfigurationDraftResultSchema,
    executeSaveSearchConfigurationDraftWithAuthorization(
      {
        expectedDraftVersion: 0,
        options: [
          {
            ...target,
            options: {
              autocompleteLimits: { categories: 0, content: 0, products: 1 },
              fullSearch: { categories: false, content: false },
              priceAvailabilityPolicy: 'PRODUCT_LEVEL',
            },
          },
        ],
        target,
      },
      ...(yield* credentials(save)),
    ),
  );
  if (saved.draftVersion !== 1) {
    return yield* unexpected(save);
  }
  const { revisionId } = saved;
  const validate = 'validate-search-configuration';
  const validation = yield* runDiscoveryOwnerAction(
    validate,
    ValidateSearchConfigurationResultSchema,
    executeValidateSearchConfigurationWithAuthorization(
      { expectedGeneration: 0, revisionId, target },
      ...(yield* credentials(validate)),
    ),
  );
  if (validation.outcome !== 'READY' || validation.observedGeneration !== 0 || validation.revisionId !== revisionId) {
    return yield* unexpected(validate);
  }
  const publish = 'activate-storefront-search-configuration';
  const activation = yield* runDiscoveryOwnerAction(
    publish,
    ActivateStorefrontSearchConfigurationResultSchema,
    executeActivateStorefrontSearchConfigurationWithAuthorization(
      {
        expectedGeneration: 0,
        operation: { kind: 'ACTIVATE', revisionId, validationId: validation.validationId },
        storefrontAppId,
      },
      ...(yield* credentials(publish)),
    ),
  );
  if (activation.generation !== 1 || activation.revisionId !== revisionId) {
    return yield* unexpected(publish);
  }
  const proof = ConfigurationProof.make(Object.freeze({}));
  // Pin the activated setting without putting owner IDs or a raw receipt in an acceptance artifact.
  const revision = createHash('sha256')
    .update(
      [
        compositionRevision,
        tenantId,
        storefrontAppId,
        revisionId,
        validation.validationId,
        activation.activationId,
        activation.generation,
      ].join(':'),
    )
    .digest('hex');
  receipts.set(proof, { compositionRevision, groupsProof: input.groupsProof, revision });
  return proof;
});
