import { akrosPickupBranches } from '@app/merchandise-storefront-contracts/akros-shipping';
import type { ShippingMethod } from '@app/merchandise-storefront-contracts/merchandise-model';

/**
 * The carriers and personal pickup AKROS offers at checkout: PPL, DPD and Toptrans, then pickup at the store. Česká
 * pošta and Zásilkovna are not on AKROS's list; their orders stay readable and exportable.
 */
const akrosShippingOffer = ['PPL', 'DPD', 'TOPTRANS', 'OSOBNI_ODBER'] as const satisfies readonly ShippingMethod[];

/** The demo e-shops (Kavárna Doma, ŠroubShop) and companies without a branded e-shop: the same carriers and pickup. */
const demoShippingOffer = ['PPL', 'DPD', 'TOPTRANS', 'OSOBNI_ODBER'] as const satisfies readonly ShippingMethod[];

/**
 * The shipping methods an e-shop offers, by its brand (`storefrontBrandOf`). A storefront order naming another method is
 * refused, and staff's order edit offers only these.
 */
export const offeredShippingMethodsOf = (brand: string | undefined): readonly ShippingMethod[] =>
  brand === 'AKROS' ? akrosShippingOffer : demoShippingOffer;

/** The branches personal pickup must name, by e-shop brand; `undefined` where pickup has no branches. */
export const pickupBranchesOf = (brand: string | undefined) => (brand === 'AKROS' ? akrosPickupBranches : undefined);
