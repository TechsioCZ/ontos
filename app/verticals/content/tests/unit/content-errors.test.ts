import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CONTENT_ERROR_STATUS,
  ContentContextForbidden,
  ContentDomainErrorSchema,
  ContentKindNotAllowed,
  ContentRecordNotFound,
  ContentReferenceRejected,
  ContentSelectionRejected,
  ContentUnavailable,
  ForeignTenantReference,
  NotPublished,
  PublishedTextTooLarge,
  StaleRevision,
  StaleVersion,
  VariantAlreadyExists,
  VariantLimitReached,
  WordingNotStatable,
} from '../../shared/content-errors.ts';

describe('Content domain errors', () => {
  it.each([
    [new ContentContextForbidden({ code: 'content_context_forbidden' }), 403],
    [new ContentRecordNotFound({ code: 'content_record_not_found' }), 404],
    [new StaleRevision({ code: 'stale_revision' }), 409],
    [new StaleVersion({ code: 'stale_version' }), 409],
    [new VariantAlreadyExists({ code: 'variant_already_exists' }), 409],
    [new VariantLimitReached({ code: 'variant_limit_reached' }), 422],
    [new PublishedTextTooLarge({ code: 'published_content_too_large' }), 422],
    [new NotPublished({ code: 'publication_state_conflict' }), 409],
    [new WordingNotStatable({ code: 'wording_too_large' }), 422],
    [new ForeignTenantReference({ code: 'foreign_tenant_reference' }), 422],
    [new ContentKindNotAllowed({ code: 'block_not_allowed_for_kind' }), 422],
    [new ContentReferenceRejected({ code: 'named_block_not_usable' }), 422],
    [new ContentSelectionRejected({ code: 'storefront_not_eligible' }), 422],
    [new ContentUnavailable({ code: 'content_persistence_unavailable' }), 503],
  ])('answers $_tag with its status', (failure, status) => {
    expect(Schema.is(ContentDomainErrorSchema)(failure)).toBe(true);
    expect(CONTENT_ERROR_STATUS[failure._tag]).toBe(status);
  });

  it('declares a status for exactly the errors in the union', () => {
    expect(Object.keys(CONTENT_ERROR_STATUS)).toHaveLength(ContentDomainErrorSchema.members.length);
  });
});
