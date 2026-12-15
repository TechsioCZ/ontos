import { createHash, randomUUID } from 'node:crypto';

import {
  StorefrontApplicationIdSchema,
  StorefrontRegistryTenantIdSchema,
} from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { Effect, Redacted, Schema } from 'effect';

import { AttributeDefinitionRefSchema } from '../../../verticals/catalog/shared/resources/attribute-definition.ts';
import type { AttributeDefinitionRef } from '../../../verticals/catalog/shared/resources/attribute-definition.ts';
import { ActivateStorefrontSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { SaveSearchConfigurationDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { ValidateSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeSaveSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-search-configuration-draft-action-client.ts';
import { executeValidateSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/validate-search-configuration-action-client.ts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { expectDiscoveryBlockedActivation, runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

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
    readonly revisionId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
    readonly validationId: string;
  }
>();

export const isDiscoveryActivationFor = (proof: DiscoveryConfigurationProof, groupsProof: DiscoveryGroupsProof) => {
  const receipt = receipts.get(proof);
  return receipt !== undefined && receipt.groupsProof === groupsProof;
};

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

const validate = 'validate-search-configuration';
const productsOnly = {
  autocompleteLimits: { categories: 0, content: 0, products: 1 },
  fullSearch: { categories: false, content: false },
  priceAvailabilityPolicy: 'PRODUCT_LEVEL',
  variantPolicy: 'BROAD_PRODUCT',
} as const;
const publish = 'activate-storefront-search-configuration';
const prepareDraft = Effect.fnUntraced(function* prepareDraft(
  input: DiscoveryConfigurationAccess,
  draft: { readonly generation: 0 } | { readonly definitionRef: AttributeDefinitionRef; readonly generation: 1 },
) {
  const { generation } = draft;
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
        expectedDraftVersion: generation,
        options: [
          {
            ...target,
            options:
              draft.generation === 0
                ? productsOnly
                : {
                    ...productsOnly,
                    fields: [
                      {
                        enabled: true,
                        key: { definitionRef: draft.definitionRef, kind: 'ATTRIBUTE' },
                        typo: false,
                        weightClass: 'C',
                      },
                    ],
                  },
          },
        ],
        target,
      },
      ...(yield* credentials(save)),
    ),
  );
  if (saved.draftVersion !== generation + 1) {
    return yield* unexpected(save);
  }
  const { revisionId } = saved;

  const validation = yield* runDiscoveryOwnerAction(
    validate,
    ValidateSearchConfigurationResultSchema,
    executeValidateSearchConfigurationWithAuthorization(
      { expectedGeneration: generation, revisionId, target },
      ...(yield* credentials(validate)),
    ),
  );
  if (validation.observedGeneration !== generation || validation.revisionId !== revisionId) {
    return yield* unexpected(validate);
  }
  const invoke = Effect.fnUntraced(function* invoke() {
    return yield* executeActivateStorefrontSearchConfigurationWithAuthorization(
      {
        expectedGeneration: generation,
        operation: { kind: 'ACTIVATE', revisionId, validationId: validation.validationId },
        storefrontAppId,
      },
      ...(yield* credentials(publish)),
    );
  });
  return { compositionRevision, invoke, revisionId, storefrontAppId, tenantId, validation };
});

export const activateDiscoveryProductsOnly = Effect.fn('Discovery.activateProductsOnly')(function* activate(
  input: DiscoveryConfigurationAccess,
) {
  const { compositionRevision, invoke, revisionId, storefrontAppId, tenantId, validation } = yield* prepareDraft(
    input,
    { generation: 0 },
  );
  if (validation.outcome !== 'READY') {
    return yield* unexpected(validate);
  }
  const activation = yield* runDiscoveryOwnerAction(
    publish,
    ActivateStorefrontSearchConfigurationResultSchema,
    invoke(),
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
  receipts.set(proof, {
    compositionRevision,
    groupsProof: input.groupsProof,
    revision,
    revisionId,
    storefrontAppId,
    tenantId,
    validationId: validation.validationId,
  });
  return proof;
});

const RefusedPolicyProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRefusedPolicyProof'));
export type DiscoveryRefusedPolicyProof = typeof RefusedPolicyProof.Type;
const refusals = new WeakMap<object, DiscoveryConfigurationProof>();

export const isDiscoveryRefusedPolicyProof = (
  proof: typeof Schema.Unknown.Type,
  configurationProof: DiscoveryConfigurationProof,
) =>
  Schema.is(RefusedPolicyProof)(proof) &&
  receipts.has(configurationProof) &&
  refusals.get(proof) === configurationProof;

export const rejectDiscoveryPrivatePolicy = Effect.fn('Discovery.rejectPrivatePolicy')(function* reject(
  input: DiscoveryConfigurationAccess & {
    readonly configurationProof: DiscoveryConfigurationProof;
    readonly definitionRef: AttributeDefinitionRef;
  },
) {
  const { configurationProof, definitionRef } = input;
  const active = receipts.get(configurationProof);
  if (
    !active ||
    active.tenantId !== input.tenantId ||
    active.storefrontAppId !== input.storefrontAppId ||
    active.groupsProof !== input.groupsProof ||
    active.compositionRevision !== input.compositionRevision ||
    !Schema.is(AttributeDefinitionRefSchema)(definitionRef) ||
    definitionRef.tenantId !== active.tenantId
  ) {
    return yield* unexpected('private policy prerequisites');
  }
  const { invoke, revisionId, validation } = yield* prepareDraft(input, { definitionRef, generation: 1 });
  if (
    revisionId === active.revisionId ||
    validation.validationId === active.validationId ||
    validation.outcome !== 'BLOCKED' ||
    validation.problems.length !== 2 ||
    validation.problems[0] !== 'CATALOG_USE_NOT_GRANTED' ||
    validation.problems[1] !== 'PROFILE_GENERATION_REQUIRED' ||
    validation.warnings.length !== 0
  ) {
    return yield* unexpected(validate);
  }
  yield* expectDiscoveryBlockedActivation(invoke());
  const proof = RefusedPolicyProof.make(Object.freeze({}));
  refusals.set(proof, configurationProof);
  return proof;
});
