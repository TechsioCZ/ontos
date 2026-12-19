// expect-count: 2
import { Schema } from 'effect';
export const Routes = Schema.Struct({
  password: Schema.String.pipe(Schema.RedactedFromValue, Schema.toEncoded),
  signingSecrets: Schema.String.pipe(Other.RedactedFromValue, Schema.NonEmptyArray).check(Schema.isMaxLength(2)),
});
