import { Schema } from 'effect';

export class InvalidConfigurationWrite extends Schema.TaggedError<InvalidConfigurationWrite>()(
  'INVALID_CONFIGURATION_WRITE',
  {
    reason: Schema.String,
  },
) {}
