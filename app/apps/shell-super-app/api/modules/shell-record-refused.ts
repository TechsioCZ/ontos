import { Schema } from 'effect';

/** The owner's detail read refused the record to the caller, or has no such record. */
export class ShellRecordRefusedError extends Schema.TaggedError<ShellRecordRefusedError>()('ShellRecordRefusedError', {
  outcome: Schema.Literals(['forbidden', 'not_found']),
}) {}
