import { moduleOperation } from '@app/core-runtime/sdk';

import {
  CurrentSupportedCurrenciesRequestSchema,
  CurrentSupportedCurrenciesResponseSchema,
} from './current-supported-currencies.ts';

/**
 * The typed operation reference a consumer passes to the Core SDK's `call`. It stands apart from the contract so that a
 * module importing a value of that contract does not import the Core SDK with it.
 */
export const currentSupportedCurrenciesOperation = moduleOperation({
  kind: 'read',
  path: '/reads/current-supported-currencies',
  provider: {
    entrypointKey: 'commerce.pricing.api.current-supported-currencies',
    moduleId: 'commerce.pricing',
    schemaVersion: '1',
  },
  request: CurrentSupportedCurrenciesRequestSchema,
  response: CurrentSupportedCurrenciesResponseSchema,
});
