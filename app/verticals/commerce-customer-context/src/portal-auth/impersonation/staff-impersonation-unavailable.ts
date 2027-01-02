import { Schema } from 'effect';

export class StaffImpersonationUnavailable extends Schema.TaggedError<StaffImpersonationUnavailable>()(
  'StaffImpersonationUnavailable',
  { operation: Schema.String },
) {}
