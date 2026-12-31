/**
 * The Customer Configuration of the Inventory-qualified slice (#1935, decision H5). Its owner statement is Inventory's
 * Current backend configuration for the Tenant's Customer Configuration, asked through the declared call this module
 * makes to Inventory (the product owner approved that one Lean-Core edge). A statement that is missing, of another
 * Tenant, for another Customer Configuration, or dated after the operation is no evidence at all.
 *
 * The Customer Configuration asked about is this deployment's setting, one per Tenant: none or two for a Tenant is no
 * configuration, never a guess. It is never taken from the request.
 */
import { trustedNow } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { callAnswer } from '@app/core-runtime/sdk';
import type {
  InventoryBackendConfigurationCurrentRequest,
  InventoryBackendConfigurationCurrentResponse,
} from '@app/inventory-contracts/inventory-backend-configuration-current';
import { CustomerConfigurationIdSchema } from '@app/inventory-contracts/domain/inventory-backend-configuration';
import { Config, DateTime, Effect, Option, Schema } from 'effect';

/** What states the Customer Configuration of a Tenant: its id and the owner provenance of that statement. */
export interface CurrentCustomerConfiguration {
  readonly customerConfigurationId: string;
  readonly evidenceRef: string;
  readonly observedAt: DateTime.Utc;
}

/** The instant of an owner statement in the encoding of the qualified slice. */
export const formatStatedAt = (observedAt: DateTime.Utc): string => DateTime.formatIso(observedAt);

/** The Tenant's Customer Configuration as its owner states it now, or none; never a guess. */
export interface InventoryCustomerConfigurationSource {
  readonly current: (tenantId: string) => Effect.Effect<Option.Option<CurrentCustomerConfiguration>>;
}

/** The fields of Inventory's Current backend configuration this module reads. */
export interface InventoryBackendConfigurationStatement {
  readonly configurationId: string;
  readonly customerConfigurationId: string;
  readonly revision: number;
  readonly selectedAt: DateTime.Utc;
  readonly tenantId: string;
}

/**
 * The owner statement as evidence for the asked Tenant and Customer Configuration. Anything that does not state
 * exactly them, as already selected, is `none`.
 */
export const customerConfigurationEvidence = (
  asked: { readonly customerConfigurationId: string; readonly tenantId: string },
  statement: InventoryBackendConfigurationStatement,
  now: DateTime.Utc,
): Option.Option<CurrentCustomerConfiguration> =>
  statement.tenantId === asked.tenantId &&
  statement.customerConfigurationId === asked.customerConfigurationId &&
  DateTime.isLessThanOrEqualTo(statement.selectedAt, now)
    ? Option.some({
        customerConfigurationId: asked.customerConfigurationId,
        evidenceRef: `inventory:backend-configuration:${statement.configurationId}:r${statement.revision}`,
        observedAt: now,
      })
    : Option.none();

/** One call to Inventory's Current backend configuration, as a Read of this module makes it. */
export type InventoryBackendConfigurationCall = (
  request: InventoryBackendConfigurationCurrentRequest,
) => Effect.Effect<CallOutcome<InventoryBackendConfigurationCurrentResponse>>;

const TenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));
const customerConfigurations = Config.schema(
  Schema.Struct({ customerConfigurationId: CustomerConfigurationIdSchema, tenantId: TenantIdSchema }).pipe(
    Schema.Array,
    Schema.fromJsonString,
  ),
  'ONTOS_CUSTOMER_CONTEXT_CUSTOMER_CONFIGURATIONS',
);

/** Exactly one Customer Configuration per Tenant; none, two or an unusable setting is none, never a guess. */
export const configuredCustomerConfigurationOf = (tenantId: string) =>
  customerConfigurations.pipe(
    Effect.map((entries) => {
      const matching = entries.filter((entry) => String(entry.tenantId) === tenantId);
      return matching.length === 1
        ? Option.fromUndefinedOr(matching[0]?.customerConfigurationId)
        : Option.none<string>();
    }),
    Effect.tapError(({ _tag }) =>
      Effect.logError('The Customer Context Customer Configuration setting is unusable', { failure: _tag }),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** The statement a call answered, as evidence for exactly the asked Tenant and Customer Configuration, or none. */
const evidenceOfAnswer = Effect.fn('InventoryCustomerConfiguration.evidence')(function* evidenceOfAnswer(
  asked: { readonly customerConfigurationId: string; readonly tenantId: string },
  outcome: CallOutcome<InventoryBackendConfigurationCurrentResponse>,
) {
  const answer = callAnswer(outcome);
  const selectedAt = answer.pipe(Option.flatMap(({ configuration }) => DateTime.make(configuration.selectedAt)));
  if (Option.isNone(answer) || Option.isNone(selectedAt)) {
    return Option.none<CurrentCustomerConfiguration>();
  }
  const observedAt = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(observedAt)) {
    return Option.none<CurrentCustomerConfiguration>();
  }
  const { configuration } = answer.value;
  return customerConfigurationEvidence(
    asked,
    {
      configurationId: configuration.configurationId,
      customerConfigurationId: configuration.customerConfigurationId,
      revision: configuration.revision,
      selectedAt: DateTime.toUtc(selectedAt.value),
      tenantId: configuration.tenantId,
    },
    observedAt.value,
  );
});

/**
 * The statement of Inventory's Current backend configuration for the Tenant's configured Customer Configuration, taken
 * as evidence only when it states exactly that Tenant and Customer Configuration as already selected. An owner that does
 * not answer, a setting that is not exactly one and every other statement are `none` (the slice is then unavailable).
 * The call runs before any transaction opens.
 */
export const inventoryCustomerConfigurationSource = Effect.fn('InventoryCustomerConfiguration.source')(
  function* inventoryCustomerConfigurationSource(
    tenantId: string,
    call: InventoryBackendConfigurationCall,
  ): Effect.fn.Return<InventoryCustomerConfigurationSource> {
    const configured = (yield* configuredCustomerConfigurationOf(tenantId)).pipe(
      Option.flatMap(Schema.decodeUnknownOption(CustomerConfigurationIdSchema)),
    );
    const evidence = Option.isNone(configured)
      ? Option.none<CurrentCustomerConfiguration>()
      : yield* call({ customerConfigurationId: configured.value }).pipe(
          Effect.flatMap((outcome) =>
            evidenceOfAnswer({ customerConfigurationId: configured.value, tenantId }, outcome),
          ),
        );
    return { current: (asked) => Effect.succeed(asked === tenantId ? evidence : Option.none()) };
  },
);
