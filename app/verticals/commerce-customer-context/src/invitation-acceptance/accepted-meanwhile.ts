import { Data } from 'effect';

import type { InvitationAcceptanceReplay } from '../persistence/invitation-acceptance-persistence.ts';

/**
 * A repeat that found the invitation claimed while it waited for it: the first request's claim committed meanwhile. It
 * fails the redemption phase so that the attempt the redemption counted is rolled back with it.
 */
export class AcceptedMeanwhile extends Data.TaggedError('AcceptedMeanwhile')<{
  readonly replay: InvitationAcceptanceReplay;
}> {}
