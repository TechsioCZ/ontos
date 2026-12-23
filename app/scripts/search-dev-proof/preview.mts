import { Effect, Option, Redacted, Result, Schema } from 'effect';
import { OwnerRefusedOutcomeSchema } from '../search-local/outcomes.mts';
import { SecureRandom } from 'effect/crypto';
import { StorefrontSearchPreviewResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { PreviewDraft } from './configuration.mts';
import type { StorefrontClient } from './config.mts';
import { askEdge, askSearch, decodeFull } from './portal.mts';
import type { EdgeCaller } from './portal.mts';
import { problemOf, statusField } from './http.mts';
import type { Exchange } from './http.mts';

import { check, needOnDev, ProofRecorder, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { attempt, note } from './settings.mts';
import type { SettingsInput } from './settings.mts';

/*
 * Preview readiness on DEV (#1772 I9), read-only. The Search host offers Guest preview exactly when it holds its
 * preview key (COMMERCE_SEARCH_PREVIEW_KEYS): its capabilities read then states `preview.guest-test-scope` installed
 * and usable for the Demo storefront. Preview as a real signed-in Retail shopper or business buyer uses the same
 * Customer Context and Assortment owner contracts as storefront search (D4), never a synthetic customer test scope:
 * the read must offer no other preview scope. A customer preview scope appearing means this check must now test it,
 * so it FAILs. The Guest comparison itself is asked in the configuration lifecycle (`configuration.mts`).
 */

const GUEST_SCOPE = 'preview.guest-test-scope';
const PREVIEW_PREFIX = 'preview.';

export const runPreviewCheck = (input: SettingsInput) =>
  Effect.gen(function* preview() {
    const readyStep = 'preview: Guest preview offered on the Demo storefront';
    const readyExpected = `${GUEST_SCOPE} installed and usable for this tenant, storefront and language`;
    const read = yield* attempt(readyStep, readyExpected, input.owner.capabilities);
    if (Option.isNone(read)) {
      return;
    }
    const { installed, scope, usableNow } = read.value;
    const ours =
      scope.tenantId === input.tenantId &&
      scope.storefrontAppId === input.storefrontAppId &&
      scope.languageTag === STOREFRONT_LOCALE;
    const guest = installed[GUEST_SCOPE].kind;
    const usable = usableNow.capabilities[GUEST_SCOPE];
    if (ours && guest !== 'installed') {
      yield* needOnDev('the Commerce Search preview key (COMMERCE_SEARCH_PREVIEW_KEYS) on the Search host');
    }
    yield* note(readyStep, ours && guest === 'installed' && usable ? 'PASS' : 'FAIL', readyExpected, {
      installed: guest,
      scope: ours ? 'demo storefront' : 'other',
      usable,
    });
    // Every scope the host states, not only the ones this proof was built with.
    const offered = [
      ...new Set([
        ...Object.entries(installed).flatMap(([key, state]) => (state.kind === 'installed' ? [key] : [])),
        ...Object.entries(usableNow.capabilities).flatMap(([key, on]) => (on ? [key] : [])),
      ]),
    ].filter((key) => key.startsWith(PREVIEW_PREFIX) && key !== GUEST_SCOPE);
    yield* note(
      'preview: no synthetic customer preview scope is offered',
      ours && offered.length === 0 ? 'PASS' : 'FAIL',
      'no synthetic customer preview scope offered: real signed-in Retail and B2B previews use the owner contracts',
      { customerScopes: offered.join(',') || 'none', scope: ours ? 'demo storefront' : 'other' },
    );
  });

const retailStep = 'preview: Retail draft matches signed-in disclosure';
const buyerStep = 'preview: buyer A draft shows only A’s private Product';
const route = '/storefront/v1/search-previews';
const revokedStep = 'preview: revoked buyer A refused without Guest fallback';
const decodeComparison = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchPreviewResponseSchema), {
  onExcessProperty: 'error',
});

type Selection =
  | { readonly retailProfileId: string }
  | {
      readonly counterpartyId: string;
      readonly other: { readonly caller: EdgeCaller; readonly counterpartyId: string };
      readonly privateProduct: string;
      readonly revoked: boolean;
    };
interface SignedQuestion {
  readonly caller: EdgeCaller;
  readonly client: StorefrontClient;
  readonly draft: Option.Option<PreviewDraft>;
  readonly locale: string;
  readonly query: string;
  readonly selection: Selection;
}
const blocked = (step: string, expected: string) => record(check('storefront', step, 'BLOCKED', { expected }));

export const blockBuyerPreview = (expected: string) => blocked(buyerStep, expected);

/** A failed prerequisite in an earlier customer journey must not silently skip a preview. */
export const accountForPreviews = () =>
  Effect.gen(function* missing() {
    const checks = yield* (yield* ProofRecorder).checks;
    for (const [step, expected] of [
      [retailStep, '--customers Retail shopper signed in with the B2C client'],
      [buyerStep, '--customers buyer A signed in with a serving private Product'],
      [revokedStep, 'successful buyer A preview and revocation of the run grant'],
    ] as const) {
      if (!checks.some((row) => row.step === step)) {
        yield* blocked(step, expected);
      }
    }
  });

const matchesDisclosure = (draft: PreviewDraft, selection: Selection, control: Exchange, answer: Exchange) => {
  const page = decodeFull(control.body);
  const comparison = decodeComparison(answer.body);
  if (
    control.status !== 200 ||
    answer.status !== 200 ||
    Option.isNone(page) ||
    Option.isNone(comparison) ||
    comparison.value.state !== 'comparison'
  ) {
    return false;
  }
  const { live, proposed } = comparison.value;
  const { groupOrder, products } = page.value;
  const ids = products.items.map((item) => item.productId);
  const positive =
    'privateProduct' in selection
      ? ids.length === 1 && ids[0] === selection.privateProduct && products.total === 1
      : ids.length > 0;
  return (
    positive &&
    draft.live.join(',') !== draft.proposed.join(',') &&
    groupOrder.join(',') === draft.live.join(',') &&
    live.groupOrder.join(',') === draft.live.join(',') &&
    proposed.groupOrder.join(',') === draft.proposed.join(',') &&
    [live, proposed].every((side) => side.total === products.total && side.productIds.join(',') === ids.join(','))
  );
};
const selectionOf = ({ client, selection }: SignedQuestion) => {
  const { marketId } = client;
  if ('retailProfileId' in selection) {
    const retail = { marketId, retailProfileId: selection.retailProfileId };
    return { audience: { channel: 'B2C' as const, ...retail }, body: { retail } };
  }
  const b2b = { counterpartyId: selection.counterpartyId, marketId };
  return { audience: { channel: 'B2B' as const, ...b2b }, body: { b2b } };
};

const refusedReceipt = (step: string, answer: Exchange, product: string) =>
  record(
    check(
      'storefront',
      step,
      answer.status === 403 && problemOf(answer) === 'STOREFRONT_NOT_PERMITTED' && !answer.body.includes(product)
        ? 'PASS'
        : 'FAIL',
      { expected: '403 STOREFRONT_NOT_PERMITTED without disclosure', ...statusField(answer) },
    ),
  );
/** Compare the immutable revision saved by this run after the lifecycle's recorded rollback. */
export const signedPreview = (input: SignedQuestion) =>
  Effect.gen(function* signed() {
    const { caller, client, draft, locale, query, selection } = input;
    const revoked = 'revoked' in selection && selection.revoked;
    const positiveStep = 'retailProfileId' in selection ? retailStep : buyerStep;
    const step = revoked ? revokedStep : positiveStep;
    if (Option.isNone(draft)) {
      yield* blocked(step, 'validated run revision from configuration lifecycle');
      return false;
    }
    const { authorize, liveRevisionId, revisionId, sellingLegalEntityId, storefrontAppId } = draft.value;
    if (
      client.storefrontAppId !== storefrontAppId ||
      client.sellingLegalEntityId !== sellingLegalEntityId ||
      locale !== STOREFRONT_LOCALE
    ) {
      yield* blocked(step, '--customers selection for the lifecycle storefront, seller and language');
      return false;
    }
    const { audience, body } = selectionOf(input);
    const question = { ...body, limit: 24, locale, query };
    const control = yield* askSearch(caller, 'full', question);
    const executionNonce = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
    const receipt = yield* Effect.result(
      authorize(
        {
          audience,
          executionNonce,
          intent: { kind: 'full_search', languageTag: locale, pageSize: 24, purpose: 'text', query },
          revisionId,
          storefrontAppId,
        },
        sellingLegalEntityId,
      ),
    );
    if (Result.isFailure(receipt)) {
      const { outcome } = receipt.failure;
      if (
        audience.channel === 'B2B' &&
        Schema.is(OwnerRefusedOutcomeSchema)(outcome) &&
        outcome.reason.startsWith('StaffPreviewAuthorizeForbiddenProblem')
      ) {
        yield* blocked(step, 'commerce.search.preview.authorize on --customers b2b.client storefront');
        return false;
      }
      yield* record(check('storefront', step, 'FAIL', { expected: 'staff receipt for the selected audience' }));
      return false;
    }
    const request = {
      ...question,
      executionNonce,
      receipt: Redacted.value(receipt.success),
      revisionId,
    };
    if ('other' in selection && !revoked) {
      const { other } = selection;
      const foreign = yield* askEdge(other.caller, route, {
        ...request,
        b2b: { counterpartyId: other.counterpartyId, marketId: client.marketId },
      });
      yield* refusedReceipt('preview: company B cannot use A’s receipt', foreign, selection.privateProduct);
      yield* refusedReceipt(
        'preview: A’s receipt cannot preview another revision',
        yield* askEdge(caller, route, { ...request, revisionId: liveRevisionId }),
        selection.privateProduct,
      );
    }
    const answer = yield* askEdge(caller, route, request);
    if ('other' in selection && !revoked) {
      yield* refusedReceipt(
        'preview: buyer A cannot replay the receipt',
        yield* askEdge(caller, route, request),
        selection.privateProduct,
      );
    }
    const pass = revoked
      ? [control, answer].every(
          (result) =>
            result.status === 403 &&
            problemOf(result) === 'PROFILE_ACCESS_DENIED' &&
            !result.body.includes(selection.privateProduct),
        )
      : matchesDisclosure(draft.value, selection, control, answer);
    yield* record(
      check('storefront', step, pass ? 'PASS' : 'FAIL', {
        expected: revoked
          ? '403 PROFILE_ACCESS_DENIED from live and preview'
          : 'same nonempty signed-in Product ids and total on both sides, reversed draft order',
        fields: { control: control.status },
        ...statusField(answer),
      }),
    );
    return pass;
  });
