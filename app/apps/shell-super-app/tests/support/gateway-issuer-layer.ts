import { GatewayScopeGrantRegistrar } from '@app/core-runtime';
import type { GatewayScopeGrantInput } from '@app/core-runtime';
import { Clock, Effect, Layer } from 'effect';

/** These doubles have no database: the test clock stands for the one the issuer asks. */
const processSeconds = () => Clock.currentTimeMillis.pipe(Effect.map((millis) => Math.floor(millis / 1000)));

export const noopScopeGrantRegistrar: GatewayScopeGrantRegistrar['Service'] = {
  databaseTimeSeconds: processSeconds,
  register: () => Effect.void,
};

/** A test registrar layer for issuer layers that do not assert the persisted grant. */
export const scopeGrantRegistrarLayer = (
  registrar: GatewayScopeGrantRegistrar['Service'] = noopScopeGrantRegistrar,
): Layer.Layer<GatewayScopeGrantRegistrar> => Layer.succeed(GatewayScopeGrantRegistrar, registrar);

export const capturingScopeGrantRegistrar = () => {
  const inputs: GatewayScopeGrantInput[] = [];
  const registrar: GatewayScopeGrantRegistrar['Service'] = {
    databaseTimeSeconds: processSeconds,
    register: (input) =>
      Effect.sync(() => {
        inputs.push(input);
      }),
  };
  return { inputs, registrar };
};
