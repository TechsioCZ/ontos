import { Schema } from 'effect';

/**
 * Expected failure: nothing new may be sent for an enrollment replay. Either the previous issuance and its outcome cannot be
 * established, or a direct message may already have left (`PREVIOUS_OUTCOME_UNKNOWN`) or was refused by the provider
 * (`PREVIOUS_SUBMISSION_REFUSED`), or the operation started on another route than the deployment is on (`PREVIOUS_ROUTE_DIFFERS`), or the
 * deployment's route cannot be told (`ROUTE_UNDETERMINED`).
 */
export class VerificationReplayUnavailable extends Schema.TaggedError<VerificationReplayUnavailable>()(
  'VerificationReplayUnavailable',
  {
    reason: Schema.Literals([
      'OUTCOME_UNAVAILABLE',
      'PREVIOUS_ISSUANCE_EXPIRED',
      'PREVIOUS_ISSUANCE_STOPPED',
      'PREVIOUS_OUTCOME_UNKNOWN',
      'PREVIOUS_ROUTE_DIFFERS',
      'PREVIOUS_SUBMISSION_REFUSED',
      'ROUTE_UNDETERMINED',
    ]),
  },
) {}
