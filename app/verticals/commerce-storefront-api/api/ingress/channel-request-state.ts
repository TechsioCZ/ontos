import { Context } from 'effect';
import type { Ref } from 'effect';

import type { ChannelRequestRecord, OwnerTrail, StorefrontPartialReason } from './channel-telemetry.ts';

export type Outcome = Pick<ChannelRequestRecord, 'invocationId' | 'noticeCodes' | 'outcomeCode' | 'status'>;

export type SearchTimings = Pick<
  ChannelRequestRecord,
  'searchDelegationMillis' | 'searchOwnerMillis' | 'searchRegistryMillis' | 'searchPreRegistryMillis'
>;

/**
 * What one request leaves for the boundary to record: where a handler states what its successful answer states, and the
 * owners the request called and failed at.
 */
export class ChannelRequestState extends Context.Service<
  ChannelRequestState,
  {
    readonly answered: Ref.Ref<Outcome>;
    readonly owners: Ref.Ref<OwnerTrail>;
    /** Why the handler chose a partial answer, recorded only when the request is answered as `PARTIAL`. */
    readonly partialReason?: Ref.Ref<StorefrontPartialReason | null>;
    /** Whether this request repeats a change its owner had already recorded: `Idempotent-Replayed`. */
    readonly replayed?: Ref.Ref<boolean>;
    /** The delay an owner's typed problem stated, for the refusal to state in its turn. */
    readonly retryAfter?: Ref.Ref<number | null>;
    /** Only the admitted Guest discovery operation can record its Search waits. */
    readonly searchTimings?: Ref.Ref<SearchTimings>;
  }
>()('@app/commerce-storefront-api/api/ingress/channel-request-state/ChannelRequestState') {}
