import { Context, Effect, Layer, Option, Schema } from 'effect';

import { ApplicationRefSchema } from '../../src/domain/context.ts';
import { disclosurePortWith } from '../../src/owners/assortment/disclosure.ts';
import { OwnerReadAuthority } from '../../src/owners/authority.ts';
import type { OwnerReadRequester } from '../../src/owners/authority.ts';
import { ownerCallsFor } from '../../src/owners/clients.ts';
import type { OwnerCallAcquirer } from '../../src/owners/clients.ts';
import {
  registrySiteScopesPortWith,
  storefrontContextPortWith,
} from '../../src/owners/storefront/storefront-context.ts';
import { StorefrontContextPort } from '../../src/ports/storefront-context.ts';

/** The real Registry, Market and Assortment adapters for one operator, asked with credentials of the composed world. */
export const registryOwnersOver = (scope: OwnerReadRequester, acquire: OwnerCallAcquirer) => {
  const caller = { _tag: 'Requester', scope } as const;
  const ports = Layer.mergeAll(
    storefrontContextPortWith(acquire),
    registrySiteScopesPortWith(acquire),
    disclosurePortWith(acquire),
  );
  return {
    addresses: ownerCallsFor(caller, acquire).addresses,
    asOperator: Effect.provideService(OwnerReadAuthority, Option.some(caller)),
    confirmAudience: (application: typeof ApplicationRefSchema.Encoded, channel: 'B2B' | 'B2C') =>
      Effect.gen(function* confirmAudience() {
        const port = Context.get(yield* Layer.build(ports), StorefrontContextPort);
        return yield* port.confirmAudience(
          yield* Schema.decodeUnknownEffect(ApplicationRefSchema)(application),
          channel,
        );
      }),
    ports,
  };
};
