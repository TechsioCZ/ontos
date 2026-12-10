import { Schema } from 'effect';

export class ConfigurationPersistenceUnavailable extends Schema.TaggedError<ConfigurationPersistenceUnavailable>()(
  'CONFIGURATION_PERSISTENCE_UNAVAILABLE',
  { cause: Schema.Unknown },
) {}
