import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import { StorefrontApplicationIdentitySchema } from '@app/storefront-url-contracts';
import { Config, Effect, Option, Redacted, Schema } from 'effect';

import { searchConsumerCredentialLayer } from './search-consumer-credential.ts';

/** One managed key per Tenant. The signed storefront relay identifies each registration. */
const CREDENTIALS_VARIABLE = 'ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS';
const SHELL_GATEWAY_VARIABLE = 'ONTOS_SHELL_GATEWAY_BASE_URL';

const CredentialDocumentSchema = Schema.Json.pipe(Schema.Array, Schema.fromJsonString);
const CredentialEntrySchema = Schema.Struct({
  apiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed())),
  principalId: PrincipalIdSchema,
  tenantId: StorefrontApplicationIdentitySchema.fields.tenantId,
});
const decodeDocument = Schema.decodeUnknownOption(CredentialDocumentSchema);
const decodeEntry = Schema.decodeUnknownOption(CredentialEntrySchema, { onExcessProperty: 'error' });

/** The Shell of this deployment: HTTP(S), inside the deployment's network as every module reaches it. */
const ShellUrlSchema = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
      ? undefined
      : 'The URL must be HTTP(S) without credentials, query or fragment',
  ),
);

type ConsumerEntry = typeof CredentialEntrySchema.Type;

/** Each entry is decoded on its own, so one unusable entry never disables another Tenant; two keys of one are none. */
const usableEntries = (document: string): readonly ConsumerEntry[] => {
  const entries = Option.getOrElse(decodeDocument(document), () => []);
  const byTenant = Map.groupBy(
    entries.flatMap((entry) => Option.toArray(decodeEntry(entry))),
    ({ tenantId }) => tenantId,
  );
  return [...byTenant.values()].flatMap(([first, ...others]) =>
    first === undefined || others.length > 0 ? [] : [first],
  );
};

// a value that cannot be read is treated as absent; the configuration failure is not kept, it can repeat the value
const configuredEntries: Effect.Effect<readonly ConsumerEntry[]> = Config.Redacted(CREDENTIALS_VARIABLE).pipe(
  Effect.map((document) => document.pipe(Redacted.value, usableEntries)),
  Effect.catchTag('ConfigError', () => Effect.succeed([])),
);

const configuredShellUrl: Effect.Effect<Option.Option<string>> = Config.schema(
  ShellUrlSchema,
  SHELL_GATEWAY_VARIABLE,
).pipe(
  Effect.map((base) => Option.some(base.href.replace(/\/$/u, ''))),
  Effect.catchTag('ConfigError', () => Effect.succeedNone),
);

export const storefrontAddressConsumer = Effect.gen(function* consumer() {
  const entries = yield* configuredEntries;
  const shellUrl = yield* configuredShellUrl;
  return shellUrl.pipe(
    Option.filter(() => entries.length > 0),
    Option.map((url) => searchConsumerCredentialLayer({ keys: entries, shellUrl: url })),
  );
});
