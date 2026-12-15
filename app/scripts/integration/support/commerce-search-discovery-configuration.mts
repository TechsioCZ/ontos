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
import { SaveSearchLexiconDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-lexicon-draft.ts';
import { ValidateSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { LexiconChangesSchema } from '../../../verticals/commerce-search/shared/configuration/lexicon.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeSaveSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-search-configuration-draft-action-client.ts';
import { executeSaveSearchLexiconDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-search-lexicon-draft-action-client.ts';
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

type ActivationAccess = Omit<DiscoveryConfigurationAccess, 'groupsProof'>;
type ContentScope = Pick<ActivationAccess, 'tenantId' | 'storefrontAppId' | 'compositionRevision'>;
const ContentActivation = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryContentFieldActivation'));
export type DiscoveryContentFieldActivation = typeof ContentActivation.Type;
const contentReceipts = new WeakMap<object, ContentScope & { readonly revision: string }>();

export const discoveryContentFieldRevision = (
  proof: typeof Schema.Unknown.Type,
  scope: ContentScope,
): string | null => {
  const receipt = Schema.is(ContentActivation)(proof) ? contentReceipts.get(proof) : undefined;
  return receipt !== undefined &&
    receipt.tenantId === scope.tenantId &&
    receipt.storefrontAppId === scope.storefrontAppId &&
    receipt.compositionRevision === scope.compositionRevision
    ? receipt.revision
    : null;
};

const ConfigurationProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryConfigurationProof'));
export type DiscoveryConfigurationProof = typeof ConfigurationProof.Type;
const receipts = new WeakMap<
  object,
  {
    readonly compositionRevision: string;
    readonly groupsProof: DiscoveryGroupsProof;
    readonly optionsRevisionId: string;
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

export const isDiscoveryStorefrontActivation = (
  proof: DiscoveryConfigurationProof,
  scope: Pick<DiscoveryConfigurationAccess, 'tenantId' | 'storefrontAppId'>,
) => {
  const receipt = receipts.get(proof);
  return (
    receipt !== undefined && receipt.tenantId === scope.tenantId && receipt.storefrontAppId === scope.storefrontAppId
  );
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
const initialOptions = {
  contentField: { fields: [{ enabled: false, key: { kind: 'CONTENT_TITLE' } }] },
  productsOnly,
} as const;
const publish = 'activate-storefront-search-configuration';
const prepareDraft = Effect.fnUntraced(function* prepareDraft(
  input: ActivationAccess,
  draft:
    | { readonly generation: 0; readonly policy: keyof typeof initialOptions }
    | {
        readonly definitionRef: AttributeDefinitionRef;
        readonly generation: 1;
        readonly priorRevisions: readonly string[];
      },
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
  const expectedDraftVersion = generation === 0 ? 0 : 2;
  const save = 'save-search-configuration-draft';
  const saved = yield* runDiscoveryOwnerAction(
    save,
    SaveSearchConfigurationDraftResultSchema,
    executeSaveSearchConfigurationDraftWithAuthorization(
      {
        expectedDraftVersion,
        options: [
          {
            ...target,
            options:
              draft.generation === 0
                ? initialOptions[draft.policy]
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
  if (
    saved.draftVersion !== expectedDraftVersion + 1 ||
    (draft.generation === 1 && draft.priorRevisions.includes(saved.revisionId))
  ) {
    return yield* unexpected(save);
  }
  let { revisionId } = saved;
  if (draft.generation === 0 && draft.policy === 'productsOnly') {
    const lexicon = 'save-search-lexicon-draft';
    const changes = yield* Schema.decodeUnknownEffect(LexiconChangesSchema)([
      {
        kind: 'ADD',
        rule: {
          from: 'TV',
          kind: 'ONE_WAY',
          languageTag: 'cs-CZ',
          revision: '1',
          ruleId: 'discovery-cs-screen',
          to: ['televizor'],
        },
      },
      {
        kind: 'ADD',
        rule: {
          from: 'golden',
          kind: 'ONE_WAY',
          languageTag: 'en-US',
          revision: '1',
          ruleId: 'discovery-en-gold',
          to: ['yellow'],
        },
      },
      {
        kind: 'ADD',
        rule: {
          from: 'stolu',
          kind: 'ONE_WAY',
          languageTag: 'cs-CZ',
          revision: '1',
          ruleId: 'discovery-cs-board',
          to: ['desky'],
        },
      },
    ]);
    const edited = yield* runDiscoveryOwnerAction(
      lexicon,
      SaveSearchLexiconDraftResultSchema,
      executeSaveSearchLexiconDraftWithAuthorization(
        { changes, expectedDraftVersion: saved.draftVersion, target },
        ...(yield* credentials(lexicon)),
      ),
    );
    if (edited.draftVersion !== 2 || edited.revisionId === saved.revisionId) {
      return yield* unexpected(lexicon);
    }
    ({ revisionId } = edited);
  }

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
  return {
    compositionRevision,
    invoke,
    optionsRevisionId: saved.revisionId,
    revisionId,
    storefrontAppId,
    tenantId,
    validation,
  };
});

const activateInitial = Effect.fnUntraced(function* activateInitial(
  input: ActivationAccess,
  policy: keyof typeof initialOptions,
) {
  const { compositionRevision, invoke, optionsRevisionId, revisionId, storefrontAppId, tenantId, validation } =
    yield* prepareDraft(input, { generation: 0, policy });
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
  return {
    compositionRevision,
    optionsRevisionId,
    revision,
    revisionId,
    storefrontAppId,
    tenantId,
    validationId: validation.validationId,
  };
});

export const activateDiscoveryContentField = Effect.fn('Discovery.activateContentField')(function* activateContent(
  input: ActivationAccess,
) {
  const { compositionRevision, revision, storefrontAppId, tenantId } = yield* activateInitial(input, 'contentField');
  const proof = ContentActivation.make(Object.freeze({}));
  contentReceipts.set(proof, { compositionRevision, revision, storefrontAppId, tenantId });
  return proof;
});

export const activateDiscoveryProductsOnly = Effect.fn('Discovery.activateProductsOnly')(function* activate(
  input: DiscoveryConfigurationAccess,
) {
  const receipt = yield* activateInitial(input, 'productsOnly');
  const proof = ConfigurationProof.make(Object.freeze({}));
  receipts.set(proof, { ...receipt, groupsProof: input.groupsProof });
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
  const { invoke, validation } = yield* prepareDraft(input, {
    definitionRef,
    generation: 1,
    priorRevisions: [active.optionsRevisionId, active.revisionId],
  });
  if (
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
