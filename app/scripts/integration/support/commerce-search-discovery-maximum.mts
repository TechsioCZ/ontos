import { isDeepStrictEqual } from 'node:util';
import { Effect, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import {
  activateDiscoveryMaximum,
  discoveryMaximumRevision,
  restoreDiscoveryDefaults,
} from './commerce-search-discovery-configuration.mts';
import type {
  DiscoveryConfigurationAccess,
  DiscoveryMaximumActivation,
} from './commerce-search-discovery-configuration.mts';
import { isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { observeDiscoveryPolicyBounds, policyBoundsExchangeCount } from './commerce-search-discovery-policy-bounds.mts';
import {
  discoveryQuestionCaseCount,
  isDiscoveryDualMatchProof,
  isDiscoveryQuestionScope,
  isDiscoveryRelevanceProof,
  isDiscoverySubtreeProof,
} from './commerce-search-discovery-questions.mts';
import type { DiscoveryQuestionsProof } from './commerce-search-discovery-questions.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Basis extends Pick<
  Parameters<typeof observeDiscoveryPolicyBounds>[0],
  'axis' | 'catalog' | 'limitProductIds' | 'maximumProductIds' | 'rankingProductIds' | 'projectionRevision'
> {
  readonly browseCategory: string;
  readonly browseChild: string;
  readonly composition: { readonly revision: string };
  readonly dualVariantId: string;
  readonly groupsProof: DiscoveryConfigurationAccess['groupsProof'];
  readonly gtinVariantId: string;
  readonly questionsProof: DiscoveryQuestionsProof;
  readonly tenants: DiscoveryTenantPair;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryMaximumPolicyProof'));
export type DiscoveryMaximumPolicyProof = typeof Proof.Type;
const receipts = new WeakMap<
  object,
  Pick<Basis, 'axis' | 'catalog' | 'groupsProof' | 'maximumProductIds' | 'rankingProductIds' | 'questionsProof'> & {
    readonly compositionRevision: string;
    readonly draftRevisionId: string;
    readonly first: DiscoveryTenantPair['first'];
    readonly revision: string;
  }
>();
const verified = (
  input: Basis,
  proof: DiscoveryQuestionsProof,
  draftRevisionId: string,
  maximumProof?: DiscoveryMaximumActivation,
) => {
  const { axis, browseCategory, browseChild, catalog, gtinVariantId, limitProductIds, projectionRevision } = input;
  const [, dual] = limitProductIds;
  return (
    dual !== undefined &&
    isDiscoveryQuestionScope(
      proof,
      { ...input.tenants.first, compositionRevision: input.composition.revision, draftRevisionId },
      maximumProof,
    ) &&
    isDiscoveryRelevanceProof(proof, catalog, projectionRevision, limitProductIds, axis.redVariantId, gtinVariantId) &&
    isDiscoveryDualMatchProof(proof, catalog, projectionRevision, dual, input.dualVariantId) &&
    isDiscoverySubtreeProof(proof, catalog, projectionRevision, browseCategory, browseChild, limitProductIds)
  );
};
export const discoveryMaximumPolicyRevision = (proof: typeof Schema.Unknown.Type, input: Basis) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return saved !== undefined &&
    saved.catalog === input.catalog &&
    isDeepStrictEqual(saved.axis, input.axis) &&
    isDeepStrictEqual(saved.maximumProductIds, input.maximumProductIds) &&
    isDeepStrictEqual(saved.rankingProductIds, input.rankingProductIds) &&
    saved.groupsProof === input.groupsProof &&
    saved.questionsProof === input.questionsProof &&
    saved.compositionRevision === input.composition.revision &&
    isDeepStrictEqual(saved.first, input.tenants.first) &&
    verified(input, input.questionsProof, saved.draftRevisionId)
    ? saved.revision
    : null;
};
// Identical code, browse and negative questions at defaults and maximum, plus the bounds probes at each transition.
export const maximumPolicyCaseCount = 2 * (discoveryQuestionCaseCount + 6) + 3 * policyBoundsExchangeCount;
const invalid = () => Effect.fail(new Error('D24 maximum policy: inconsistent publication, questions or activation'));
export const verifyDiscoveryMaximum = Effect.fn('Discovery.verifyMaximum')(function* verify(
  input: Basis &
    Parameters<typeof observeDiscoveryPolicyBounds>[0] & {
      readonly configuration: DiscoveryConfigurationAccess;
      readonly repeatQuestions: (
        maximumProof: DiscoveryMaximumActivation,
      ) => Effect.Effect<DiscoveryQuestionsProof, unknown, HttpClient.HttpClient>;
    },
) {
  const { catalog, configuration, groupsProof, projectionRevision, questionsProof } = input;
  const { draftRevisionId } = input.content;
  const first = structuredClone(input.tenants.first);
  const compositionRevision = input.composition.revision;
  if (
    configuration.groupsProof !== groupsProof ||
    configuration.tenantId !== first.tenantId ||
    configuration.storefrontAppId !== first.storefrontAppId ||
    configuration.compositionRevision !== compositionRevision ||
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision) ||
    !verified(input, questionsProof, draftRevisionId)
  ) {
    return yield* invalid();
  }
  yield* observeDiscoveryPolicyBounds(input, 'default');
  const maximumProof = yield* activateDiscoveryMaximum(configuration);
  const repeated = yield* input.repeatQuestions(maximumProof);
  if (repeated === questionsProof || !verified(input, repeated, draftRevisionId, maximumProof)) {
    return yield* invalid();
  }
  yield* observeDiscoveryPolicyBounds(input, 'maximum');
  const restoredProof = yield* restoreDiscoveryDefaults({ ...configuration, maximumProof });
  const revision = discoveryMaximumRevision(maximumProof, restoredProof, groupsProof, {
    ...first,
    compositionRevision,
  });
  if (revision === null) {
    return yield* invalid();
  }
  yield* observeDiscoveryPolicyBounds(input, 'default');
  const maximumPolicyProof = Proof.make(Object.freeze({}));
  receipts.set(maximumPolicyProof, {
    axis: { ...input.axis },
    catalog,
    compositionRevision,
    draftRevisionId,
    first,
    groupsProof,
    maximumProductIds: [...input.maximumProductIds],
    questionsProof,
    rankingProductIds: [...input.rankingProductIds],
    revision,
  });
  return { maximumPolicyProof, restoredProof };
});
