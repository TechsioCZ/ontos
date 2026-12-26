import { Schema } from 'effect';

/** The owners did not answer a read or a change that never took effect: an outage, never a refusal or an empty Cart. */
export class CheckoutUnavailable extends Schema.TaggedError<CheckoutUnavailable>()('CheckoutUnavailable', {}) {}
