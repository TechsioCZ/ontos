import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { HttpApiSchema } from 'effect/http-api';

/*
 * The anonymous delivery of published images (D27, #1722, #1730): the one Core Media route that needs no credential.
 * It is declared to `api:check:ontos` as the public media boundary, which admits exactly this GET (HEAD falls back to
 * it), with no request header, body or query, served by `api/public-media-server.ts` alone. The only input is the
 * opaque public id of a Tenant's current grant; without one the answer is not found.
 */

export const PublicMediaNotFoundProblemSchema = makeProblemDetailsSchema('PublicMediaNotFoundProblem', 404);
export const PublicMediaUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'PublicMediaUnavailableProblem',
  503,
);

const refused = { 'cache-control': Schema.Literal('no-store') };

export const PublicMediaGroup = HttpApiGroup.make('corePublicMedia').add(
  HttpApiEndpoint.get('publicMedia', '/core/media/public/:publicId', {
    error: [
      HttpApiSchema.WithHeaders(PublicMediaNotFoundProblemSchema, refused),
      HttpApiSchema.WithHeaders(PublicMediaUnavailableProblemSchema, refused),
    ],
    params: { publicId: Schema.String },
    success: HttpApiSchema.StreamUint8Array(),
  }),
);
