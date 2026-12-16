import { Effect, Schema } from 'effect';

import {
  CoreSearchGenerationKeySchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
} from '../projection.ts';
import {
  CoreSearchFacetDictionaryRequestSchema,
  CoreSearchRevisionSchema,
  compareCoreSearchText,
  CoreSearchStructuredReadResourceIdsSchema as readResourceIds,
} from './contracts.ts';
import type { CoreSearchStructuredReadConstraint } from './contracts.ts';

const CoreSearchStructuredReadConstraintSchema = Schema.Struct({
  activeGenerationKey: CoreSearchGenerationKeySchema,
  activeRevision: CoreSearchRevisionSchema,
  invalidationRevision: CoreSearchRevisionSchema,
  publishedResourceIds: readResourceIds.check(Schema.isMinLength(1)),
  resourceIds: readResourceIds,
}).check(
  Schema.makeFilter(({ publishedResourceIds, resourceIds }) => {
    const published = new Set(publishedResourceIds);
    return resourceIds.every((id) => published.has(id));
  }),
);

const decode = Schema.decodeUnknownEffect(CoreSearchStructuredReadConstraintSchema);

/** Snapshot both sets before the first database read. No caller-owned array crosses the admission check. */
export const snapshotStructuredReadConstraint = (input: CoreSearchStructuredReadConstraint | undefined) =>
  input === undefined
    ? Effect.succeed(input)
    : decode(input).pipe(
        Effect.map(({ publishedResourceIds, resourceIds, ...pin }) => ({
          ...pin,
          publishedResourceIds: [...publishedResourceIds],
          resourceIds: resourceIds.toSorted(compareCoreSearchText),
        })),
        Effect.catchTag('SchemaError', () =>
          Effect.fail(
            new CoreSearchProjectionUnavailable({
              code: 'core_search_projection_unavailable',
              reason: 'Core Search projection is temporarily unavailable',
            }),
          ),
        ),
      );

const decodeDictionary = Schema.decodeUnknownEffect(CoreSearchFacetDictionaryRequestSchema, {
  onExcessProperty: 'error',
});
export const decodeFacetRequest = (input: typeof CoreSearchFacetDictionaryRequestSchema.Encoded) =>
  decodeDictionary(input).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.fail(
        new CoreSearchProjectionInvalid({
          code: 'core_search_projection_invalid',
          reason: 'Invalid facet dictionary request',
        }),
      ),
    ),
  );
