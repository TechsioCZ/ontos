import { isDeepStrictEqual } from 'node:util';
import { Effect, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import {
  activateDiscoveryMaximum,
  discoveryMaximumRevision,
  restoreDiscoveryDefaults,
} from './commerce-search-discovery-configuration.mts';
import type { DiscoveryConfigurationAccess } from './commerce-search-discovery-configuration.mts';
import { isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { observeDiscoveryPolicyBounds } from './commerce-search-discovery-policy-bounds.mts';
import {
  discoveryQuestionCaseCount,
  isDiscoveryDualMatchProof,
  isDiscoveryRelevanceProof,
  isDiscoverySubtreeProof,
} from './commerce-search-discovery-questions.mts';
import type { DiscoveryQuestionsProof } from './commerce-search-discovery-questions.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Basis extends Pick<
  Parameters<typeof observeDiscoveryPolicyBounds>[0],
  'catalog' | 'limitProductIds' | 'projectionRevision'
> {
  readonly axis: { readonly redVariantId: string };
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
  Pick<Basis, 'catalog' | 'groupsProof' | 'questionsProof'> & {
    readonly compositionRevision: string;
    readonly first: DiscoveryTenantPair['first'];
    readonly revision: string;
  }
>();
const verified = (input: Basis, proof: DiscoveryQuestionsProof) => {
  const { axis, browseCategory, browseChild, catalog, gtinVariantId, limitProductIds, projectionRevision } = input;
  const [, dual] = limitProductIds;
  return (
    dual !== undefined &&
    isDiscoveryRelevanceProof(proof, catalog, projectionRevision, limitProductIds, axis.redVariantId, gtinVariantId) &&
    isDiscoveryDualMatchProof(proof, catalog, projectionRevision, dual, input.dualVariantId) &&
    isDiscoverySubtreeProof(proof, catalog, projectionRevision, browseCategory, browseChild, limitProductIds)
  );
};
export const discoveryMaximumPolicyRevision = (proof: typeof Schema.Unknown.Type, input: Basis) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.groupsProof === input.groupsProof &&
    saved.questionsProof === input.questionsProof &&
    saved.compositionRevision === input.composition.revision &&
    isDeepStrictEqual(saved.first, input.tenants.first) &&
    verified(input, input.questionsProof)
    ? saved.revision
    : null;
};
// Identical code, browse and negative questions at defaults and maximum, plus four bounds probes at each transition.
export const maximumPolicyCaseCount = 2 * discoveryQuestionCaseCount + 3 * 4;
const invalid = () => Effect.fail(new Error('D24 maximum policy: inconsistent publication, questions or activation'));
export const verifyDiscoveryMaximum = Effect.fn('Discovery.verifyMaximum')(function* verify(
  input: Basis &
    Parameters<typeof observeDiscoveryPolicyBounds>[0] & {
      readonly configuration: DiscoveryConfigurationAccess;
      readonly repeatQuestions: Effect.Effect<DiscoveryQuestionsProof, unknown, HttpClient.HttpClient>;
    },
) {
  const { catalog, configuration, groupsProof, projectionRevision, questionsProof } = input;
  const first = structuredClone(input.tenants.first);
  const compositionRevision = input.composition.revision;
  if (
    configuration.groupsProof !== groupsProof ||
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision) ||
    !verified(input, questionsProof)
  ) {
    return yield* invalid();
  }
  yield* observeDiscoveryPolicyBounds(input, 'default');
  const maximumProof = yield* activateDiscoveryMaximum(configuration);
  const repeated = yield* input.repeatQuestions;
  if (repeated === questionsProof || !verified(input, repeated)) {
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
  receipts.set(maximumPolicyProof, { catalog, compositionRevision, first, groupsProof, questionsProof, revision });
  return { maximumPolicyProof, restoredProof };
});
