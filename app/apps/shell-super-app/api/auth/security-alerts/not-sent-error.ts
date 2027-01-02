import { Schema } from 'effect';

/** `reason` is the kind of failure alone: a provider's own answer can repeat the address. */
export class SecurityAlertNotSent extends Schema.TaggedError<SecurityAlertNotSent>()('SecurityAlertNotSent', {
  reason: Schema.String,
}) {}
