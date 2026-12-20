import { Schema } from 'effect';

/** The source did not deliver the image now: unreachable, too slow, a redirect or another status than 200. */
export class SymmyImageUnavailable extends Schema.TaggedError<SymmyImageUnavailable>()('SymmyImageUnavailable', {
  cause: Schema.optionalKey(Schema.Defect()),
  status: Schema.optionalKey(Schema.Number),
}) {}
