import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';

/**
 * Drizzle states a failed statement together with every value bound to it in its query error's message, which a log of
 * the cause prints, also when another error wraps it. A bound value can be a credential or personal data, so the message
 * keeps the parameterized statement only. The values stay on the error for the code that handles it.
 */
export const keepBoundValuesOutOfQueryErrors = (): void => {
  Reflect.defineProperty(EffectDrizzleQueryError.prototype, 'message', {
    configurable: true,
    get(this: EffectDrizzleQueryError) {
      return `Failed query: ${this.query}`;
    },
  });
};
