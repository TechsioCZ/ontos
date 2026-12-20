#!/usr/bin/env node
import { randomBytes } from 'node:crypto';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import {
  Clock,
  Config,
  Console,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { StorefrontCustomerEnrollmentSchema } from '../../packages/commerce-storefront-api-contracts/src/customer-enrollments.ts';
import { StorefrontClientFileSchema, loadConfig, readJson } from './config.mts';
import type { DevProofConfig, StorefrontClient } from './config.mts';
import {
  EMPTY_SETUP_STATE,
  PortalPrincipalsSchema,
  SETUP_ROLES,
  SetupStateSchema,
  activeRetailProfile,
  assembleCustomers,
  beginSetupRun,
  emailDigest,
} from './customers-setup-state.mts';
import type { SetupPerson, SetupRole, SetupState } from './customers-setup-state.mts';
import { setupPortal } from './customers.mts';
import type { PortalEndpoint } from './customers.mts';
import { exchange, problemOf } from './http.mts';
import { awaitVerificationToken, createInbox, inboxDomain } from './mail-inbox.mts';
import type { InboxLogin } from './mail-inbox.mts';
import { askSearch, emailVerified, signInPerson, signOutPerson, signedOut, verifyEmail } from './portal.mts';
import { ProofRecorderLive } from './report.mts';
import { judgePricedListing } from './retail.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import {
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { classifyAnswer, Outcome } from './outcomes.mts';
import { edgeRequest, issueToken } from './storefront.mts';

/*
 * The Search proof's customer setup on DEV (#1599; rows #1626 #1645 #1691 #1696 #1705). It provisions the requested Commerce
 * Portal people the signed-in rows act as and writes the customers file the proof reads (`customers.mts`). Each person
 * enrolls itself as a Retail customer of the Demo B2C storefront (`customer-enrollments`); the token of its
 * verification e-mail is read from its own mail.tm inbox (`mail-inbox.mts`) and handed to the portal's verification,
 * and the portal must then sign it in. The shopper's Retail profile comes from `/me`. No owner read names a portal
 * person's Principal to staff; only B2B requires `--principals`. A rerun signs the provisioned people in
 * and out and changes nothing else. Passwords, inbox logins, tokens and sessions are never printed; a line names a
 * role, never an address.
 */

const SHOPPER: SetupRole = 'shopper';
const CUSTOMERS = 'customers';
const ADDRESS_PREFIX = 'ontos-search-proof-';
const ENROLLMENTS = '/storefront/v1/customer-enrollments';
const COMPLETE = 'COMPLETE';
const ENDED: ReadonlySet<string> = new Set([COMPLETE, 'RECONCILIATION_REQUIRED', 'TERMINATED']);
const ENROLLMENT_WAIT = Duration.minutes(2);
const POLL = Duration.seconds(3);
const DISPLAY_NAMES = {
  administrator: 'Search proof administrator',
  buyerA: 'Search proof buyer A',
  buyerB: 'Search proof buyer B',
  shopper: 'Search proof shopper',
} as const satisfies Record<SetupRole, string>;
const decodeEnrollment = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontCustomerEnrollmentSchema));
const encodeState = Schema.encodeEffect(Schema.fromJsonString(SetupStateSchema));

class CustomersSetupFailed extends Schema.TaggedError<CustomersSetupFailed>()('CustomersSetupFailed', {
  message: Schema.String,
}) {}

interface SetupContext {
  /** The Demo Storefront Client's token, issued fresh for each request: a provisioning outlives one token. */
  readonly bearer: Effect.Effect<Redacted.Redacted, CustomersSetupFailed, HttpClient.HttpClient>;
  readonly client: StorefrontClient;
  readonly config: DevProofConfig;
  readonly portal: PortalEndpoint;
  readonly state: Ref.Ref<SetupState>;
  readonly statePath: string;
  readonly verificationTimeout: Duration.Duration;
}

interface ShopperReading {
  readonly priced: boolean;
  readonly profileId: Option.Option<string>;
}

/** One line per role and step: a verdict, the role and what was observed; never an address, password or session. */
const report = (verdict: 'BLOCKED' | 'FAIL' | 'MISSING' | 'PASS', subject: string, text: string) =>
  Console.log(`${verdict.padEnd(7)} ${subject.padEnd(13)} ${text}`);

/** A fresh password: 32 random base64url characters and the classes a password policy may ask for. */
const secret = Effect.sync(() => Redacted.make(`${randomBytes(24).toString('base64url')}Aa1!`));

const inboxLogin = (person: SetupPerson): InboxLogin => ({ address: person.email, password: person.inboxPassword });

/** Writes a private file whole: a new mode-600 file renamed over the old one, so no reader sees half of it. */
const writePrivate = (path: string, text: string) =>
  Effect.gen(function* write() {
    const fileSystem = yield* FileSystem.FileSystem;
    const temporary = `${path}.${String(yield* Clock.currentTimeMillis)}.tmp`;
    yield* fileSystem.writeFileString(temporary, text, { flag: 'wx', mode: 0o600 });
    yield* fileSystem.chmod(temporary, 0o600);
    yield* fileSystem.rename(temporary, path);
  });

/** Records the person in the state and writes the state at once, before anything else is asked of DEV. */
const persist = (context: SetupContext, person: SetupPerson) =>
  Effect.gen(function* persistPerson() {
    yield* Ref.update(context.state, (current) => ({
      ...current,
      people: [...current.people.filter(({ role }) => role !== person.role), person],
    }));
    const text = yield* encodeState(yield* Ref.get(context.state)).pipe(Effect.orDie);
    yield* writePrivate(context.statePath, `${text}\n`);
  });

interface DemoBinding {
  readonly demoClient: string;
  readonly demoShop: string;
}

const scopeFailure = () =>
  new CustomersSetupFailed({
    message: 'BLOCKED: expected a Demo B2C listing authenticated for the pinned shop, seller, tenant and client.',
  });

/** Decoding alone is not evidence. The edge must accept this exact bearer before any setup write. */
export const demoBearer = (config: DevProofConfig, client: StorefrontClient, binding: DemoBinding) =>
  Effect.gen(function* authenticate() {
    const demo = config.demoTenant;
    if (
      client.sellingLegalEntityId !== demo.legalEntityId ||
      client.storefrontAppId !== binding.demoShop ||
      client.clientId !== binding.demoClient
    ) {
      return yield* scopeFailure();
    }
    const issued = yield* issueToken(config, client);
    if (Option.isNone(issued.token)) {
      return yield* scopeFailure();
    }
    const token = issued.token.value.access_token;
    const parts = token.split('.');
    const claims = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({
          aud: Schema.Literal(STOREFRONT_API_AUDIENCE),
          principal: Schema.Struct({
            legalEntityId: Schema.Literal(demo.legalEntityId),
            principalId: Schema.Literal(client.clientId),
            tenantId: Schema.Literal(demo.tenantId),
            trustedStorefrontId: Schema.Literal(client.storefrontAppId),
            trustedStorefrontResourceId: Schema.Literal(client.storefrontApplicationId),
          }),
          tokenUse: Schema.Literal(STOREFRONT_ACCESS_TOKEN_USE),
        }),
      ),
    );
    if (
      parts.length !== 3 ||
      !parts.every(Boolean) ||
      parts[1] === undefined ||
      Option.isNone(claims(Buffer.from(parts[1], 'base64url').toString('utf-8')))
    ) {
      return yield* scopeFailure();
    }
    const bearer = Redacted.make(token);
    const answer = yield* exchange(
      yield* HttpClient.HttpClient,
      edgeRequest(config, 'listing', bearer, { limit: 24, locale: STOREFRONT_LOCALE, query: 'nulasetup' }),
    );
    const { outcome } = classifyAnswer('listing', answer);
    if (outcome !== Outcome.Results && outcome !== Outcome.NoResults) {
      return yield* scopeFailure();
    }
    return bearer;
  });

/** One request of the Demo B2C storefront to its edge. Tracing is off: an enrollment carries a password. */
const askAsClient = (context: SetupContext, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* ask() {
    const bearer = yield* context.bearer;
    const http = yield* HttpClient.HttpClient;
    return yield* exchange(
      http,
      request.pipe(HttpClientRequest.bearerToken(bearer), HttpClientRequest.setHeader('ontos-channel', 'B2C')),
    ).pipe(Effect.withTracerEnabled(false));
  });

const newPerson = (role: SetupRole) =>
  Effect.gen(function* create() {
    const domain = yield* inboxDomain;
    if (Option.isNone(domain)) {
      yield* report('FAIL', role, 'mail.tm offers no active domain for a verification inbox');
      return Option.none<SetupPerson>();
    }
    const suffix = yield* Effect.sync(() => randomBytes(4).toString('hex'));
    const email = `${ADDRESS_PREFIX}${role.toLowerCase()}-${suffix}@${domain.value}`;
    const inboxPassword = yield* secret;
    if (!(yield* createInbox({ address: email, password: inboxPassword }))) {
      yield* report('FAIL', role, 'mail.tm refused to create the verification inbox');
      return Option.none<SetupPerson>();
    }
    return Option.some<SetupPerson>({ email, inboxPassword, password: yield* secret, role, verified: false });
  });

const startEnrollment = (context: SetupContext, person: SetupPerson) =>
  Effect.gen(function* start() {
    const answer = yield* askAsClient(
      context,
      HttpClientRequest.post(`${context.config.storefrontApi}${ENROLLMENTS}`).pipe(
        HttpClientRequest.setHeaders({
          'idempotency-key': `${ADDRESS_PREFIX}${person.role}-${emailDigest(person.email).slice(0, 24)}`,
          origin: context.portal.trustedOrigin,
        }),
        HttpClientRequest.bodyJsonUnsafe({
          displayName: DISPLAY_NAMES[person.role],
          email: person.email,
          password: Redacted.value(person.password),
        }),
      ),
    );
    const started = decodeEnrollment(answer.status === 200 || answer.status === 201 ? answer.body : '');
    if (Option.isNone(started)) {
      yield* report(
        'FAIL',
        person.role,
        `enrollment start answered HTTP ${String(answer.status)} ${problemOf(answer)}`,
      );
      return Option.none<string>();
    }
    yield* report('PASS', person.role, `enrollment ${started.value.attemptId} started: ${started.value.state}`);
    return Option.some<string>(started.value.attemptId);
  });

const enrollmentState = (context: SetupContext, attemptId: string) =>
  askAsClient(
    context,
    HttpClientRequest.get(`${context.config.storefrontApi}${ENROLLMENTS}/${encodeURIComponent(attemptId)}`),
  ).pipe(
    Effect.map((answer) =>
      decodeEnrollment(answer.status === 200 ? answer.body : '').pipe(
        Option.filter((enrollment) => enrollment.attemptId === attemptId),
        Option.map(({ state }) => state),
      ),
    ),
  );

const awaitEnrollment = (context: SetupContext, attemptId: string) =>
  Effect.gen(function* awaitState() {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(ENROLLMENT_WAIT);
    let state = Option.none<string>();
    while ((yield* Clock.currentTimeMillis) < deadline) {
      state = yield* enrollmentState(context, attemptId);
      if (ENDED.has(Option.getOrElse(state, () => ''))) {
        return state;
      }
      yield* Effect.sleep(POLL);
    }
    return state;
  });

/** Signs the person in, runs `act` with the session and signs it out on every path; none when the portal refused. */
export const withSession = <A, E, R>(
  context: Pick<SetupContext, 'portal'>,
  person: SetupPerson,
  act: (session: Redacted.Redacted) => Effect.Effect<A, E, R>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* session() {
      const signedIn = yield* signInPerson(context.portal, person);
      if (Option.isNone(signedIn.session)) {
        return Option.none<A>();
      }
      const cookie = signedIn.session.value;
      const result = yield* Effect.exit(restore(Effect.suspend(() => act(cookie))));
      if (!signedOut(yield* signOutPerson(context.portal, cookie))) {
        return yield* new CustomersSetupFailed({ message: `FAIL: ${person.role} session revocation not confirmed.` });
      }
      if (Exit.isFailure(result)) {
        return yield* Effect.failCause(result.cause);
      }
      return Option.some(result.value);
    }),
  );

/** Signs the person in and out once; none while the portal refuses it (an e-mail not yet verified). */
const settleSignedIn = (context: SetupContext, person: SetupPerson) => withSession(context, person, () => Effect.void);

/** Reads the verification token from the person's inbox and hands it to the portal; whether the portal verified it. */
const verifyInbox = (context: SetupContext, person: SetupPerson) =>
  Effect.gen(function* inbox() {
    const token = yield* awaitVerificationToken(inboxLogin(person), context.verificationTimeout);
    if (Option.isNone(token)) {
      const seconds = String(Duration.toSeconds(context.verificationTimeout));
      yield* report('FAIL', person.role, `no verification e-mail arrived within ${seconds} s`);
      return false;
    }
    const answer = yield* verifyEmail(context.portal, token.value);
    const verified = emailVerified(answer);
    const problem = verified ? '' : ` ${problemOf(answer)}`;
    yield* report(
      verified ? 'PASS' : 'FAIL',
      person.role,
      `e-mail verification answered HTTP ${String(answer.status)}${problem}`,
    );
    return verified;
  });

const verifyPerson = (context: SetupContext, person: SetupPerson, attemptId: string) =>
  Effect.gen(function* verify() {
    const before = yield* enrollmentState(context, attemptId);
    if (Option.getOrElse(before, () => '') === COMPLETE) {
      return before;
    }
    // A person an earlier run verified signs in already: its verification token is spent and is not used again.
    if (Option.isNone(yield* settleSignedIn(context, person))) {
      if (!(yield* verifyInbox(context, person))) {
        return Option.none<string>();
      }
      yield* settleSignedIn(context, person);
    }
    return yield* awaitEnrollment(context, attemptId);
  });

const enrollAndVerify = (context: SetupContext, person: SetupPerson) =>
  Effect.gen(function* enroll() {
    const attemptId =
      person.attemptId === undefined ? yield* startEnrollment(context, person) : Option.some(person.attemptId);
    if (Option.isNone(attemptId)) {
      return;
    }
    const enrolled: SetupPerson = { ...person, attemptId: attemptId.value };
    yield* persist(context, enrolled);
    const state = Option.getOrElse(yield* verifyPerson(context, enrolled, attemptId.value), () => 'unanswered');
    if (state !== COMPLETE) {
      yield* report('FAIL', person.role, `enrollment ${attemptId.value} is ${state}, not ${COMPLETE}`);
      return;
    }
    const signedIn = yield* withSession(context, enrolled, () => Effect.void);
    if (Option.isNone(signedIn)) {
      yield* report('FAIL', person.role, 'verified, but the portal refused to sign it in');
      return;
    }
    yield* persist(context, { ...enrolled, verified: true });
    yield* report('PASS', person.role, 'enrolled, e-mail verified, signed in and out');
  });

const ensurePerson = (context: SetupContext, role: SetupRole) =>
  Effect.gen(function* ensure() {
    const known = (yield* Ref.get(context.state)).people.find((person) => person.role === role);
    const person = known === undefined ? yield* newPerson(role) : Option.some(known);
    if (Option.isNone(person)) {
      return;
    }
    if (known === undefined) {
      yield* persist(context, person.value);
    }
    yield* enrollAndVerify(context, person.value);
  });

const retailProfileOf = (context: SetupContext, session: Redacted.Redacted) =>
  askAsClient(
    context,
    HttpClientRequest.get(`${context.config.storefrontApi}/storefront/v1/me`).pipe(
      HttpClientRequest.setHeader('ontos-customer-session', Redacted.value(session)),
    ),
  ).pipe(Effect.map((answer) => activeRetailProfile(answer.status === 200 ? answer.body : '')));

const pricedVerdict = (
  context: SetupContext,
  session: Redacted.Redacted,
  question: { readonly pricedQuery: string; readonly profileId: string },
) =>
  Effect.gen(function* priced() {
    const answer = yield* askSearch(
      {
        bearer: yield* context.bearer,
        channel: 'B2C',
        session: Option.some(session),
        storefrontApi: context.config.storefrontApi,
      },
      'listing',
      {
        limit: 24,
        locale: STOREFRONT_LOCALE,
        query: question.pricedQuery,
        retail: { marketId: context.client.marketId, pricing: 'one_unit', retailProfileId: question.profileId },
      },
    );
    return judgePricedListing(answer).verdict;
  });

/** The shopper's one ACTIVE Retail profile, and whether `--priced-query` shows it a one-unit price. */
const shopperProfile = (context: SetupContext, pricedQuery: string) =>
  Effect.gen(function* shopper() {
    const person = (yield* Ref.get(context.state)).people.find(({ role, verified }) => role === SHOPPER && verified);
    if (
      person?.attemptId === undefined ||
      !Option.contains(yield* enrollmentState(context, person.attemptId), COMPLETE)
    ) {
      return { priced: false, profileId: Option.none() } satisfies ShopperReading;
    }
    const reading = yield* withSession(context, person, (session) =>
      Effect.gen(function* profile() {
        const profileId = yield* retailProfileOf(context, session);
        if (Option.isNone(profileId)) {
          yield* report('FAIL', SHOPPER, '/me lists no single ACTIVE Retail profile on the Demo storefront');
          return { priced: false, profileId } satisfies ShopperReading;
        }
        const verdict = yield* pricedVerdict(context, session, { pricedQuery, profileId: profileId.value });
        yield* report(
          verdict === 'PASS' ? 'PASS' : 'MISSING',
          SHOPPER,
          `the one-unit priced listing of --priced-query is ${verdict}`,
        );
        return { priced: verdict === 'PASS', profileId } satisfies ShopperReading;
      }),
    );
    return Option.getOrElse(reading, (): ShopperReading => ({ priced: false, profileId: Option.none() }));
  });

const provision = (context: SetupContext, pricedQuery: string, business: boolean) =>
  Effect.gen(function* people() {
    for (const role of business ? SETUP_ROLES : [SHOPPER]) {
      yield* ensurePerson(context, role);
    }
    return yield* shopperProfile(context, pricedQuery);
  });

const readState = (path: string) =>
  Effect.gen(function* state() {
    const read = yield* readJson('customers setup state', path, SetupStateSchema, true);
    if (read.reason === 'read') {
      return beginSetupRun(read.value);
    }
    if (read.reason === 'absent') {
      return EMPTY_SETUP_STATE;
    }
    return yield* new CustomersSetupFailed({
      message: `FAIL: the setup state is ${read.reason}; it holds the people's passwords, so it is never replaced.`,
    });
  });

const readPrincipals = (path: Option.Option<string>) =>
  Option.match(path, {
    onNone: () => Effect.succeed<typeof PortalPrincipalsSchema.Type>({}),
    onSome: (file) =>
      readJson('portal principals', file, PortalPrincipalsSchema, false).pipe(
        Effect.map((read): typeof PortalPrincipalsSchema.Type => (read.reason === 'read' ? read.value : {})),
      ),
  });

const reportPrincipals = (state: SetupState, principals: typeof PortalPrincipalsSchema.Type) =>
  Effect.forEach(
    state.people.filter(({ role }) => role !== SHOPPER),
    (person) => {
      const digest = emailDigest(person.email);
      return Option.match(Option.fromUndefinedOr(principals[digest]), {
        onNone: () => report('MISSING', person.role, `no Principal for e-mail digest ${digest} in --principals`),
        onSome: () => report('PASS', person.role, 'B2B Principal supplied'),
      });
    },
    { discard: true },
  );

/** The B2B Storefront Client file, once it proves client_credentials. */
const readB2bClient = (config: DevProofConfig, path: string) =>
  Effect.gen(function* b2bClient() {
    const read = yield* readJson('B2B Storefront Client', path, StorefrontClientFileSchema, true);
    if (read.reason !== 'read') {
      return Option.none<typeof StorefrontClientFileSchema.Encoded>();
    }
    const issued = yield* issueToken(config, read.value);
    yield* report(
      Option.isSome(issued.token) ? 'PASS' : 'FAIL',
      'b2b client',
      `client_credentials answered HTTP ${String(issued.answer.status)}`,
    );
    if (Option.isNone(issued.token)) {
      return Option.none<typeof StorefrontClientFileSchema.Encoded>();
    }
    return Option.some(yield* Schema.encodeEffect(StorefrontClientFileSchema)(read.value).pipe(Effect.orDie));
  });

const writeCustomers = (path: string, text: string) =>
  Effect.gen(function* write() {
    const fileSystem = yield* FileSystem.FileSystem;
    const current = yield* Effect.option(fileSystem.readFileString(path));
    if (Option.getOrElse(current, () => '') === text) {
      yield* report('PASS', CUSTOMERS, `${path} unchanged`);
      return;
    }
    yield* writePrivate(path, text);
    yield* report('PASS', CUSTOMERS, `${path} written (mode 600)`);
  });

interface SetupOptions extends DemoBinding {
  readonly accounts: string;
  readonly authBaseUrl: string;
  readonly b2bClient: string;
  readonly devConfig: string;
  readonly languageTag: string;
  readonly out: string;
  readonly pricedQuery: string;
  readonly principals: Option.Option<string>;
  readonly state: string;
  readonly storefrontApi: Option.Option<string>;
  readonly storefrontClient: string;
  readonly trustedOrigin: string;
  readonly verificationTimeoutSeconds: number;
}

const setup = (options: SetupOptions) =>
  Effect.gen(function* run() {
    const loaded = yield* loadConfig({
      accounts: options.accounts,
      devConfig: options.devConfig,
      outPath: options.out,
      storefrontApi: options.storefrontApi,
      storefrontClient: options.storefrontClient,
    });
    if (Option.isNone(loaded)) {
      return yield* new CustomersSetupFailed({ message: 'FAIL: the DEV inputs are invalid; see the lines above.' });
    }
    const config = loaded.value;
    if (Option.isNone(config.storefrontClient)) {
      return yield* new CustomersSetupFailed({
        message: 'FAIL: the Demo Storefront Client file is required: every person enrolls on its B2C storefront.',
      });
    }
    const portal = yield* setupPortal(config.shellOrigin, options.devConfig, options);
    if (Option.isNone(portal)) {
      return yield* new CustomersSetupFailed({ message: 'FAIL: portal flags must match the DEV deployment.' });
    }
    const client = config.storefrontClient.value;
    const bearer = demoBearer(config, client, options);
    yield* bearer;
    const context: SetupContext = {
      bearer,
      client,
      config,
      portal: portal.value,
      state: yield* Ref.make(yield* readState(options.state)),
      statePath: options.state,
      verificationTimeout: Duration.seconds(options.verificationTimeoutSeconds),
    };
    const business = Option.isSome(options.principals);
    const shopper = yield* provision(context, options.pricedQuery, business);
    const state = yield* Ref.get(context.state);
    const principals = yield* readPrincipals(options.principals);
    yield* business
      ? reportPrincipals(state, principals)
      : report('BLOCKED', 'b2b', 'company Principals not provisioned');
    const assembled = assembleCustomers({
      b2bClient: business ? yield* readB2bClient(config, options.b2bClient) : Option.none(),
      languageTag: options.languageTag,
      portal: context.portal,
      pricedQuery: options.pricedQuery,
      principals,
      retailProfileId: shopper.profileId,
      state,
    });
    const required = [...assembled.missing, ...(business ? assembled.businessMissing : [])];
    const missing = shopper.priced
      ? required
      : [...required, 'retail: a --priced-query whose listing shows the shopper a one-unit price'];
    yield* Effect.forEach(missing, (need) => report('MISSING', CUSTOMERS, need), { discard: true });
    if (Option.isSome(assembled.customersText)) {
      if (assembled.businessMissing.length > 0) {
        const existing = yield* readJson(
          'existing customers',
          options.out,
          Schema.Struct({ b2b: Schema.optionalKey(Schema.Unknown) }),
          true,
        );
        if (existing.reason !== 'absent' && (existing.reason !== 'read' || 'b2b' in existing.value)) {
          return yield* new CustomersSetupFailed({
            message: 'BLOCKED: refusing to replace existing B2B or unreadable customers; choose another --out.',
          });
        }
      }
      yield* writeCustomers(options.out, assembled.customersText.value);
    }
    if (missing.length > 0 || Option.isNone(assembled.customersText)) {
      return yield* new CustomersSetupFailed({
        message: `INCOMPLETE: ${String(missing.length)} part(s) missing (MISSING above); rerun once they are provided.`,
      });
    }
    return yield* Console.log(business ? 'customers setup complete' : 'Retail setup complete; B2B BLOCKED');
  });

const home = (relative: string) => Config.String('HOME').pipe(Effect.map((directory) => `${directory}/${relative}`));
const orHome = (flag: Option.Option<string>, relative: string) =>
  Option.match(flag, { onNone: () => home(relative), onSome: Effect.succeed });
const optionalPath = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const cli = Command.make(
  'customers-setup',
  {
    accounts: optionalPath(
      'accounts',
      'DEV service accounts (default ~/.config/ontos-dev/accounts.json); never printed',
    ),
    authBaseUrl: Flag.String('auth-base-url').pipe(
      Flag.withDescription('Where the proof signs portal people in; written as portal.authBaseUrl'),
    ),
    b2bClient: optionalPath(
      'b2b-client',
      'The B2B Storefront Client file (default ~/.config/ontos-dev/storefront-search-b2b-client.json)',
    ),
    demoClient: Flag.String('demo-client'),
    demoShop: Flag.String('demo-shop'),
    devConfig: optionalPath('dev-config', 'DEV ids and origins (default ~/.config/ontos-zerops/dev-config.json)'),
    languageTag: Flag.String('language-tag').pipe(
      Flag.withDescription('The language of the company indexes (b2b.languageTag)'),
      Flag.withDefault('cs'),
    ),
    out: optionalPath('out', 'The customers file (default ~/.config/ontos-dev/storefront-customers.json)'),
    pricedQuery: Flag.String('priced-query').pipe(
      Flag.withDescription('A word whose one-unit priced Retail listing shows the shopper a price'),
    ),
    principals: optionalPath(
      'principals',
      'B2B only: JSON mapping SHA-256 of each lowercase company e-mail to the Principal of its portal binding',
    ),
    state: optionalPath(
      'state',
      'The setup state (default ~/.config/ontos-dev/storefront-customers-setup.json); never printed',
    ),
    storefrontApi: optionalPath(
      'storefront-api',
      'The Commerce Storefront API edge (default <shell>/commerce-storefront-api-api)',
    ),
    storefrontClient: optionalPath(
      'storefront-client',
      'The Demo Storefront Client file (default ~/.config/ontos-dev/storefront-search-client.json)',
    ),
    trustedOrigin: Flag.String('trusted-origin').pipe(
      Flag.withDescription('The shopper Origin the Demo storefront registers and the portal trusts'),
    ),
    verificationTimeoutSeconds: Flag.Int('verification-timeout-seconds').pipe(
      Flag.withDescription('How long each verification e-mail may take'),
      Flag.withDefault(300),
    ),
  },
  (flags) =>
    Effect.gen(function* command() {
      return yield* setup({
        accounts: yield* orHome(flags.accounts, '.config/ontos-dev/accounts.json'),
        authBaseUrl: flags.authBaseUrl,
        b2bClient: yield* orHome(flags.b2bClient, '.config/ontos-dev/storefront-search-b2b-client.json'),
        demoClient: flags.demoClient,
        demoShop: flags.demoShop,
        devConfig: yield* orHome(flags.devConfig, '.config/ontos-zerops/dev-config.json'),
        languageTag: flags.languageTag,
        out: yield* orHome(flags.out, '.config/ontos-dev/storefront-customers.json'),
        pricedQuery: flags.pricedQuery,
        principals: flags.principals,
        state: yield* orHome(flags.state, '.config/ontos-dev/storefront-customers-setup.json'),
        storefrontApi: flags.storefrontApi,
        storefrontClient: yield* orHome(flags.storefrontClient, '.config/ontos-dev/storefront-search-client.json'),
        trustedOrigin: flags.trustedOrigin,
        verificationTimeoutSeconds: Math.max(30, flags.verificationTimeoutSeconds),
      });
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    ProofRecorderLive,
    FetchHttpClient.layer,
    // A redirect is reported with its status, never followed: it could carry a session or a secret off the origin.
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
  );
  NodeRuntime.runMain(
    Effect.scoped(Command.run(cli, { version: '1.0.0' })).pipe(
      Effect.tapError((issue) =>
        Console.error(Schema.is(CustomersSetupFailed)(issue) ? issue.message : 'Customer setup failed.'),
      ),
      Effect.provide(services),
    ),
    {
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        // Let stdout drain rather than calling process.exit with half a line written.
        process.stdout.write('', () => onExit(Exit.isSuccess(exit) ? 0 : 1));
      },
    },
  );
}
