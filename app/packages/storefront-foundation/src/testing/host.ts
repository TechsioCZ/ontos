import type { HostResolution } from '@app/storefront-url-contracts';
import { Effect, Layer } from 'effect';

import { HostAdmission } from '../host/host-admission.ts';

/** Test double: answers what it was given per host, and `UNKNOWN_HOST` for every other one. */
export const hostAdmissionDouble = (
  answers: ReadonlyMap<string, HostResolution> = new Map(),
): Layer.Layer<HostAdmission> =>
  Layer.succeed(HostAdmission, {
    resolve: (host) => Effect.succeed(answers.get(host) ?? { outcome: 'UNKNOWN_HOST' }),
  });
