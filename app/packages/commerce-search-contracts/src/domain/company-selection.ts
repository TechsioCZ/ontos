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
