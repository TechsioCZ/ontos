import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import { PROVIDER_WEBHOOKS_VARIABLE } from '@app/messaging-adapter/configuration';
import { isResendSigningSecret } from '@app/messaging-adapter/resend-callback';
import { Config, Effect, Option, Redacted, Schema } from 'effect';

/**
 * The deployment's inbound callback routes (#1651, #1652), from `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS`: a JSON list of
 * `{routeKey, accountRef, environment, tenantId, signingSecrets, ingestApiKey}`. A route is one webhook endpoint of one
 * provider account for one Tenant, and it is the ONLY source of a callback's account, environment and Tenant. The routes
 * of former accounts stay listed after a switch, so their late callbacks still verify. Two secrets are listed while one
 * is rotated; a revoked one is removed.
 *
 * An entry that cannot be used without doubt gives no route, which answers as an unknown one. Failures are said with a
 * closed code and the variable's name: never a value.
 */

const VISIBLE_ASCII = /^[!-~]+$/u;

const { accountRef: AccountRefSchema, environment: EnvironmentSchema } = ProviderBindingSchema.fields;

const RouteEntrySchema = Schema.Struct({
  accountRef: AccountRefSchema,
  environment: EnvironmentSchema,
  ingestApiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(VISIBLE_ASCII))),
  /** The opaque path segment of the endpoint: the same closed alphabet and length as an account reference. */
  routeKey: AccountRefSchema,
  signingSecrets: Schema.NonEmptyArray(Schema.RedactedFromValue(Schema.String)),
  tenantId: ObservationTenantIdSchema,
});
export type ResendWebhookRoute = typeof RouteEntrySchema.Type;

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
const decodeEntry = Schema.decodeUnknownOption(RouteEntrySchema, { onExcessProperty: 'error' });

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

const routesIn = Effect.fnUntraced(function* routesIn(variable: Redacted.Redacted) {
  const document = decodeDocument(Redacted.value(variable));
  if (Option.isNone(document)) {
    yield* report('PROVIDER_WEBHOOKS_UNREADABLE');
    return [];
  }
  const decoded = document.value.map((entry) =>
    Option.filter(decodeEntry(entry), (route) => route.signingSecrets.every(isResendSigningSecret)),
  );
  if (decoded.some(Option.isNone)) {
    yield* report('PROVIDER_WEBHOOK_UNUSABLE');
  }
  const routes = decoded.flatMap(Option.toArray);
  const shared = secretsOfSeveralAccounts(routes);
  if (shared.size > 0) {
    yield* report('PROVIDER_WEBHOOK_SECRET_SHARED');
  }
  const byKey = Map.groupBy(routes, ({ routeKey }) => routeKey);
  if ([...byKey.values()].some((own) => own.length > 1)) {
    yield* report('PROVIDER_WEBHOOK_AMBIGUOUS');
  }
  return routes.filter(
    (route) =>
      byKey.get(route.routeKey)?.length === 1 &&
      !route.signingSecrets.some((secret) => shared.has(Redacted.value(secret))),
  );
});

/** The route of one key as the variable states it now; none when it is unknown, unusable or the variable is unset. */
export const resendWebhookRouteOf = Effect.fn('ResendWebhookRoutes.routeOf')(function* routeOf(routeKey: string) {
  const variable = yield* Config.option(Config.Redacted(PROVIDER_WEBHOOKS_VARIABLE)).pipe(
    Effect.catchTag('ConfigError', () =>
      report('PROVIDER_WEBHOOKS_UNREADABLE').pipe(Effect.as(Option.none<Redacted.Redacted>())),
    ),
  );
  if (Option.isNone(variable)) {
    return Option.none<ResendWebhookRoute>();
  }
  const routes = yield* routesIn(variable.value);
  return Option.fromUndefinedOr(routes.find((route) => route.routeKey === routeKey));
});
