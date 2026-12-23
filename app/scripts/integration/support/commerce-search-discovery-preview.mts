import { SecureRandom } from 'effect/crypto';
import {
  Array as Arr,
  Cause,
  DateTime,
  Effect,
  Equivalence,
  MutableHashSet,
  Redacted,
  Result,
  Schema,
  Struct,
} from 'effect';
import { issueDelegatedGatewayContext } from '../../../packages/shared-contracts/src/gateway-context-api-key.ts';
import {
  GuestPreviewForbiddenProblemSchema,
  GuestPreviewResponseSchema,
} from '../../../packages/commerce-search-contracts/src/apis/guest-preview.ts';
import { StaffPreviewAuthorizeRequestSchema } from '../../../verticals/commerce-search/shared/apis/staff-preview-authorize.ts';
import { executeGuestPreviewWithAuthorization } from '../../../packages/commerce-search-contracts/src/api/guest-preview-client.ts';
import { executeStaffPreviewAuthorizeWithAuthorization } from '../../../verticals/commerce-search/src/api/staff-preview-authorize-client.ts';
import { discoveryDefaultGroupOrder, discoveryRankingCorpus } from './commerce-search-discovery-expected.mts';

const sameScope = Struct.makeEquivalence({
  compositionRevision: Equivalence.String,
  hiddenProductId: Equivalence.String,
  productId: Equivalence.String,
  rankingProductIds: Arr.makeEquivalence(Equivalence.String),
  revisionId: Equivalence.String,
  storefrontAppId: Equivalence.String,
  tenantId: Equivalence.String,
});
type Scope = Parameters<typeof sameScope>[0];
const sameResult = Schema.toEquivalence(GuestPreviewResponseSchema);
export interface DiscoveryPreviewAccess extends Scope {
  readonly bearer: Redacted.Redacted;
  readonly moduleApiKey: Redacted.Redacted;
  readonly ownerBaseUrl: (app: 'commerce-search') => string | URL;
  readonly shellBaseUrl: string;
  readonly signPreviewStaff: (correlation: string) => Effect.Effect<Redacted.Redacted, unknown>;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryPreviewProof'));
export type DiscoveryPreviewProof = typeof Proof.Type;
const receipts = new WeakMap<object, Scope>();
const snapshot = ({
  compositionRevision,
  hiddenProductId,
  productId,
  rankingProductIds,
  revisionId,
  storefrontAppId,
  tenantId,
}: Scope) => ({
  compositionRevision,
  hiddenProductId,
  productId,
  rankingProductIds: [...rankingProductIds],
  revisionId,
  storefrontAppId,
  tenantId,
});
export const isDiscoveryPreviewProof = (proof: typeof Schema.Unknown.Type, scope: Scope) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return saved !== undefined && sameScope(saved, scope);
};
const id = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const ids = Schema.Tuple([id, id, id, id, id, id]);
const failure = () => new Error('Discovery preview: governed comparison or replay refusal unavailable');
const title = (mechanism: string) => ({ field: 'PRODUCT_TITLE', kind: 'text', mechanism });

/** After the products-only lexicon edit, before activation: only the draft expands stolu to desky. */
export const runDiscoveryPreview = Effect.fnUntraced(
  function* preview(input: DiscoveryPreviewAccess) {
    const scope = snapshot(input);
    const {
      compositionRevision,
      hiddenProductId,
      productId,
      rankingProductIds,
      revisionId,
      storefrontAppId,
      tenantId,
    } = scope;
    if (
      !Schema.is(ids)(rankingProductIds) ||
      !Schema.is(id)(productId) ||
      !Schema.is(id)(hiddenProductId) ||
      Arr.dedupe([...rankingProductIds, productId, hiddenProductId]).length !== 8
    ) {
      return yield* Effect.fail(failure());
    }
    const [exact, a, b, morphology, synonym, typo] = rankingProductIds;
    const common = [exact, ...[a, b].toSorted(), morphology];
    const ref = (resourceId: string) => ({
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType: 'commerce.catalog.product',
      tenantId,
    });
    // Neither the active revision nor the draft configures a group order.
    const side = (ordered: readonly string[]) => ({
      groupOrder: discoveryDefaultGroupOrder,
      productRefs: ordered.map(ref),
      total: ordered.length,
    });
    const random = yield* SecureRandom.SecureRandom;
    const proofs = MutableHashSet.empty<Redacted.Redacted>();
    const credentials = MutableHashSet.empty<Redacted.Redacted>();
    let target: string | undefined;
    const exchange = Effect.fnUntraced(function* exchange(
      query: string,
      expected: typeof Schema.Unknown.Type,
      replayRequired: boolean,
      explain?: string,
    ) {
      const expectedResult = yield* Schema.decodeUnknownEffect(GuestPreviewResponseSchema)(expected);
      const correlation = yield* random.uuidV4();
      const fields = {
        executionNonce: yield* random.uuidV4(),
        intent: { kind: 'full_search', languageTag: 'cs-CZ', pageSize: 24, purpose: 'text', query },
        revisionId,
        storefrontAppId,
      };
      const request = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)(
        explain === undefined ? fields : { ...fields, explain: ref(explain) },
      );
      const staff = yield* input.signPreviewStaff(correlation);
      const start = yield* DateTime.now;
      const proof = yield* executeStaffPreviewAuthorizeWithAuthorization(request, Redacted.value(staff), correlation, {
        baseUrl: input.ownerBaseUrl('commerce-search'),
        compositionRevision,
      });
      if (MutableHashSet.has(proofs, proof)) {
        return yield* Effect.fail(failure());
      }
      MutableHashSet.add(proofs, proof);
      const delegate = Effect.fnUntraced(function* delegate() {
        const issued = yield* issueDelegatedGatewayContext(
          {
            audience: 'commerce-search',
            compositionRevision,
            exchangeId: yield* random.uuidV4(),
            legalEntityScope: 'subject',
            subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(input.bearer) },
          },
          { apiKey: input.moduleApiKey, baseUrl: input.shellBaseUrl, requestCorrelation: correlation },
        );
        const baseUrl = new URL(issued.apiBaseUrl, input.shellBaseUrl).toString();
        const credential = Redacted.make(`Bearer ${issued.token}`);
        target ??= baseUrl;
        if (
          issued.compositionRevision !== compositionRevision ||
          target !== baseUrl ||
          MutableHashSet.has(credentials, credential)
        ) {
          return yield* Effect.fail(failure());
        }
        MutableHashSet.add(credentials, credential);
        return { baseUrl, credential, expiresAt: issued.expiresAt };
      });
      const guest = Effect.fnUntraced(function* guest() {
        const { baseUrl, credential, expiresAt } = yield* delegate();
        const response = yield* Effect.result(
          executeGuestPreviewWithAuthorization({ proof, request }, Redacted.value(credential), correlation, {
            baseUrl,
            compositionRevision,
          }),
        );
        const now = yield* DateTime.now;
        // Bound the entire exchange from before Staff issuance through the Guest response.
        if (
          DateTime.isLessThan(now, start) ||
          !DateTime.isLessThan(now, DateTime.addDuration(start, '30 seconds')) ||
          DateTime.toEpochMillis(now) >= expiresAt * 1000
        ) {
          return yield* Effect.fail(failure());
        }
        return response;
      });
      const first = yield* guest();
      if (!Result.isSuccess(first) || !sameResult(first.success, expectedResult)) {
        return yield* Effect.fail(failure());
      }
      if (replayRequired) {
        const replay = yield* guest();
        if (!Result.isFailure(replay) || !Schema.is(GuestPreviewForbiddenProblemSchema)(replay.failure)) {
          return yield* Effect.fail(failure());
        }
      }
      return yield* Effect.void;
    });
    const compare = (query: string, live: readonly string[], proposed: readonly string[], replay: boolean) =>
      exchange(query, { kind: 'comparison', live: side(live), proposed: side(proposed) }, replay);
    const ranking = (replay: boolean) =>
      compare(discoveryRankingCorpus.query, [...common, typo], [...common, synonym, typo], replay);
    yield* ranking(true);
    yield* ranking(false);
    yield* compare('Horní hrnek', [productId], [productId], false);
    // Explain reads the same two pages: only the draft's synonym admits this Product, after the four common hits.
    const absent = { kind: 'not_in_answer' };
    yield* exchange(
      discoveryRankingCorpus.query,
      {
        kind: 'explanation',
        live: absent,
        proposed: {
          kind: 'in_answer',
          matches: [
            { queryTerms: ['Potah'], reason: title('direct') },
            { queryTerms: ['stolu'], reason: title('synonym') },
          ],
          // The preview staff member may also manage the merchandising rules; none applied to this hit.
          merchandising: { boosts: [], buries: [], clamped: false },
          pinned: false,
          position: common.length + 1,
        },
      },
      false,
      synonym,
    );
    // A hidden Product and an unknown one are explained identically: neither is in the Guest's answer.
    for (const unseen of [hiddenProductId, yield* random.uuidV4()]) {
      yield* exchange('Horní hrnek', { kind: 'explanation', live: absent, proposed: absent }, false, unseen);
    }
    const receipt = Proof.make(Object.freeze({}));
    receipts.set(receipt, scope);
    return receipt;
  },
  Effect.withTracerEnabled(false),
  Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.fail(failure()))),
);
