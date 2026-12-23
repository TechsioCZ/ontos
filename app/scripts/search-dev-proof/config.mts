import { Effect, FileSystem, Option, Result, Schema } from 'effect';
import type { Redacted } from 'effect';

import { check, needOnDev, record } from './report.mts';

/*
 * The DEV proof's inputs, all read from the operator's machine and never printed: the DEV ids and origins
 * (`~/.config/ontos-zerops/dev-config.json`), the staff service accounts with their passwords
 * (`~/.config/ontos-dev/accounts.json`) and the Storefront Client the storefront checks search with
 * (`~/.config/ontos-dev/storefront-search-client.json`, which DEV does not have yet). Every input is decoded through
 * a schema and reported as a `config` check; a password or a client secret only ever lives as a `Redacted` value.
 */

const PHASE = 'config';
const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

export const ZeropsProjectIdSchema = nonEmpty.pipe(Schema.brand('ZeropsProjectId'));
const ProofPrincipalIdSchema = uuid.pipe(Schema.brand('ProofPrincipalId'));
export const ProofTenantIdSchema = uuid.pipe(Schema.brand('ProofTenantId'));
const ProofLegalEntityIdSchema = uuid.pipe(Schema.brand('ProofLegalEntityId'));
const ProofMarketIdSchema = uuid.pipe(Schema.brand('ProofMarketId'));
const ProofStorefrontAppIdSchema = nonEmpty.pipe(Schema.brand('ProofStorefrontAppId'));
const ProofStorefrontApplicationIdSchema = uuid.pipe(Schema.brand('ProofStorefrontApplicationId'));

const DevConfigSchema = Schema.Struct({
  /** STABLE's project: the proof refuses a configuration whose project is it. */
  demoProjectId: ZeropsProjectIdSchema,
  origins: Schema.Struct({ shell: Schema.URLFromString, storefront: Schema.URLFromString }),
  projectId: ZeropsProjectIdSchema,
  schemaVersion: Schema.Literal(1),
});

const AccountEntrySchema = Schema.Struct({
  email: nonEmpty,
  password: Schema.RedactedFromValue(nonEmpty),
  principalId: ProofPrincipalIdSchema,
  tenantSlug: nonEmpty,
});
const TenantEntrySchema = Schema.Struct({
  legalEntityId: ProofLegalEntityIdSchema,
  slug: nonEmpty,
  tenantId: ProofTenantIdSchema,
});
const AccountsFileSchema = Schema.Struct({
  accounts: Schema.Array(AccountEntrySchema),
  tenants: Schema.Array(TenantEntrySchema),
});

/** The Storefront Client a storefront registered on DEV searches with, and what the run publishes its Product on. */
export const StorefrontClientFileSchema = Schema.Struct({
  /** The Storefront Client Principal: `client_id` of the token endpoint. */
  clientId: ProofPrincipalIdSchema,
  /** The market the storefront application is associated with. */
  marketId: ProofMarketIdSchema,
  /** The managed API key of the client Principal: the OAuth client secret. */
  secret: Schema.RedactedFromValue(nonEmpty),
  /** The Selling Legal Entity the client is bound to and the token is issued for. */
  sellingLegalEntityId: ProofLegalEntityIdSchema,
  /** The storefront's external app id, as Storefront Registry registered it. */
  storefrontAppId: ProofStorefrontAppIdSchema,
  /** The id Storefront Registry gave that application. */
  storefrontApplicationId: ProofStorefrontApplicationIdSchema,
});
const OutageClientSchema = Schema.Struct({
  ...StorefrontClientFileSchema.fields,
  productId: uuid.pipe(Schema.brand('OutageProductId')),
  query: nonEmpty,
});
export type StorefrontClient = typeof StorefrontClientFileSchema.Type;

/** Where a peer Storefront Client's storefront stands relative to the run's: another Demo storefront, or the other Tenant's. */
export const PeerScopeSchema = Schema.Literals(['storefront', 'tenant']);
export type PeerScope = typeof PeerScopeSchema.Type;
export const PEER_NEED = {
  storefront:
    '--isolation-client of another Demo storefront (its own client, app id and Storefront Registry application)',
  tenant: "--isolation-client of a storefront of the other Tenant's legal entity",
} as const satisfies Record<PeerScope, string>;
/**
 * The peer a check needs, picked from the repeatable `--isolation-client`: the first file of that scope. A Demo peer
 * must differ from the run's Storefront Client in client, app id and Storefront Registry application. None: the check
 * reports BLOCKED with `PEER_NEED[scope]`.
 */
export const isolationPeer = (
  config: Pick<DevProofConfig, 'demoTenant' | 'isolationClients' | 'otherTenant'>,
  client: StorefrontClient,
  scope: PeerScope,
) =>
  Option.fromUndefinedOr(
    config.isolationClients.find((peer) =>
      scope === 'tenant'
        ? peer.sellingLegalEntityId === config.otherTenant.legalEntityId
        : peer.sellingLegalEntityId === config.demoTenant.legalEntityId &&
          peer.clientId !== client.clientId &&
          peer.storefrontAppId !== client.storefrontAppId &&
          peer.storefrontApplicationId !== client.storefrontApplicationId,
    ),
  );

const DEMO_TENANT = 'ontos-demo';
const OTHER_TENANT = 'ontos-platform-admin';
const AUTHENTICATED = 'authenticated';

/** The six DEV service accounts the proof signs in as, in the order it signs them in. */
export const PROOF_ACCOUNT_KEYS = ['owner', 'sales', 'finance', 'warehouse', 'norole', 'otherTenant'] as const;
export type ProofAccountKey = (typeof PROOF_ACCOUNT_KEYS)[number];

const SessionStateSchema = Schema.Literals(['access_blocked', AUTHENTICATED]);
export type SessionState = typeof SessionStateSchema.Type;

interface AccountDeclaration {
  readonly localPart: string;
  /** The session state the Shell must answer after sign-in. */
  readonly state: SessionState;
  readonly tenant: string;
}

const PROOF_ACCOUNTS = {
  finance: { localPart: 'demo-finance', state: AUTHENTICATED, tenant: DEMO_TENANT },
  norole: { localPart: 'demo-norole', state: 'access_blocked', tenant: DEMO_TENANT },
  otherTenant: { localPart: 'superadmin', state: AUTHENTICATED, tenant: OTHER_TENANT },
  owner: { localPart: 'demo-owner', state: AUTHENTICATED, tenant: DEMO_TENANT },
  sales: { localPart: 'demo-sales', state: AUTHENTICATED, tenant: DEMO_TENANT },
  warehouse: { localPart: 'demo-warehouse', state: AUTHENTICATED, tenant: DEMO_TENANT },
} as const satisfies Record<ProofAccountKey, AccountDeclaration>;

export interface ProofAccount {
  readonly email: string;
  readonly expectedState: SessionState;
  readonly password: Redacted.Redacted;
  readonly principalId: string;
  readonly tenantId: string;
}

export interface ProofTenant {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

export interface DevProofConfig {
  readonly accounts: Readonly<Record<ProofAccountKey, ProofAccount>>;
  readonly demoTenant: ProofTenant;
  /** `--isolation-client`: peer Storefront Clients, each of another Demo storefront or of the other Tenant. */
  readonly isolationClients: readonly StorefrontClient[];
  readonly otherTenant: ProofTenant;
  readonly outageClient?: typeof OutageClientSchema.Type | undefined;
  readonly shellOrigin: string;
  /** The Commerce Storefront API edge's base URL on DEV; the search routes are below `/storefront/v1`. */
  readonly storefrontApi: string;
  readonly storefrontClient: Option.Option<StorefrontClient>;
}

export interface ConfigPaths {
  readonly accounts: string;
  readonly devConfig: string;
  readonly isolationClients?: readonly string[];
  readonly outageClient?: Option.Option<string>;
  readonly outPath: string;
  readonly storefrontApi: Option.Option<string>;
  readonly storefrontClient: string;
}

/** The permission bits of group and others: any of them set on a secret file is a misconfiguration. */
const GROUP_AND_OTHER_BITS = 0o100;
const privateMode = (mode: number) => mode % GROUP_AND_OTHER_BITS === 0;

type ReadOutcome<A> =
  | { readonly reason: 'absent' | 'invalid' | 'unreadable' | 'unsafe' }
  | { readonly reason: 'read'; readonly value: A };

const failed = (step: string, expected: string, path: string) =>
  record(check(PHASE, step, 'FAIL', { expected, fields: { path } }));

export const readJson = <A, I>(step: string, path: string, schema: Schema.Codec<A, I>, secret: boolean) =>
  Effect.gen(function* readInput() {
    const fileSystem = yield* FileSystem.FileSystem;
    const info = yield* Effect.option(fileSystem.stat(path));
    if (Option.isNone(info)) {
      return { reason: 'absent' } satisfies ReadOutcome<A>;
    }
    if (secret && !privateMode(info.value.mode)) {
      yield* failed(
        step,
        `a file only its owner can read (mode 600), not ${(info.value.mode % 0o1000).toString(8)}`,
        path,
      );
      return { reason: 'unsafe' } satisfies ReadOutcome<A>;
    }
    const text = yield* Effect.option(fileSystem.readFileString(path));
    if (Option.isNone(text)) {
      yield* failed(step, 'a readable file', path);
      return { reason: 'unreadable' } satisfies ReadOutcome<A>;
    }
    // The decoding issue is not printed: it could quote a secret member of the file.
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text.value));
    if (Result.isFailure(decoded)) {
      yield* failed(step, 'a file of the documented shape', path);
      return { reason: 'invalid' } satisfies ReadOutcome<A>;
    }
    return { reason: 'read', value: decoded.success } satisfies ReadOutcome<A>;
  });

const readDevConfig = (path: string) =>
  Effect.gen(function* devConfig() {
    const step = 'DEV ids and origins';
    const read = yield* readJson(step, path, DevConfigSchema, false);
    if (read.reason === 'absent') {
      yield* failed(step, 'the DEV config file', path);
    }
    if (read.reason !== 'read') {
      return Option.none<string>();
    }
    const { demoProjectId, origins, projectId } = read.value;
    const { shell } = origins;
    if (projectId === demoProjectId) {
      yield* record(check(PHASE, step, 'FAIL', { expected: 'the DEV project, never STABLE', fields: { projectId } }));
      return Option.none<string>();
    }
    if (shell.protocol !== 'https:' || shell.pathname !== '/' || shell.search !== '') {
      yield* record(
        check(PHASE, step, 'FAIL', { expected: 'a bare https Shell origin', fields: { shell: shell.href } }),
      );
      return Option.none<string>();
    }
    yield* record(check(PHASE, step, 'PASS', { fields: { projectId, shell: shell.origin } }));
    return Option.some(shell.origin);
  });

interface AccountsRead {
  readonly accounts: Readonly<Record<ProofAccountKey, ProofAccount>>;
  readonly demoTenant: ProofTenant;
  readonly otherTenant: ProofTenant;
}

const readAccounts = (path: string, shellOrigin: string) =>
  Effect.gen(function* accounts() {
    const step = 'DEV service accounts';
    const read = yield* readJson(step, path, AccountsFileSchema, true);
    if (read.reason === 'absent') {
      yield* failed(step, 'the DEV accounts file', path);
    }
    if (read.reason !== 'read') {
      return Option.none<AccountsRead>();
    }
    const { accounts: entries, tenants } = read.value;
    const demoTenant = tenants.find(({ slug }) => slug === DEMO_TENANT);
    const otherTenant = tenants.find(({ slug }) => slug === OTHER_TENANT);
    if (demoTenant === undefined || otherTenant === undefined) {
      yield* failed(step, `tenants ${DEMO_TENANT} and ${OTHER_TENANT}`, path);
      return Option.none<AccountsRead>();
    }
    const domain = new URL(shellOrigin).hostname;
    const accountOf = (key: ProofAccountKey): Option.Option<ProofAccount> => {
      const { localPart, state, tenant } = PROOF_ACCOUNTS[key];
      const email = `${localPart}@${domain}`;
      const entry = entries.find((account) => account.email === email && account.tenantSlug === tenant);
      return entry === undefined
        ? Option.none()
        : Option.some({
            email,
            expectedState: state,
            password: entry.password,
            principalId: entry.principalId,
            tenantId: tenant === DEMO_TENANT ? demoTenant.tenantId : otherTenant.tenantId,
          });
    };
    const found = Option.all({
      finance: accountOf('finance'),
      norole: accountOf('norole'),
      otherTenant: accountOf('otherTenant'),
      owner: accountOf('owner'),
      sales: accountOf('sales'),
      warehouse: accountOf('warehouse'),
    });
    if (Option.isNone(found)) {
      const missing = PROOF_ACCOUNT_KEYS.filter((key) => Option.isNone(accountOf(key)));
      yield* record(
        check(PHASE, step, 'FAIL', {
          expected: 'every proof account with its password in its tenant',
          fields: { missing: missing.join(', ') },
        }),
      );
      return Option.none<AccountsRead>();
    }
    yield* record(
      check(PHASE, step, 'PASS', {
        fields: {
          accounts: PROOF_ACCOUNT_KEYS.length,
          demoTenant: demoTenant.tenantId,
          otherTenant: otherTenant.tenantId,
        },
      }),
    );
    return Option.some<AccountsRead>({
      accounts: found.value,
      demoTenant: { legalEntityId: demoTenant.legalEntityId, tenantId: demoTenant.tenantId },
      otherTenant: { legalEntityId: otherTenant.legalEntityId, tenantId: otherTenant.tenantId },
    });
  });

/** A further DEV service account the proof signs in as: its email and the session state it must reach. */
export interface NamedAccount {
  readonly email: string;
  readonly state: SessionState;
}

/**
 * Further DEV service accounts by email (the storefront tenants' proof staff), read from the same accounts file as the
 * proof accounts, each in the tenant the file names for it; none when the file or an account or its tenant is missing.
 */
export const loadNamedAccounts = (path: string, wanted: readonly NamedAccount[]) =>
  Effect.gen(function* namedAccounts() {
    const step = 'DEV storefront tenant accounts';
    const read = yield* readJson(step, path, AccountsFileSchema, true);
    if (read.reason === 'absent') {
      yield* failed(step, 'the DEV accounts file', path);
    }
    if (read.reason !== 'read') {
      return Option.none<readonly ProofAccount[]>();
    }
    const { accounts, tenants } = read.value;
    const found = wanted.map(({ email, state }) => {
      const entry = accounts.find((account) => account.email === email);
      const tenant = tenants.find(({ slug }) => slug === entry?.tenantSlug);
      return entry === undefined || tenant === undefined
        ? Option.none<ProofAccount>()
        : Option.some<ProofAccount>({
            email,
            expectedState: state,
            password: entry.password,
            principalId: entry.principalId,
            tenantId: tenant.tenantId,
          });
    });
    const all = Option.all(found);
    const missing = wanted.filter((_, index) => Option.isNone(found[index] ?? Option.none()));
    yield* record(
      check(PHASE, step, Option.isSome(all) ? 'PASS' : 'FAIL', {
        expected: 'every account with its password and its tenant in the accounts file',
        fields: { accounts: wanted.length, missing: missing.map(({ email }) => email).join(', ') || 'none' },
      }),
    );
    return all;
  });

export const STOREFRONT_CLIENT_NEED =
  'A Storefront Client on DEV for the OntOS Demo tenant: a service Principal registered with `pnpm storefront:client ' +
  'register` (its Core storefront workloads need the administrative database, so it runs as a DEV workflow mode), ' +
  'bound in Storefront Registry to a registered B2C storefront application that Market Catalog associates with a market ' +
  'and whose Commerce Search configuration is activated and projection enrolled; its managed API key and ids written ' +
  'to ~/.config/ontos-dev/storefront-search-client.json (600: clientId, secret, storefrontAppId, ' +
  'storefrontApplicationId, marketId, sellingLegalEntityId).';

const readStorefrontClient = (path: string, step = 'storefront client') =>
  Effect.gen(function* storefrontClient() {
    const read = yield* readJson(step, path, StorefrontClientFileSchema, true);
    if (read.reason === 'absent') {
      yield* record(
        check(PHASE, step, 'MISSING', { expected: 'a registered DEV Storefront Client', fields: { path } }),
      );
      yield* needOnDev(STOREFRONT_CLIENT_NEED);
    }
    if (read.reason !== 'read') {
      return Option.none<StorefrontClient>();
    }
    const { clientId, sellingLegalEntityId, storefrontAppId } = read.value;
    yield* record(check(PHASE, step, 'PASS', { fields: { clientId, sellingLegalEntityId, storefrontAppId } }));
    return Option.some(read.value);
  });

const parentOf = (path: string) => {
  const slash = path.lastIndexOf('/');
  if (slash === -1) {
    return '.';
  }
  return slash === 0 ? '/' : path.slice(0, slash);
};

const checkOutPath = (outPath: string) =>
  Effect.gen(function* outDirectory() {
    const fileSystem = yield* FileSystem.FileSystem;
    const exists = yield* fileSystem.exists(parentOf(outPath)).pipe(Effect.orElseSucceed(() => false));
    yield* record(
      check(PHASE, 'report path', exists ? 'PASS' : 'FAIL', {
        expected: 'an existing directory for --out',
        fields: { out: outPath },
      }),
    );
    return exists;
  });

/** The edge's base URL without a trailing slash, or none when it is not an https URL. */
const storefrontBase = (candidate: string) =>
  Schema.decodeUnknownOption(Schema.URLFromString)(candidate).pipe(
    Option.flatMap((url) => {
      if (url.protocol !== 'https:' || url.search !== '') {
        return Option.none();
      }
      const { href } = url;
      return Option.some(href.endsWith('/') ? href.slice(0, -1) : href);
    }),
  );

/** Reads and validates every input; none when a check failed that the run cannot go past. */
export const loadConfig = (paths: ConfigPaths) =>
  Effect.gen(function* config() {
    const outOk = yield* checkOutPath(paths.outPath);
    const shellOrigin = yield* readDevConfig(paths.devConfig);
    if (Option.isNone(shellOrigin)) {
      return Option.none<DevProofConfig>();
    }
    const candidate = Option.getOrElse(paths.storefrontApi, () => `${shellOrigin.value}/commerce-storefront-api-api`);
    const storefrontApi = storefrontBase(candidate);
    yield* record(
      check(PHASE, 'storefront API edge', Option.isSome(storefrontApi) ? 'PASS' : 'FAIL', {
        expected: 'an https base URL of the Commerce Storefront API edge',
        fields: { storefrontApi: candidate },
      }),
    );
    const accounts = yield* readAccounts(paths.accounts, shellOrigin.value);
    if (Option.isNone(accounts) || Option.isNone(storefrontApi) || !outOk) {
      return Option.none<DevProofConfig>();
    }
    const outagePath = Option.getOrUndefined(paths.outageClient ?? Option.none<string>());
    const outage =
      outagePath === undefined
        ? undefined
        : yield* readJson('dedicated outage client', outagePath, OutageClientSchema, true);
    const storefrontClient = yield* readStorefrontClient(paths.storefrontClient);
    const isolationClients = [];
    for (const path of paths.isolationClients ?? []) {
      const peer = yield* readStorefrontClient(path, 'isolation client');
      if (Option.isSome(peer)) {
        isolationClients.push(peer.value);
      }
    }
    return Option.some<DevProofConfig>({
      ...accounts.value,
      isolationClients,
      outageClient: outage?.reason === 'read' ? outage.value : undefined,
      shellOrigin: shellOrigin.value,
      storefrontApi: storefrontApi.value,
      storefrontClient,
    });
  });
