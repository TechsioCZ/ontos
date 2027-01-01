import { Schema } from 'effect';
import { TaskRefSchema } from '../resources/task.ts';

/** The applicant already has a pending B2B request: `taskRef` holds it, and nothing new was filed. */
export class B2bRequestAlreadyPending extends Schema.TaggedError<B2bRequestAlreadyPending>()(
  'B2bRequestAlreadyPending',
  {
    code: Schema.Literal('b2b_request_already_pending'),
    reason: Schema.String,
    taskRef: TaskRefSchema,
  },
) {}
