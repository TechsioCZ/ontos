import { Schema } from 'effect';
export const Routes = Schema.Struct({
  signingSecrets: Schema.String.pipe(Schema.RedactedFromValue, Schema.NonEmptyArray).check(Schema.isMaxLength(2)),
});
