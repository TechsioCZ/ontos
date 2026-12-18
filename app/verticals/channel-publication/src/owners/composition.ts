import { Effect, Layer, Match } from 'effect';

import { ChangeSignalsPort } from '../ports/change-signals.ts';
import { capabilityMissing } from '../ports/outcomes.ts';
import { ChannelPublicationPortsLive as UnavailablePortsLive } from '../ports/unavailable.ts';
import { assortmentChangesSinceWith, disclosurePortWith } from './assortment/disclosure.ts';
import { availabilityPortWith } from './availability/availability.ts';
import { catalogChangesSinceWith } from './catalog/changes.ts';
import { catalogPublicMediaWith } from './catalog/media.ts';
import { catalogOwnerPortsWith } from './catalog/ports.ts';
import { catalogAskWith, contentAskWith } from './clients.ts';
import { contentChangesSinceWith, contentOwnerPortsWith } from './content/ports.ts';
import { minimumQuantityPortWith } from './customer-context/minimum-quantity.ts';
import { publicPricePortWith } from './pricing/public-price.ts';
import { retentionRulesPortWith } from './privacy/retention-rules.ts';
import { dispatchPortWith } from './storefront/dispatch.ts';
import {
  registryAddressChangesWith,
  registrySiteScopesPortWith,
  storefrontContextPortWith,
} from './storefront/storefront-context.ts';

/*
 * The owner ports of production (#1722): every port fails closed except the ones an owner contract stands behind, which
 * are listed here. In a merge the later layer wins, so each one replaces its unavailable binding. A builder reads these
 * only when it is built over this composition, as the worker entry does.
 */
const catalogAsk = catalogAskWith();
const contentAsk = contentAskWith();

const contentChanges = contentChangesSinceWith(contentAsk);
const catalogChanges = catalogChangesSinceWith(catalogAsk);
const assortmentChanges = assortmentChangesSinceWith();
const addressChanges = registryAddressChangesWith();

/** Owner change feeds and Registry revision polling invalidate facts; they never replace current owner reads. */
const changeSignalsPort = Layer.succeed(ChangeSignalsPort, {
  changesSince: (read, position) =>
    Match.value(read.owner).pipe(
      Match.when('CONTENT', () => contentChanges(read, position)),
      Match.when('CATALOG', () => catalogChanges(read, position)),
      Match.when('ASSORTMENT', () => assortmentChanges(read, position)),
      Match.when('STOREFRONT_ADDRESSES', () => addressChanges(read, position)),
      Match.orElse(() => Effect.succeed(capabilityMissing('ChangeSignalsPort.changesSince'))),
    ),
});

export const ChannelPublicationPortsLive = UnavailablePortsLive.pipe(
  Layer.merge(storefrontContextPortWith()),
  Layer.merge(registrySiteScopesPortWith()),
  Layer.merge(catalogOwnerPortsWith(catalogAsk)),
  Layer.merge(catalogPublicMediaWith(catalogAsk)),
  Layer.merge(contentOwnerPortsWith(contentAsk)),
  Layer.merge(changeSignalsPort),
  Layer.merge(disclosurePortWith()),
  Layer.merge(availabilityPortWith()),
  Layer.merge(minimumQuantityPortWith(catalogAsk)),
  Layer.merge(publicPricePortWith(catalogAsk)),
  Layer.merge(dispatchPortWith()),
  Layer.merge(retentionRulesPortWith()),
);
