import { problemDetailsContentType, problemDetailsFields } from '@app/shared-contracts/problem-details';
import { HttpApiSchema } from '@modern-js/bff-effect/effect-client';
import { Effect, Schema } from 'effect';

const conflictStatus = 409;
const conflictFields = {
  actualRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  code: Schema.Literal('binding_revision_conflict'),
};

export class StorefrontClientBindingRevisionConflict extends Schema.TaggedError<StorefrontClientBindingRevisionConflict>()(
  'StorefrontClientBindingRevisionConflict',
  conflictFields,
) {}

export const StorefrontClientBindingRevisionConflictProblemSchema = Schema.TaggedStruct(
  'StorefrontClientBindingRevisionConflictProblem',
  {
    ...problemDetailsFields,
    ...conflictFields,
    status: Schema.Literal(conflictStatus).pipe(Schema.withConstructorDefault(Effect.succeed(conflictStatus))),
  },
).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(conflictStatus));

export const mapStorefrontClientBindingRevisionConflictProblem = (conflict: StorefrontClientBindingRevisionConflict) =>
  StorefrontClientBindingRevisionConflictProblemSchema.make({
    actualRevision: conflict.actualRevision,
    code: conflict.code,
    detail: 'The binding revision changed. Read the current revision before submitting a new change.',
    title: 'Storefront client binding revision conflict',
    type: 'https://ontos.dev/problems/storefront-client-binding-revision-conflict',
  });
