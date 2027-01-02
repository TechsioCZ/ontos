/**
 * Homepage product sections (#2466): the staff contracts. One Merchandise Action changes the sections; its failures are
 * Merchandise's existing domain errors (not found, revision conflict, reference ineligible). Two reads serve the admin
 * form: the stored sections and the variant lookup.
 */
import { Schema } from 'effect';

import { CatalogParameterSchema, ImageRefSchema } from '../domain/merchandise-model.ts';
import {
  HOMEPAGE_SECTIONS_MAX,
  HomepageSectionIdSchema,
  HomepageSectionNameSchema,
  HomepageSectionSchema,
  HomepageSectionSettingsSchema,
  HomepageSectionValiditySchema,
  HomepageSectionVariantRefSchema,
} from './configuration.ts';

const ownerOperation = <const Slug extends string>(slug: Slug) =>
  ({ key: `demo.merchandise.api.${slug}`, path: `/reads/${slug}`, slug }) as const;

/** The names the owner registers these contracts under, so every caller and the owner agree before they exist. */
export const MANAGE_HOMEPAGE_SECTIONS_ACTION = {
  key: 'demo.merchandise.manage-homepage-sections',
  path: '/merchandise/actions/manage-homepage-sections',
  slug: 'manage-homepage-sections',
} as const;
export const HOMEPAGE_SECTIONS_READ = ownerOperation('homepage-sections');
export const HOMEPAGE_SECTION_VARIANTS_READ = ownerOperation('homepage-section-variants');
export const HOMEPAGE_SECTIONS_PREVIEW_READ = ownerOperation('homepage-sections-preview');
export const RESOLVED_HOMEPAGE_SECTIONS_READ = ownerOperation('resolved-homepage-sections');

const sectionTarget = {
  expectedRevision: HomepageSectionSchema.fields.revision,
  sectionId: HomepageSectionIdSchema,
} as const;

/** The new section goes last. */
export const CreateHomepageSectionCommandSchema = Schema.TaggedStruct('CreateHomepageSection', {
  active: Schema.Boolean,
  settings: HomepageSectionSettingsSchema,
});
/** Replaces all settings; activity and order stay. */
export const EditHomepageSectionCommandSchema = Schema.TaggedStruct('EditHomepageSection', {
  ...sectionTarget,
  settings: HomepageSectionSettingsSchema,
});
export const DeleteHomepageSectionCommandSchema = Schema.TaggedStruct('DeleteHomepageSection', sectionTarget);
export const ActivateHomepageSectionCommandSchema = Schema.TaggedStruct('ActivateHomepageSection', sectionTarget);
/** Deactivation wins over the validity. */
export const DeactivateHomepageSectionCommandSchema = Schema.TaggedStruct('DeactivateHomepageSection', sectionTarget);
/** Names every section of the company exactly once, first to last; any other set is a revision conflict. */
export const ReorderHomepageSectionsCommandSchema = Schema.TaggedStruct('ReorderHomepageSections', {
  sectionIds: Schema.Array(HomepageSectionIdSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(HOMEPAGE_SECTIONS_MAX),
  ),
});
/** An independent, inactive copy right after the original. */
export const DuplicateHomepageSectionCommandSchema = Schema.TaggedStruct('DuplicateHomepageSection', {
  ...sectionTarget,
  name: HomepageSectionNameSchema,
});
/** Replaces the validity; an empty one removes the schedule. */
export const ScheduleHomepageSectionCommandSchema = Schema.TaggedStruct('ScheduleHomepageSection', {
  ...sectionTarget,
  validity: HomepageSectionValiditySchema,
});

export const ManageHomepageSectionsPayloadSchema = Schema.Struct({
  command: Schema.Union([
    CreateHomepageSectionCommandSchema,
    EditHomepageSectionCommandSchema,
    DeleteHomepageSectionCommandSchema,
    ActivateHomepageSectionCommandSchema,
    DeactivateHomepageSectionCommandSchema,
    ReorderHomepageSectionsCommandSchema,
    DuplicateHomepageSectionCommandSchema,
    ScheduleHomepageSectionCommandSchema,
  ]),
});
export type ManageHomepageSectionsPayload = typeof ManageHomepageSectionsPayloadSchema.Type;
export type ManageHomepageSectionsCommand = ManageHomepageSectionsPayload['command'];

/** The sections the command created or changed, with their state after it; a deleted section is not listed. */
export const ManageHomepageSectionsResultSchema = Schema.Struct({
  sections: Schema.Array(
    Schema.Struct({
      active: HomepageSectionSchema.fields.active,
      id: HomepageSectionSchema.fields.id,
      position: HomepageSectionSchema.fields.position,
      revision: HomepageSectionSchema.fields.revision,
    }),
  ),
});
export type ManageHomepageSectionsResult = typeof ManageHomepageSectionsResultSchema.Type;

/** What a manager tells variants apart by. */
export const HomepageSectionVariantSummarySchema = Schema.Struct({
  imageSrc: Schema.optionalKey(ImageRefSchema),
  parameters: Schema.Array(CatalogParameterSchema),
  productName: Schema.String,
  variant: HomepageSectionVariantRefSchema,
  variantCode: Schema.String,
  /** Absent for a product sold without variants. */
  variantName: Schema.optionalKey(Schema.String),
});
export type HomepageSectionVariantSummary = typeof HomepageSectionVariantSummarySchema.Type;

export const HomepageSectionsRequestSchema = Schema.Struct({});
export const HomepageSectionsResponseSchema = Schema.Struct({
  canManage: Schema.Boolean,
  /** In `position` order, inactive and expired ones included. */
  sections: Schema.Array(HomepageSectionSchema),
  /** The manually selected variants of the sections; one missing here is no longer in the catalogue. */
  variants: Schema.Array(HomepageSectionVariantSummarySchema),
});
export type HomepageSectionsResponse = typeof HomepageSectionsResponseSchema.Type;

/** Finds variants by a part of their name or code; an exact code comes first. */
export const HomepageSectionVariantsRequestSchema = Schema.Struct({
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 50, minimum: 1 }))),
  query: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type HomepageSectionVariantsRequest = typeof HomepageSectionVariantsRequestSchema.Type;
export const HomepageSectionVariantsResponseSchema = Schema.Struct({
  variants: Schema.Array(HomepageSectionVariantSummarySchema).check(Schema.isMaxLength(50)),
});
export type HomepageSectionVariantsResponse = typeof HomepageSectionVariantsResponseSchema.Type;
