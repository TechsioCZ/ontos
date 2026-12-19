import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import { Effect, Option, Redacted, Schema } from 'effect';

import { signingKeyOf } from './signing-secret.ts';

/**
 * The deployment's inbound callback routes (#1651, #1652), from `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS`: a JSON list of
 * `{routeKey, accountRef, environment, tenantId, signingSecrets}`. A route is one webhook endpoint of one
 * provider account for one Tenant, and it is the ONLY source of a callback's account, environment and Tenant. The routes
 * of former accounts stay listed after a switch, so their late callbacks still verify. Two secrets are listed while one
 * is rotated; a revoked one is removed.
 *
 * The inbound side and the sender cross-check (#1638) read this one list, so nothing is sent for an account whose
 * callbacks would be refused. An entry that cannot be used without doubt gives no route. Failures are said with a closed
 * code and the variable's name: never a value.
 */

export const PROVIDER_WEBHOOKS_VARIABLE = 'ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS';

/**
 * A deployment reference nothing resolved, e.g. to a secret nobody created yet. A deployment that always references the
 * variable passes the reference's own text on, so it counts as the variable not set: no route, and no cross-check that
 * only a secret nobody can have written could satisfy.
 */
const UNRESOLVED_REFERENCE = /^\$\{[^}]*\}$/u;
export const isUnsetReference = (variable: Redacted.Redacted) =>
  UNRESOLVED_REFERENCE.test(Redacted.value(variable).trim());

const { accountRef: AccountRefSchema, environment: EnvironmentSchema } = ProviderBindingSchema.fields;

/** One secret in use and one being retired: the overlap Resend's own secret rotation gives. */
const MAXIMUM_SIGNING_SECRETS = 2;

const RouteEntrySchema = Schema.Struct({
  accountRef: AccountRefSchema,
  environment: EnvironmentSchema,
  /** The opaque path segment of the endpoint: the same closed alphabet and length as an account reference. */
  routeKey: AccountRefSchema,
  /** The current secret and, while it is rotated, the previous one (#1651 GOLD F7): never an open list of old secrets. */
  signingSecrets: Schema.String.pipe(Schema.RedactedFromValue, Schema.NonEmptyArray).check(
    Schema.isMaxLength(MAXIMUM_SIGNING_SECRETS),
  ),
  tenantId: ObservationTenantIdSchema,
});
export type ResendWebhookRoute = typeof RouteEntrySchema.Type;

/** The usable routes of the variable, and the Tenants in lower case that an unusable entry names. */
export interface ResendWebhookConfiguration {
  readonly refusedTenants: ReadonlySet<string>;
  readonly routes: readonly ResendWebhookRoute[];
}

const NO_ROUTES: ResendWebhookConfiguration = { refusedTenants: new Set(), routes: [] };

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
const decodeEntry = Schema.decodeUnknownOption(RouteEntrySchema, { onExcessProperty: 'error' });
/** The Tenant an entry names, read apart from the rest of it, so an entry that is unusable still says whose it is. */
const decodeNamedTenant = Schema.decodeUnknownOption(Schema.Struct({ tenantId: ObservationTenantIdSchema }));

const report = (code: string) =>
  Effect.logError(code).pipe(Effect.annotateLogs({ variable: PROVIDER_WEBHOOKS_VARIABLE }));

const accountOf = ({ accountRef, environment }: ResendWebhookRoute) => [accountRef, environment].join('\n');

/** The secrets two different accounts or environments both list: a callback of one would verify as the other's. */
const secretsOfSeveralAccounts = (routes: readonly ResendWebhookRoute[]): ReadonlySet<string> => {
  const accounts = new Map<string, Set<string>>();
  for (const route of routes) {
    for (const secret of route.signingSecrets) {
      const value = Redacted.value(secret);
      accounts.set(value, (accounts.get(value) ?? new Set()).add(accountOf(route)));
    }
  }
  return new Set([...accounts].flatMap(([secret, of]) => (of.size > 1 ? [secret] : [])));
};

/**
 * The routes the variable's text gives, and the Tenants an unusable entry names in lower case. An entry that cannot be used
 * stops only the Tenant it names (AD-9); one that names none stops nobody. A text that is no list at all gives no route.
 */
export const resendWebhookConfigurationIn = Effect.fnUntraced(function* configurationIn(
  variable: Redacted.Redacted,
): Effect.fn.Return<ResendWebhookConfiguration> {
  if (isUnsetReference(variable)) {
    return NO_ROUTES;
  }
  const document = variable.pipe(Redacted.value, decodeDocument);
  if (Option.isNone(document)) {
    yield* report('PROVIDER_WEBHOOKS_UNREADABLE');
    return NO_ROUTES;
  }
  const decoded = document.value.map((entry) => ({
    entry,
    route: Option.filter(decodeEntry(entry), (route) =>
      route.signingSecrets.every((secret) => signingKeyOf(secret).length > 0),
    ),
  }));
  const unusable = decoded.filter(({ route }) => Option.isNone(route));
  if (unusable.length > 0) {
    yield* report('PROVIDER_WEBHOOK_UNUSABLE');
  }
  const refusedTenants = new Set(
    unusable.flatMap(({ entry }) =>
      Option.toArray(decodeNamedTenant(entry)).map(({ tenantId }) => tenantId.toLowerCase()),
    ),
  );
  const routes = decoded.flatMap(({ route }) => Option.toArray(route));
  const shared = secretsOfSeveralAccounts(routes);
  if (shared.size > 0) {
    yield* report('PROVIDER_WEBHOOK_SECRET_SHARED');
  }
  const byKey = Map.groupBy(routes, ({ routeKey }) => routeKey);
  if ([...byKey.values()].some((own) => own.length > 1)) {
    yield* report('PROVIDER_WEBHOOK_AMBIGUOUS');
  }
  return {
    refusedTenants,
    routes: routes.filter(
      (route) =>
        byKey.get(route.routeKey)?.length === 1 &&
        !route.signingSecrets.some((secret) => shared.has(Redacted.value(secret))),
    ),
  };
});

/** The routes the variable's text gives; none of an unreadable one. */
export const resendWebhookRoutesIn = (variable: Redacted.Redacted) =>
  resendWebhookConfigurationIn(variable).pipe(Effect.map(({ routes }) => routes));
