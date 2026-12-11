import { Schema } from 'effect';

export class ConfigurationNotFound extends Schema.TaggedError<ConfigurationNotFound>()('CONFIGURATION_NOT_FOUND', {
  id: Schema.String,
}) {}
