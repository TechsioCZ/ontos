import { Schema } from 'effect';

/** A system Action the worker could not run: refused to its workload, or not answering now. */
export class SystemActionUnavailable extends Schema.TaggedError<SystemActionUnavailable>()('SystemActionUnavailable', {
  /** The failure's own tag, never its message or values. */
  failure: Schema.String,
  /** Whether the workload is refused, so a repeat cannot succeed until an operator changes its enrollment or access. */
  refused: Schema.Boolean,
  workload: Schema.String,
}) {}
