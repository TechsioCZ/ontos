import { Config, Effect, Option } from 'effect';

/**
 * How many customer effects of a Tenant may be open before a new bulk customers request waits. Pacing is off unless an
 * operator states a positive number: nobody has confirmed yet that Symmy repeats a refused request for as long as the
 * open work needs. The Shell then asks nothing of the owner, and the owner counts nothing.
 */
export const symmyCustomerOpenEffectsLimit = Config.Int('ONTOS_SYMMY_CUSTOMER_OPEN_EFFECTS_LIMIT').pipe(
  Effect.orElseSucceed(() => 0),
  Effect.map((limit) => (limit > 0 ? Option.some(limit) : Option.none<number>())),
);
