import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { currentCartOperation } from '@app/commerce-cart-contracts/current-cart';
import { currentCartRead } from '../../src/api/current-cart.read.ts';

/*
 * E29 #1971: the typed operation reference a consumer calls names exactly the registered, protected Cart read.
 */
it.effect('names the registered current Cart read, owned by commerce.cart (#1971)', () =>
  Effect.sync(() => {
    expect(currentCartOperation.provider).toEqual({
      entrypointKey: currentCartRead.descriptor.readKey,
      moduleId: currentCartRead.descriptor.owningModuleKey,
      schemaVersion: currentCartRead.descriptor.schemaVersion,
    });
    expect(currentCartRead.descriptor.legalEntityScope).toBe('required');
  }),
);
