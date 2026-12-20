import { ObservationTenantIdSchema, ProviderKeySchema } from '@app/communications-contracts/message-handoff';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import { isCloudflareEmailApiConfigured } from '@app/email-delivery/cloudflare';
import { parseResendEmailDeliveryConfig, RESEND_EMAILS_ENDPOINT } from '@app/email-delivery/resend';
import type { ResendEmailDeliveryConfigValue } from '@app/email-delivery/resend';
import { Effect, Option, Redacted, Schema } from 'effect';

import { isUnsetReference, PROVIDER_WEBHOOKS_VARIABLE, resendWebhookConfigurationIn } from './webhook-routes.ts';
import type { ResendWebhookRoute } from './webhook-routes.ts';

/**
 * The deployment's provider configuration (#1638): which provider account, environment, endpoint, credential and sender a
 * Tenant's messages are submitted with. It comes from the deployment's own variables alone; nothing of a request, a
 * message or a payload can add or change an entry. Whatever cannot be resolved without doubt gives that Tenant NO sender,
 * which the transport answers as a proven non-submission. There is no default sender and no fallback to another entry.
 *
 * Failures are said with one closed code and the name of the variable: never a value, a credential or a parse message.
 */

export const PROVIDER_SENDERS_VARIABLE = 'ONTOS_COMMUNICATIONS_PROVIDER_SENDERS';
export const CONTENT_DIGEST_KEY_VARIABLE = 'ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY';

/** The three variables as their protected text; only an unset one is absent, an empty one is present. */
export interface ProviderVariables {
  readonly digestKey?: Redacted.Redacted | undefined;
  readonly senders?: Redacted.Redacted | undefined;
  readonly webhooks?: Redacted.Redacted | undefined;
}

/**
 * The one origin a credential and a message are sent to (#1638 GOLD F2, #1603 GOLD G): a valid HTTPS URL is no proof that a
 * destination is approved, so an endpoint elsewhere is refused when the configuration is read.
 */
const RESEND_API_ORIGIN = new URL(RESEND_EMAILS_ENDPOINT).origin;
/** RFC 2104 section 3: an HMAC key shorter than the output of the hash (32 bytes for SHA-256) weakens it. */
const MINIMUM_DIGEST_KEY_LENGTH = 32;
/** A credential is sent as a header value; anything but visible ASCII is not sent as itself, or not sent at all. */
const VISIBLE_ASCII = /^[!-~]+$/u;

const {
  accountRef: AccountRefSchema,
  configurationRef: ConfigurationRefSchema,
  digestKeyRef: DigestKeyRefSchema,
  environment: EnvironmentSchema,
} = ProviderBindingSchema.fields;

/** The providers a sender can submit through. Resend is the default; Cloudflare Email Service has no provider callbacks. */
export const SenderProviderSchema = Schema.Literals(['resend', 'cloudflare']);
export type SenderProvider = typeof SenderProviderSchema.Type;

const SenderEntrySchema = Schema.Struct({
  /** For `cloudflare` this is the Cloudflare account id the API token belongs to. */
  accountRef: AccountRefSchema,
  apiKey: Schema.RedactedFromValue(Schema.String),
  /** The account the credential was issued for, as its issuer names it; it must be the entry's own (#1641 GOLD F4). */
  apiKeyAccountRef: Schema.optionalKey(AccountRefSchema),
  configurationRef: ConfigurationRefSchema,
  endpoint: Schema.optionalKey(Schema.String),
  environment: EnvironmentSchema,
  from: Schema.String,
  provider: Schema.optionalKey(SenderProviderSchema),
  sharedAccount: Schema.optionalKey(Schema.Boolean),
  tenantId: ObservationTenantIdSchema,
});
type SenderEntry = typeof SenderEntrySchema.Type;

const DigestKeyEntrySchema = Schema.Struct({
  key: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(MINIMUM_DIGEST_KEY_LENGTH))),
  ref: DigestKeyRefSchema,
});

/** The key under which the content digest of a binding is made, and its name. */
export interface ContentDigestKey {
  readonly key: Redacted.Redacted;
  readonly ref: string;
}

/** The one approved way to submit for one Tenant. */
export interface ProviderSender {
  readonly accountRef: string;
  readonly configurationRef: string;
  readonly delivery: ResendEmailDeliveryConfigValue;
  readonly digestKey: ContentDigestKey;
  readonly environment: string;
  readonly provider: SenderProvider;
  readonly providerKey: typeof ProviderKeySchema.Type;
}

export type ProviderConfiguration =
  /** No provider variable at all: the deployment has no adapter. */
  | { readonly kind: 'NOT_CONFIGURED' }
  /** The usable senders by Tenant id in lower case; a Tenant that is absent cannot be submitted for. */
  | { readonly kind: 'CONFIGURED'; readonly senders: ReadonlyMap<string, ProviderSender> };

const report = (code: string, variable: string) => Effect.logError(code).pipe(Effect.annotateLogs({ variable }));

/** The variable's JSON as the schema reads it, or none: the parse failure names values, so it goes nowhere. */
const read = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, variable: Redacted.Redacted) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema), { onExcessProperty: 'error' })(
    Redacted.value(variable),
  ).pipe(Effect.option);

/** The one name of a provider account in an environment, used for a submission and for what a later callback proves. */
export const providerKeyOf = (provider: SenderProvider, accountRef: string, environment: string) =>
  ProviderKeySchema.make(`${provider}:${accountRef}:${environment}`);

const tenantOf = ({ tenantId }: { readonly tenantId: string }) => tenantId.toLowerCase();

/** The Tenants of every group of entries that share a key and may not share an account. */
const unapprovedSharers = (
  entries: readonly SenderEntry[],
  keyOf: (entry: SenderEntry) => string,
  agrees: (group: readonly SenderEntry[]) => boolean,
): readonly string[] => {
  const groups = Map.groupBy(entries, keyOf);
  return [...groups.values()].flatMap((group) => {
    const tenants = [...new Set(group.map(tenantOf))];
    return tenants.length === 1 || (group.every((entry) => entry.sharedAccount === true) && agrees(group))
      ? []
      : tenants;
  });
};

const oneOf = (values: readonly string[]) => new Set(values).size === 1;

/**
 * The Tenants whose entry stands on an account another Tenant's entry stands on without both saying so. An account is its
 * reference, and also its credential: the same credential under two references is one account written as two.
 */
const unsharedTenants = (entries: readonly SenderEntry[]): ReadonlySet<string> =>
  new Set([
    ...unapprovedSharers(
      entries,
      (entry) => entry.accountRef,
      (group) => oneOf(group.map(({ environment }) => environment)),
    ),
    ...unapprovedSharers(
      entries,
      (entry) => Redacted.value(entry.apiKey),
      (group) => oneOf(group.map(({ accountRef }) => accountRef)),
    ),
  ]);

/** The email transport's own reading of a credential, sender and endpoint, so an entry it would refuse is refused here. */
/** Cloudflare's own reading of the account id and token, and a sender it would not refuse; it has no endpoint to choose. */
const cloudflareDeliveryOf = ({ accountRef, apiKey, endpoint, from }: SenderEntry) =>
  endpoint === undefined &&
  from.trim() !== '' &&
  isCloudflareEmailApiConfigured({ accountId: accountRef, apiToken: apiKey })
    ? Option.some<ResendEmailDeliveryConfigValue>({ apiKey, from: from.trim() })
    : Option.none<ResendEmailDeliveryConfigValue>();

const deliveryOf = (entry: SenderEntry) => {
  if (entry.provider === 'cloudflare') {
    return Effect.succeed(cloudflareDeliveryOf(entry));
  }
  const { apiKey, endpoint, from } = entry;
  const credential = Redacted.value(apiKey);
  // the transport's reading takes an empty value for an unset one, and would put its default endpoint in its place
  if (!VISIBLE_ASCII.test(credential) || endpoint === '') {
    return Effect.succeedNone;
  }
  const environment = { RESEND_API_KEY: credential, RESEND_FROM_EMAIL: from };
  return parseResendEmailDeliveryConfig(
    endpoint === undefined ? environment : { ...environment, RESEND_API_URL: endpoint },
  ).pipe(Effect.option);
};

const accountOf = ({ accountRef, environment, ...entry }: SenderEntry | ResendWebhookRoute) =>
  [tenantOf(entry), accountRef, environment].join('\n');

/** What the callback routes say of the senders: the accounts they serve, and the Tenants an unusable entry names. */
interface WebhookAccounts {
  readonly accounts: ReadonlySet<string>;
  readonly refusedTenants: ReadonlySet<string>;
}

const hasRoute = (entry: SenderEntry, { accounts, refusedTenants }: WebhookAccounts) =>
  accounts.has(accountOf(entry)) && !refusedTenants.has(tenantOf(entry));

const isResendOrigin = (endpoint: ResendEmailDeliveryConfigValue['endpoint']) =>
  new URL(endpoint ?? RESEND_EMAILS_ENDPOINT).origin === RESEND_API_ORIGIN;

const senderOf = Effect.fnUntraced(function* sender(
  entry: SenderEntry,
  digestKey: ContentDigestKey,
  webhookAccounts: Option.Option<WebhookAccounts>,
) {
  // Cloudflare Email Service sends no provider callbacks, so it has no route to be listed in
  if (entry.provider !== 'cloudflare' && Option.isSome(webhookAccounts) && !hasRoute(entry, webhookAccounts.value)) {
    yield* report('PROVIDER_SENDER_WITHOUT_WEBHOOK', PROVIDER_WEBHOOKS_VARIABLE);
    return [];
  }
  if (entry.apiKeyAccountRef === undefined) {
    // A key carries no account of its own: undeclared, nothing can check it is used on its account (#1641 GOLD F4).
    yield* Effect.logWarning('PROVIDER_SENDER_KEY_ACCOUNT_UNDECLARED').pipe(
      Effect.annotateLogs({ variable: PROVIDER_SENDERS_VARIABLE }),
    );
  } else if (entry.apiKeyAccountRef !== entry.accountRef) {
    yield* report('PROVIDER_SENDER_KEY_ACCOUNT_MISMATCH', PROVIDER_SENDERS_VARIABLE);
    return [];
  }
  const delivery = yield* deliveryOf(entry);
  if (Option.isNone(delivery)) {
    yield* report('PROVIDER_SENDER_UNUSABLE', PROVIDER_SENDERS_VARIABLE);
    return [];
  }
  if (entry.provider !== 'cloudflare' && !isResendOrigin(delivery.value.endpoint)) {
    yield* report('PROVIDER_SENDER_ENDPOINT_NOT_ALLOWED', PROVIDER_SENDERS_VARIABLE);
    return [];
  }
  const { accountRef, configurationRef, environment, provider = 'resend' } = entry;
  const providerSender: ProviderSender = {
    accountRef,
    configurationRef,
    delivery: delivery.value,
    digestKey,
    environment,
    provider,
    providerKey: providerKeyOf(provider, accountRef, environment),
  };
  return [[tenantOf(entry), providerSender] as const];
});

const digestKeyOf = Effect.fnUntraced(function* digestKey(
  variable: Redacted.Redacted | undefined,
): Effect.fn.Return<Option.Option<ContentDigestKey>> {
  const entry = variable === undefined ? Option.none() : yield* read(DigestKeyEntrySchema, variable);
  if (Option.isNone(entry)) {
    yield* report('CONTENT_DIGEST_KEY_UNUSABLE', CONTENT_DIGEST_KEY_VARIABLE);
  }
  return entry;
});

/** The accounts a usable callback route names; none when the variable is unset, no account when it gives no route. */
const webhookAccountsOf = Effect.fnUntraced(function* webhookAccounts(variable: Redacted.Redacted | undefined) {
  if (variable === undefined) {
    return Option.none<WebhookAccounts>();
  }
  if (isUnsetReference(variable)) {
    // said once, so a secret that was meant to resolve and does not is seen: sending goes on without any callback route
    yield* Effect.logWarning('PROVIDER_WEBHOOKS_UNSET_REFERENCE').pipe(
      Effect.annotateLogs({ variable: PROVIDER_WEBHOOKS_VARIABLE }),
    );
    return Option.none<WebhookAccounts>();
  }
  const { refusedTenants, routes } = yield* resendWebhookConfigurationIn(variable);
  return Option.some<WebhookAccounts>({ accounts: new Set(routes.map(accountOf)), refusedTenants });
});

const sendersOf = Effect.fnUntraced(function* senders(
  senderVariable: Redacted.Redacted,
  { digestKey: digestVariable, webhooks }: ProviderVariables,
) {
  const entries = yield* read(Schema.Array(SenderEntrySchema), senderVariable);
  if (Option.isNone(entries)) {
    yield* report('PROVIDER_SENDERS_UNREADABLE', PROVIDER_SENDERS_VARIABLE);
  }
  // one after the other, so the codes of a broken deployment are said in one order
  const [digestKey, webhookAccounts] = yield* Effect.all([digestKeyOf(digestVariable), webhookAccountsOf(webhooks)], {
    concurrency: 1,
  });
  if (Option.isNone(entries) || Option.isNone(digestKey)) {
    return new Map<string, ProviderSender>();
  }
  const byTenant = Map.groupBy(entries.value, tenantOf);
  const ambiguous = new Set([...byTenant].flatMap(([tenant, own]) => (own.length > 1 ? [tenant] : [])));
  if (ambiguous.size > 0) {
    yield* report('PROVIDER_SENDER_AMBIGUOUS', PROVIDER_SENDERS_VARIABLE);
  }
  const unshared = unsharedTenants(entries.value);
  if (unshared.size > 0) {
    yield* report('PROVIDER_ACCOUNT_NOT_SHARED', PROVIDER_SENDERS_VARIABLE);
  }
  const candidates = entries.value.filter((entry) => {
    const tenant = tenantOf(entry);
    return !ambiguous.has(tenant) && !unshared.has(tenant);
  });
  const usable = yield* Effect.forEach(candidates, (entry) => senderOf(entry, digestKey.value, webhookAccounts), {
    concurrency: 1,
  });
  return new Map(usable.flat());
});

/**
 * The configuration the deployment's variables give; it never fails, because a broken one is data. Any provider variable,
 * even an empty one or an unresolved reference, says the deployment means to send: without a sender list it is then
 * broken, never without an adapter. Only the webhook cross-check reads an unresolved reference as unset.
 */
export const resolveProviderConfiguration = (variables: ProviderVariables): Effect.Effect<ProviderConfiguration> => {
  const { digestKey, senders, webhooks } = variables;
  if (digestKey === undefined && senders === undefined && webhooks === undefined) {
    return Effect.succeed({ kind: 'NOT_CONFIGURED' });
  }
  const usable =
    senders === undefined || Redacted.value(senders) === ''
      ? report('PROVIDER_SENDERS_MISSING', PROVIDER_SENDERS_VARIABLE).pipe(Effect.as(new Map<string, ProviderSender>()))
      : sendersOf(senders, variables);
  return usable.pipe(Effect.map((resolved): ProviderConfiguration => ({ kind: 'CONFIGURED', senders: resolved })));
};
