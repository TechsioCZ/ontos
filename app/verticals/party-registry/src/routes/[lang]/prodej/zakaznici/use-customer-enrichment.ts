import type { SubjectId, Tag } from '@app/tagging/contracts/records';
import { SubjectIdSchema } from '@app/tagging/contracts/records';
import { Option, Result, Schema } from 'effect';

import { useTagsFor } from './customer-tags.ts';
import type { CustomersSnapshot } from './customers-data.ts';

/** Customer partyIds are owner-validated resource ids, so they always satisfy the tagging subject contract. */
export const subjectIdOf = (partyId: string): SubjectId =>
  Result.getOrThrow(Schema.decodeResult(SubjectIdSchema)(partyId));

/**
 * Segment and tag data for the customers on the current server page. Segments arrive with the customer list,
 * so their labels render in the first commit; a failed segment lookup hides the column. Tags are best effort:
 * a role that may not read them gets `forbidden` (no tag column, no tag action), never a load error.
 */
export const useCustomerEnrichment = (data: CustomersSnapshot | undefined) => {
  const segments = data === undefined ? null : Option.getOrNull(data.segments);
  const segmentsFailed = data !== undefined && Option.isNone(data.segments);
  const items = data?.items ?? [];
  const tags = useTagsFor(
    'customer',
    items.map((item) => subjectIdOf(item.partyId)),
  );

  return {
    handleTagsChanged: tags.refetch,
    segments,
    segmentsFailed,
    tagsBySubject: tags.tagsBySubject,
    tagStatus: tags.status,
    /** Only a tagging read that says so offers tag edits; while it loads or after it fails, they stay hidden. */
    tagsWritable: tags.canWrite === true,
  };
};
