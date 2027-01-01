// The homepage sections Action's public contract (#2466), stated in the Merchandise storefront contracts.
import { Schema } from 'effect';
import { MerchandiseNotFound } from '../errors/merchandise-not-found.ts';
import { MerchandisePersistenceUnavailable } from '../errors/merchandise-persistence-unavailable.ts';
import { MerchandiseReferenceIneligible } from '../errors/merchandise-reference-ineligible.ts';
import { MerchandiseRevisionConflict } from '../errors/merchandise-revision-conflict.ts';

export {
  ManageHomepageSectionsPayloadSchema,
  ManageHomepageSectionsResultSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';

export const ManageHomepageSectionsErrorSchema = Schema.Union([
  MerchandiseNotFound,
  MerchandisePersistenceUnavailable,
  MerchandiseReferenceIneligible,
  MerchandiseRevisionConflict,
]);
export type ManageHomepageSectionsError = typeof ManageHomepageSectionsErrorSchema.Type;
