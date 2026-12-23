import { createHash, randomUUID } from 'node:crypto';

import {
  StorefrontApplicationIdSchema,
  StorefrontRegistryTenantIdSchema,
} from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { Effect, Redacted, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import { AttributeDefinitionRefSchema } from '../../../verticals/catalog/shared/resources/attribute-definition.ts';
import type { AttributeDefinitionRef } from '../../../verticals/catalog/shared/resources/attribute-definition.ts';
import { ActivateStorefrontSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { SaveSearchConfigurationDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { SaveSearchLexiconDraftResultSchema } from '../../../verticals/commerce-search/shared/actions/save-search-lexicon-draft.ts';
import { ValidateSearchConfigurationResultSchema } from '../../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { LexiconChangesSchema } from '../../../verticals/commerce-search/shared/configuration/lexicon.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeSaveStorefrontSearchConfigurationDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-storefront-search-configuration-draft-action-client.ts';
import { executeSaveStorefrontSearchLexiconDraftWithAuthorization } from '../../../verticals/commerce-search/src/api/save-storefront-search-lexicon-draft-action-client.ts';
import { executeValidateStorefrontSearchConfigurationWithAuthorization } from '../../../verticals/commerce-search/src/api/validate-storefront-search-configuration-action-client.ts';
import { isDiscoveryPreviewProof, runDiscoveryPreview } from './commerce-search-discovery-preview.mts';
import type { DiscoveryPreviewAccess, DiscoveryPreviewProof } from './commerce-search-discovery-preview.mts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { expectDiscoveryBlockedActivation, runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

export interface DiscoveryConfigurationAccess {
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
type PreviewAccess = Omit<DiscoveryPreviewAccess, keyof ContentScope | 'revisionId' | 'ownerBaseUrl'>;
type Receipt = ContentScope &
  Prior & {
    readonly groupsProof: DiscoveryGroupsProof;
    readonly previewProof: DiscoveryPreviewProof | undefined;
    readonly revision: string;
  };
const receipts = new WeakMap<object, Receipt>();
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

/** Only the comparison made between READY validation and activation of this exact draft counts. */
export const discoveryPreviewRevision = (
  proof: DiscoveryConfigurationProof,
  groupsProof: DiscoveryGroupsProof,
  scope: Omit<Parameters<typeof isDiscoveryPreviewProof>[1], 'revisionId'>,
) => {
  const receipt = receipts.get(proof);
  return receipt?.groupsProof === groupsProof &&
    receipt.previewProof !== undefined &&
    isDiscoveryPreviewProof(receipt.previewProof, { ...scope, revisionId: receipt.revisionId })
    ? receipt.revision
    : null;
};

const unexpected = (action: string) => Effect.fail(new Error(`Discovery fixture ${action}: unexpected owner receipt`));

const discoveryLexiconRules = [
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
] as const;
const validate = 'validate-storefront-search-configuration';
const metricOptions = {
  allowedSorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC', 'PRICE_ASC', 'PRICE_DESC'],
  facetSelections: [{ enabled: true, key: { kind: 'PRICE' } }],
} as const;
// The one explicit PRODUCT_LEVEL row: the alternative price/availability policy validates and serves too.
const productsOnly = {
  autocompleteLimits: { categories: 0, content: 0, products: 1 },
  fullSearch: { categories: false, content: false },
  priceAvailabilityPolicy: 'PRODUCT_LEVEL',
  variantPolicy: 'BROAD_PRODUCT',
} as const;
// The shipped defaults, MATCHING_SELECTIONS included: the installed listing price serves them.
const lexicalDefaults = {
  autocompleteEnabled: true,
  autocompleteLimits: { categories: 2, content: 2, products: 5 },
  classWeights: { A: 1000, B: 400, C: 200, D: 100 },
  fullSearch: { categories: true, content: true, products: true },
  morphologyEnabled: true,
  priceAvailabilityPolicy: 'MATCHING_SELECTIONS',
  semanticEnabled: false,
  synonymsEnabled: true,
  tierOrder: ['exact_title', 'direct', 'morphology', 'synonym', 'typo', 'historical_code', 'semantic_only'],
  typoBudgets: { long: 2, medium: 1 },
  typoEnabled: true,
  variantPolicy: 'STRICT_COMPATIBILITY',
  wordPrefixEnabled: true,
} as const;
// A new Tenant starts on the current business defaults (v2), which search the Content title and the published Content
// text. With both off, the Content group must be off too.
const unmatchableContent = {
  fields: [
    { enabled: false, key: { kind: 'CONTENT_TITLE' } },
    { enabled: false, key: { kind: 'CONTENT_TEXT' } },
  ],
} as const;
export const discoveryRelevanceOrder = { ...productsOnly, defaultSort: 'RELEVANCE' } as const;
const policies = {
  afterHidden: discoveryRelevanceOrder,
  contentField: { ...unmatchableContent, autocompleteLimits: { content: 0 }, fullSearch: { content: false } },
  defaults: { ...lexicalDefaults, ...metricOptions },
  hiddenDefaults: lexicalDefaults,
  maximum: {
    ...lexicalDefaults,
    autocompleteLimits: { categories: 24, content: 24, products: 24 },
    classWeights: { A: 1000, B: 1000, C: 1000, D: 1000 },
    variantPolicy: 'BROAD_PRODUCT',
  },
  productsOnly: { ...productsOnly, ...metricOptions },
  relevanceOrder: discoveryRelevanceOrder,
  titleOrder: { ...productsOnly, defaultSort: 'TITLE_ASC' },
  unmatchableContent,
} as const;
export const discoveryMetricPolicies = { matching: policies.defaults, product: policies.productsOnly } as const;
const generations = {
  afterHidden: 6,
  contentField: 0,
  defaults: 1,
  hiddenDefaults: 5,
  maximum: 0,
  private: 3,
  productsOnly: 2,
  relevanceOrder: 4,
  titleOrder: 3,
  unmatchableContent: 0,
} as const;
interface Prior {
  readonly activationId: string;
  readonly optionsRevisionId: string;
  readonly revisionId: string;
  readonly validationId: string;
}
type ReadyDraft =
  | { readonly policy: 'contentField' | 'maximum'; readonly prior?: never }
  | { readonly policy: 'productsOnly'; readonly prior: Prior }
  | {
      readonly policy: 'defaults' | 'hiddenDefaults' | 'afterHidden' | 'titleOrder' | 'relevanceOrder';
      readonly prior: Prior;
    };
const publish = 'activate-storefront-search-configuration';
/** A fresh buyer authorization and idempotency key for every owner Action. */
const ownerCredentials = (input: ActivationAccess) =>
  Effect.fnUntraced(function* credentials(action: string) {
    const authorization = yield* input
      .signBuyer('commerce-search', false)
      .pipe(Effect.mapError(() => new Error(`Discovery fixture ${action}: buyer authorization unavailable`)));
    return [
      Redacted.value(authorization),
      randomUUID(),
      {
        baseUrl: input.ownerBaseUrl('commerce-search'),
        compositionRevision: input.compositionRevision,
        idempotencyKey: randomUUID(),
      },
    ] as const;
  });
const prepareDraft = Effect.fnUntraced(function* prepareDraft(
  input: ActivationAccess,
  draft:
    | ReadyDraft
    | { readonly policy: 'unmatchableContent'; readonly prior?: never }
    | { readonly definitionRef: AttributeDefinitionRef; readonly policy: 'private'; readonly prior: Prior },
) {
  const generation = generations[draft.policy];
  const tenantId = yield* Schema.decodeUnknownEffect(StorefrontRegistryTenantIdSchema)(input.tenantId);
  const storefrontAppId = yield* Schema.decodeUnknownEffect(StorefrontApplicationIdSchema)(input.storefrontAppId);
  const target = { kind: 'STOREFRONT', storefrontAppId } as const;
  const { compositionRevision } = input;
  const credentials = ownerCredentials(input);
  // The lexicon edit and the refused drafts advance the draft without advancing the generation.
  const expectedDraftVersion = {
    ...generations,
    afterHidden: 8,
    contentField: 1,
    hiddenDefaults: 7,
    private: 4,
    relevanceOrder: 6,
    titleOrder: 5,
  }[draft.policy];
  const save = 'save-storefront-search-configuration-draft';
  const saved = yield* runDiscoveryOwnerAction(
    save,
    SaveSearchConfigurationDraftResultSchema,
    executeSaveStorefrontSearchConfigurationDraftWithAuthorization(
      {
        expectedDraftVersion,
        options: [
          {
            ...target,
            options:
              draft.policy === 'private'
                ? {
                    ...productsOnly,
                    fields: [
                      {
                        enabled: true,
                        key: { definitionRef: draft.definitionRef, kind: 'ATTRIBUTE' },
                        typo: false,
                        weightClass: 'C',
                      },
                    ],
                  }
                : policies[draft.policy],
          },
        ],
        target,
      },
      ...(yield* credentials(save)),
    ),
  );
  if (
    saved.draftVersion !== expectedDraftVersion + 1 ||
    draft.prior?.revisionId === saved.revisionId ||
    draft.prior?.optionsRevisionId === saved.revisionId
  ) {
    return yield* unexpected(save);
  }
  let { revisionId } = saved;
  if (draft.policy === 'productsOnly') {
    const lexicon = 'save-storefront-search-lexicon-draft';
    const changes = yield* Schema.decodeUnknownEffect(LexiconChangesSchema)(discoveryLexiconRules);
    const edited = yield* runDiscoveryOwnerAction(
      lexicon,
      SaveSearchLexiconDraftResultSchema,
      executeSaveStorefrontSearchLexiconDraftWithAuthorization(
        { changes, expectedDraftVersion: saved.draftVersion, target },
        ...(yield* credentials(lexicon)),
      ),
    );
    if (
      edited.draftVersion !== saved.draftVersion + 1 ||
      edited.revisionId === draft.prior.revisionId ||
      edited.revisionId === saved.revisionId
    ) {
      return yield* unexpected(lexicon);
    }
    ({ revisionId } = edited);
  }

  const validation = yield* runDiscoveryOwnerAction(
    validate,
    ValidateSearchConfigurationResultSchema,
    executeValidateStorefrontSearchConfigurationWithAuthorization(
      { expectedGeneration: generation, revisionId, target },
      ...(yield* credentials(validate)),
    ),
  );
  if (
    validation.validationId === draft.prior?.validationId ||
    validation.observedGeneration !== generation ||
    validation.revisionId !== revisionId
  ) {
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

const prepareReady = Effect.fnUntraced(function* prepareReady(input: ActivationAccess, draft: ReadyDraft) {
  const prepared = yield* prepareDraft(input, draft);
  if (prepared.validation.outcome !== 'READY') {
    return yield* unexpected(validate);
  }
  return { ...prepared, draft };
});

const publishReady = Effect.fnUntraced(function* publishReady(
  {
    compositionRevision,
    draft,
    invoke,
    optionsRevisionId,
    revisionId,
    storefrontAppId,
    tenantId,
    validation,
  }: Effect.Success<ReturnType<typeof prepareReady>>,
  previewProof?: DiscoveryPreviewProof,
) {
  const activation = yield* runDiscoveryOwnerAction(
    publish,
    ActivateStorefrontSearchConfigurationResultSchema,
    invoke(),
  );
  if (
    activation.activationId === draft.prior?.activationId ||
    activation.generation !== generations[draft.policy] + 1 ||
    activation.revisionId !== revisionId
  ) {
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
    activationId: activation.activationId,
    compositionRevision,
    optionsRevisionId,
    previewProof,
    revision,
    revisionId,
    storefrontAppId,
    tenantId,
    validationId: validation.validationId,
  };
});

const activateReady = (input: ActivationAccess, draft: Exclude<ReadyDraft, { readonly policy: 'productsOnly' }>) =>
  prepareReady(input, draft).pipe(Effect.flatMap((ready) => publishReady(ready)));

export const activateDiscoveryContentField = Effect.fn('Discovery.activateContentField')(function* activateContent(
  input: ActivationAccess,
) {
  // Content title and text off with the Content group still on could only ever answer empty: validation must refuse it.
  const refused = yield* prepareDraft(input, { policy: 'unmatchableContent' });
  if (
    refused.validation.outcome !== 'BLOCKED' ||
    refused.validation.problems.length !== 1 ||
    refused.validation.problems[0] !== 'UNMATCHABLE_GROUP' ||
    refused.validation.warnings.length !== 0
  ) {
    return yield* unexpected(validate);
  }
  yield* expectDiscoveryBlockedActivation(refused.invoke());
  const { compositionRevision, revision, storefrontAppId, tenantId } = yield* activateReady(input, {
    policy: 'contentField',
  });
  const proof = ContentActivation.make(Object.freeze({}));
  contentReceipts.set(proof, { compositionRevision, revision, storefrontAppId, tenantId });
  return proof;
});

const Maximum = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryMaximumActivation'));
const Restored = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRestoredActivation'));
export type DiscoveryMaximumActivation = typeof Maximum.Type;
export type DiscoveryRestoredActivation = typeof Restored.Type;
const maxima = new WeakMap<object, Receipt>();
const restorations = new WeakMap<object, Receipt & { readonly maximumProof: DiscoveryMaximumActivation }>();
const matches = (receipt: Receipt, groupsProof: DiscoveryGroupsProof, scope: ContentScope) =>
  receipt.groupsProof === groupsProof &&
  receipt.tenantId === scope.tenantId &&
  receipt.storefrontAppId === scope.storefrontAppId &&
  receipt.compositionRevision === scope.compositionRevision;

export const discoveryMaximumRevision = (
  maximumProof: typeof Schema.Unknown.Type,
  restoredProof: typeof Schema.Unknown.Type,
  groupsProof: DiscoveryGroupsProof,
  scope: ContentScope,
): string | null => {
  const maximum = Schema.is(Maximum)(maximumProof) ? maxima.get(maximumProof) : undefined;
  const restored = Schema.is(Restored)(restoredProof) ? restorations.get(restoredProof) : undefined;
  if (
    !maximum ||
    !restored ||
    restored.maximumProof !== maximumProof ||
    !matches(maximum, groupsProof, scope) ||
    !matches(restored, groupsProof, scope)
  ) {
    return null;
  }
  return createHash('sha256').update(maximum.revision).update(restored.revision).digest('hex');
};

export const activateDiscoveryMaximum = Effect.fn('Discovery.activateMaximum')(function* activateMaximum(
  input: DiscoveryConfigurationAccess,
) {
  const receipt = yield* activateReady(input, { policy: 'maximum' });
  const proof = Maximum.make(Object.freeze({}));
  maxima.set(proof, { ...receipt, groupsProof: input.groupsProof });
  return proof;
});

export const restoreDiscoveryDefaults = Effect.fn('Discovery.restoreDefaults')(function* restoreDefaults(
  input: DiscoveryConfigurationAccess & { readonly maximumProof: DiscoveryMaximumActivation },
) {
  const prior = maxima.get(input.maximumProof);
  if (!prior || !matches(prior, input.groupsProof, input)) {
    return yield* unexpected('restoration prerequisites');
  }
  const receipt = yield* activateReady(input, { policy: 'defaults', prior });
  const proof = Restored.make(Object.freeze({}));
  restorations.set(proof, { ...receipt, groupsProof: input.groupsProof, maximumProof: input.maximumProof });
  return proof;
});

export const activateDiscoveryProductsOnly = Effect.fn('Discovery.activateProductsOnly')(function* activate(
  input: DiscoveryConfigurationAccess & {
    readonly preview: PreviewAccess;
    readonly restoredProof: DiscoveryRestoredActivation;
  },
) {
  const prior = restorations.get(input.restoredProof);
  if (!prior || !matches(prior, input.groupsProof, input)) {
    return yield* unexpected('products-only prerequisites');
  }
  const ready = yield* prepareReady(input, { policy: 'productsOnly', prior });
  const preview = yield* runDiscoveryPreview({
    ...input.preview,
    compositionRevision: ready.compositionRevision,
    ownerBaseUrl: input.ownerBaseUrl,
    revisionId: ready.revisionId,
    storefrontAppId: ready.storefrontAppId,
    tenantId: ready.tenantId,
  });
  const receipt = yield* publishReady(ready, preview);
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
    policy: 'private',
    prior: active,
  });
  if (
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

export const observeDiscoveryTitleOrder = Effect.fn('Discovery.observeTitleOrder')(function* observeTitleOrder(
  input: DiscoveryConfigurationAccess & {
    readonly configurationProof: DiscoveryConfigurationProof;
    readonly refusedPolicyProof: DiscoveryRefusedPolicyProof;
  },
  observe: Effect.Effect<void, Error, HttpClient.HttpClient>,
) {
  const prior = receipts.get(input.configurationProof);
  if (
    !prior ||
    !matches(prior, input.groupsProof, input) ||
    !isDiscoveryRefusedPolicyProof(input.refusedPolicyProof, input.configurationProof)
  ) {
    return yield* unexpected('ranking policy prerequisites');
  }
  const title = yield* activateReady(input, { policy: 'titleOrder', prior });
  const result = yield* Effect.result(observe);
  const restored = yield* activateReady(input, { policy: 'relevanceOrder', prior: title });
  yield* Effect.fromResult(result);
  const restoredConfigurationProof = ConfigurationProof.make(Object.freeze({}));
  receipts.set(restoredConfigurationProof, { ...restored, groupsProof: input.groupsProof });
  return {
    activationRevision: () => createHash('sha256').update(title.revision).update(restored.revision).digest('hex'),
    restoredConfigurationProof,
  };
});

// The earlier defaults include metric sorts and a price facet. The hidden cursor pair needs shipped listing defaults.
export const observeDiscoveryHiddenDefaults = Effect.fnUntraced(function* observeHiddenDefaults<A, E, R>(
  input: DiscoveryConfigurationAccess,
  configurationProof: DiscoveryConfigurationProof,
  observe: Effect.Effect<A, E, R>,
) {
  const prior = receipts.get(configurationProof);
  if (!prior || !matches(prior, input.groupsProof, input)) {
    return yield* unexpected('hidden policy prerequisites');
  }
  const defaults = yield* activateReady(input, { policy: 'hiddenDefaults', prior });
  const observation = yield* observe;
  const restored = yield* activateReady(input, { policy: 'afterHidden', prior: defaults });
  return { hiddenRevision: defaults.revision, observation, restoredRevision: restored.revision };
});

/** A Czech synonym that only the retirement scenario uses: its alias matches nothing directly. */
export const discoveryRetiredSynonym = Object.freeze({
  alias: 'vulkan',
  ruleId: 'discovery-cs-retired',
  target: 'kameninova',
});
const retiredRule = {
  kind: 'ADD',
  rule: {
    from: discoveryRetiredSynonym.alias,
    kind: 'ONE_WAY',
    languageTag: 'cs-CZ',
    revision: '1',
    ruleId: discoveryRetiredSynonym.ruleId,
    to: [discoveryRetiredSynonym.target],
  },
} as const;
// Both steps follow the post-hidden relevance order (draft 9, generation 7). Saving the lexicon replaces the
// storefront layer, so it repeats every rule. Only the defining layer may retire a rule, and it keeps the ADD.
const lexiconSteps = {
  add: { changes: [...discoveryLexiconRules, retiredRule], expectedDraftVersion: 9, generation: 7 },
  retire: {
    changes: [...discoveryLexiconRules, retiredRule, { kind: 'RETIRE', ruleId: discoveryRetiredSynonym.ruleId }],
    expectedDraftVersion: 10,
    generation: 8,
  },
} as const;
/** The storefront lexicon layer saved by the synonym-add step, including the potentially retired rule's ADD. */
export const discoveryLexiconAddChanges = lexiconSteps.add.changes;

/** Save, validate READY and activate one lexicon step for the storefront, with no options change. */
export const activateDiscoveryLexicon = Effect.fn('Discovery.activateLexicon')(function* activateLexicon(
  input: ActivationAccess,
  step: keyof typeof lexiconSteps,
) {
  const { changes: raw, expectedDraftVersion, generation } = lexiconSteps[step];
  const storefrontAppId = yield* Schema.decodeUnknownEffect(StorefrontApplicationIdSchema)(input.storefrontAppId);
  const target = { kind: 'STOREFRONT', storefrontAppId } as const;
  const credentials = ownerCredentials(input);
  const lexicon = 'save-storefront-search-lexicon-draft';
  const changes = yield* Schema.decodeUnknownEffect(LexiconChangesSchema)(raw);
  const edited = yield* runDiscoveryOwnerAction(
    lexicon,
    SaveSearchLexiconDraftResultSchema,
    executeSaveStorefrontSearchLexiconDraftWithAuthorization(
      { changes, expectedDraftVersion, target },
      ...(yield* credentials(lexicon)),
    ),
  );
  if (edited.draftVersion !== expectedDraftVersion + 1) {
    return yield* unexpected(lexicon);
  }
  const { revisionId } = edited;
  const validation = yield* runDiscoveryOwnerAction(
    validate,
    ValidateSearchConfigurationResultSchema,
    executeValidateStorefrontSearchConfigurationWithAuthorization(
      { expectedGeneration: generation, revisionId, target },
      ...(yield* credentials(validate)),
    ),
  );
  if (
    validation.outcome !== 'READY' ||
    validation.observedGeneration !== generation ||
    validation.revisionId !== revisionId
  ) {
    return yield* unexpected(validate);
  }
  const activation = yield* runDiscoveryOwnerAction(
    publish,
    ActivateStorefrontSearchConfigurationResultSchema,
    executeActivateStorefrontSearchConfigurationWithAuthorization(
      {
        expectedGeneration: generation,
        operation: { kind: 'ACTIVATE', revisionId, validationId: validation.validationId },
        storefrontAppId,
      },
      ...(yield* credentials(publish)),
    ),
  );
  if (activation.generation !== generation + 1 || activation.revisionId !== revisionId) {
    return yield* unexpected(publish);
  }
  // The retirement is the activation a later rollback returns to.
  return { activationId: activation.activationId, generation: activation.generation, revisionId };
});
