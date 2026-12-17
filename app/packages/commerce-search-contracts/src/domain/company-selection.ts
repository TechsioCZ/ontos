import {
  CounterpartyStorefrontDiscoveryContextSchema,
  SignedInStorefrontDiscoveryContextRequestSchema,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { Schema } from 'effect';

const { discoveryProof, marketId } = SignedInStorefrontDiscoveryContextRequestSchema.fields;

/**
 * A business buyer's search for one company, on the B2B channel. The company named here is only a request to verify:
 * Customer Context admits the person behind `discoveryProof` for exactly this company, storefront, Market and seller on
 * every request, and Search serves only that company's own index. Only the internal storefront hop carries it.
 */
export const StorefrontCompanySelectionSchema = Schema.Struct({
  counterpartyId: CounterpartyStorefrontDiscoveryContextSchema.fields.subject.fields.counterpartyId,
  discoveryProof,
  marketId,
});
export type StorefrontCompanySelection = typeof StorefrontCompanySelectionSchema.Type;

/**
 * A signed-in Retail shopper's search, on the B2C channel. Customer Context admits the profile behind `discoveryProof`
 * for exactly this storefront, Market and seller on every request, and Assortment discloses each Product of the lane
 * for that shopper. Only the internal storefront hop carries it.
 */
export const StorefrontRetailSelectionSchema = Schema.Struct({ discoveryProof, marketId });
export type StorefrontRetailSelection = typeof StorefrontRetailSelectionSchema.Type;

/** One audience per request: a Retail shopper or a buyer acting for one company, never both. */
export const oneSignedInAudience = Schema.makeFilter(
  ({ b2b, retail }: { readonly b2b?: unknown; readonly retail?: unknown }) =>
    b2b === undefined || retail === undefined || 'A request names one audience',
);
