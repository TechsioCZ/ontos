import type { DecideGuestDiscoveryNowRequest } from '@app/assortment-contracts/decide-guest-discovery-now';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DateTime } from 'effect';
import { Effect, Option } from 'effect';

import type { DiscoveryReleaseContext } from './release.ts';
import type { DiscoveryGuest } from './slice-directory.ts';

/** Assortment's live decision on one served page: who it admits now, at which policy generation, until when. */
interface LiveGuestDecision {
  readonly eligibleProductIds: ReadonlySet<string>;
  readonly policyEpoch: string;
  /** The live policy's next scheduled boundary, when one is: a release must end before it. */
  readonly validUntil: DateTime.Utc | undefined;
}

interface LiveDecisionQuestion {
  readonly guest: Pick<DiscoveryGuest, 'channel' | 'languageTag' | 'marketId'>;
  /** The generation Search's own snapshot observed; a decision at any other one is no answer for this page. */
  readonly observedPolicyEpoch: string;
  readonly productRefs: DecideGuestDiscoveryNowRequest['productRefs'];
  readonly seal: DecideGuestDiscoveryNowRequest['seal'];
}

/**
 * A page served from a lane whose seal Assortment's policy moved past while the runner reseals: Assortment decides
 * the page's Products again under the live policy (`decide-guest-discovery-now`, one owner hop on the request's read
 * token), with the same rules its coverage evaluator seals by. A Product it does not admit is dropped, so no hit
 * outlives a revocation. `None` when Assortment cannot vouch for the seal's slice, did not answer, or decided at
 * another generation than the one observed: the request then takes the full path.
 */
export const decideLivePage = Effect.fn('CommerceSearch.decideLivePage')(function* decideLivePage(
  call: DiscoveryReleaseContext['call'],
  { guest, observedPolicyEpoch, productRefs, seal }: LiveDecisionQuestion,
) {
  // A company's page is never decided live: Assortment answers its sealed set only, so the request takes the full path.
  if (guest.channel !== 'B2C') {
    return Option.none<LiveGuestDecision>();
  }
  const outcome = yield* call('decideNow', {
    channel: guest.channel,
    languageTag: guest.languageTag,
    marketId: guest.marketId,
    productRefs,
    seal,
  });
  return callAnswer(outcome).pipe(
    Option.flatMap((answer) =>
      answer.status === 'DECIDED' && answer.policyEpoch === observedPolicyEpoch
        ? Option.some<LiveGuestDecision>({
            eligibleProductIds: new Set(answer.eligibleProductIds),
            policyEpoch: answer.policyEpoch,
            validUntil: answer.validUntil,
          })
        : Option.none(),
    ),
  );
});
