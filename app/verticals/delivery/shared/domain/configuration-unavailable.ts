import { Schema } from 'effect';

export class DeliveryConfigurationUnavailable extends Schema.TaggedError<DeliveryConfigurationUnavailable>()(
  'DeliveryConfigurationUnavailable',
  {
    code: Schema.Literal('delivery_configuration_unavailable'),
    reason: Schema.String,
  },
) {}
