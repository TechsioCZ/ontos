import { ProjectionWorkTupleSchema, PROJECTION_WORK_PARSE_OPTIONS } from './request-search-projection-work.ts';

export const PublishStorefrontSearchPayloadSchema = ProjectionWorkTupleSchema.annotate({
  parseOptions: PROJECTION_WORK_PARSE_OPTIONS,
});
export type PublishStorefrontSearchPayload = typeof PublishStorefrontSearchPayloadSchema.Type;
export { RequestSearchProjectionWorkResultSchema as PublishStorefrontSearchResultSchema } from './request-search-projection-work.ts';
