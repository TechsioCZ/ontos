import { Schema } from 'effect';

export class NativeProfileExportFixturePrerequisiteError extends Schema.TaggedError<NativeProfileExportFixturePrerequisiteError>()(
  'NativeProfileExportFixturePrerequisiteError',
  { cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())), reason: Schema.String },
) {}
