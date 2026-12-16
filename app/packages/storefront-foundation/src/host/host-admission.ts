import type { HostResolution, NormalizedHost } from '@app/storefront-url-contracts';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { HostAdmissionRefusedError } from './host-admission-refused-error.ts';
import type { HostAdmissionUnavailableError } from './host-admission-unavailable-error.ts';

/** Why a host could not be resolved: the owner could not answer, or it answered that this client is not admitted. */
export type HostAdmissionFailure = HostAdmissionRefusedError | HostAdmissionUnavailableError;

export interface HostAdmissionService {
  readonly resolve: (host: NormalizedHost) => Effect.Effect<HostResolution, HostAdmissionFailure>;
}

/** Which application, if any, one host admits now. Claiming and releasing hosts are governed Registry Actions. */
export class HostAdmission extends Context.Service<HostAdmission, HostAdmissionService>()(
  '@app/storefront-foundation/host/host-admission/HostAdmission',
) {}
