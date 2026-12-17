import type { HostResolution, NormalizedHost } from '@app/storefront-url-contracts';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { HostAdmissionUnavailableError } from './host-admission-unavailable-error.ts';

export interface HostAdmissionService {
  readonly resolve: (host: NormalizedHost) => Effect.Effect<HostResolution, HostAdmissionUnavailableError>;
}

/** Which application, if any, one host admits now. Claiming and releasing hosts are governed Registry Actions. */
export class HostAdmission extends Context.Service<HostAdmission, HostAdmissionService>()(
  '@app/storefront-foundation/host/host-admission/HostAdmission',
) {}
