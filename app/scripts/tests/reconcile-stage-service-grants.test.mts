import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ServiceGrantError, refuseRetiredStageServiceGrants } from '../demo/reconcile-stage-service-grants.mts';

it.effect('refuses the retired legacy stage role policy', () =>
  Effect.gen(function* refusesRetiredPolicy() {
    const error = yield* refuseRetiredStageServiceGrants('apply').pipe(Effect.flip);
    expect(Schema.is(ServiceGrantError)(error)).toBe(true);
  }),
);
