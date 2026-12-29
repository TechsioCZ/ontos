import type { OperationalScope } from '@app/core-runtime';
import { CustomerConfigurationIdSchema } from '@app/inventory/launch-scope';
import { Config, Effect, Option, Schema } from 'effect';

const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));
const customerConfigurations = Schema.Struct({
  customerConfigurationId: CustomerConfigurationIdSchema,
  tenantId: TenantIdSchema,
}).pipe(Schema.Array, Schema.fromJsonString, (input) =>
  Config.schema(input, 'ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS'),
);

/** Exactly one Customer Configuration per Tenant; none or two is no configuration, never a guess. */
export const availabilityCustomerConfigurationFor = ({ tenantId }: OperationalScope) =>
  customerConfigurations.pipe(
    Effect.map((entries) => {
      const matching = entries.filter((entry) => String(entry.tenantId) === tenantId);
      return matching.length === 1
        ? Option.fromUndefinedOr(matching[0]?.customerConfigurationId)
        : Option.none<typeof CustomerConfigurationIdSchema.Type>();
    }),
    Effect.tapError(({ _tag }) =>
      Effect.logError('The Availability Customer Configuration setting is unusable', { failure: _tag }),
    ),
    Effect.orElseSucceed(() => Option.none<typeof CustomerConfigurationIdSchema.Type>()),
  );
