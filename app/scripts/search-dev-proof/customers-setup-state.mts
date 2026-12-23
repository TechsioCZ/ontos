import { createHash } from 'node:crypto';

import { Option, Redacted, Schema } from 'effect';

import { StorefrontCustomerEnrollmentSchema } from '../../packages/commerce-storefront-api-contracts/src/customer-enrollments.ts';
import { StorefrontMeReadResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/me.ts';
import type { StorefrontClientFileSchema } from './config.mts';
import { StorefrontCustomersFileSchema } from './customers.mts';
import type { PortalEndpoint } from './customers.mts';

/*
 * What the Search proof customer setup keeps between runs (#1599), and how it becomes the customers file the signed-in
 * rows read (`customers.mts`). The state file (`~/.config/ontos-dev/storefront-customers-setup.json`, mode 600) holds
 * each provisioned Commerce Portal person: its e-mail, portal password, mail.tm inbox login, enrollment and whether the
 * portal signed it in after its e-mail was verified. Passwords only live as `Redacted`.
 */

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const SETUP_KIND = 'ontos.search-dev-proof.customers-setup';
const PERSON_NEED = 'a verified portal person with its Principal in --principals';
const decodeCustomersFile = Schema.decodeUnknownOption(StorefrontCustomersFileSchema);
const encodeCustomersText = Schema.encodeOption(Schema.fromJsonString(StorefrontCustomersFileSchema));

/** The four Commerce Portal people the signed-in rows act as, in the order the setup provisions them. */
export const BUSINESS_ROLES = ['administrator', 'buyerA', 'buyerB'] as const;
export const SETUP_ROLES = ['shopper', ...BUSINESS_ROLES] as const;
export type SetupRole = (typeof SETUP_ROLES)[number];

const SetupPersonSchema = Schema.Struct({
  /** The enrollment the setup started; a rerun reads it instead of starting another. */
  attemptId: Schema.optionalKey(StorefrontCustomerEnrollmentSchema.fields.attemptId),
  email: nonEmpty,
  /** The login of the mail.tm inbox `email` is delivered to. */
  inboxPassword: Schema.RedactedFromValue(nonEmpty),
  password: Schema.RedactedFromValue(nonEmpty),
  role: Schema.Literals(SETUP_ROLES),
  /** Whether the portal signed the person in once its e-mail was verified. */
  verified: Schema.Boolean,
});

export const SetupStateSchema = Schema.Struct({
  kind: Schema.Literal(SETUP_KIND),
  people: Schema.Array(SetupPersonSchema),
  schemaVersion: Schema.Literal(1),
});
export type SetupState = typeof SetupStateSchema.Type;
export type SetupPerson = SetupState['people'][number];

/** Credentials and enrollment attempts survive a restart; proof of a usable login does not. */
export const beginSetupRun = (state: SetupState): SetupState => ({
  ...state,
  people: state.people.map((person) => ({ ...person, verified: false })),
});

export const EMPTY_SETUP_STATE: SetupState = { kind: SETUP_KIND, people: [], schemaVersion: 1 };

/** The Principal of each portal person, keyed by the SHA-256 (hex) of its lowercase e-mail. */
export const PortalPrincipalsSchema = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  Schema.String.check(Schema.isUUID(), Schema.isLowercased()),
);

/** The key a principals file names a person by, as DEV's read computes it: no address reaches a public log. */
export const emailDigest = (email: string) => createHash('sha256').update(email.toLowerCase()).digest('hex');

/** Everything the customers file is made of. */
export interface CustomersAssembly {
  /** The B2B storefront's Storefront Client file; none leaves the `b2b` member out. */
  readonly b2bClient: Option.Option<typeof StorefrontClientFileSchema.Encoded>;
  readonly languageTag: string;
  readonly portal: PortalEndpoint;
  readonly pricedQuery: string;
  readonly principals: typeof PortalPrincipalsSchema.Type;
  readonly retailProfileId: Option.Option<string>;
  readonly state: SetupState;
}

const portalPerson = (assembly: CustomersAssembly, role: (typeof BUSINESS_ROLES)[number]) =>
  Option.fromUndefinedOr(assembly.state.people.find((person) => person.role === role && person.verified)).pipe(
    Option.flatMap((person) =>
      Option.map(Option.fromUndefinedOr(assembly.principals[emailDigest(person.email)]), (principalId) => ({
        email: person.email,
        password: Redacted.value(person.password),
        principalId,
      })),
    ),
  );

/**
 * The customers file text and what is still missing. A file is made once the shopper is complete; the `b2b` member only
 * when all three company people and the client are. The text is written by the proof's own schema from a file it
 * decoded, so the proof reads back every file returned.
 */
export const assembleCustomers = (assembly: CustomersAssembly) => {
  const b2b = Option.all({
    administrator: portalPerson(assembly, 'administrator'),
    buyerA: portalPerson(assembly, 'buyerA'),
    buyerB: portalPerson(assembly, 'buyerB'),
    client: assembly.b2bClient,
  });
  const shopperLogin = Option.fromUndefinedOr(
    assembly.state.people.find(
      (person) => person.role === 'shopper' && person.verified && person.attemptId !== undefined,
    ),
  ).pipe(Option.map(({ email, password }) => ({ email, password: Redacted.value(password) })));
  const missing = [
    ...(Option.isNone(shopperLogin) ? ['shopper: a verified enrollment and portal login'] : []),
    ...(Option.isNone(assembly.retailProfileId)
      ? ['shopper: exactly one ACTIVE Retail profile of the Demo storefront']
      : []),
  ];
  const businessMissing = [
    ...BUSINESS_ROLES.flatMap((role) =>
      Option.isNone(portalPerson(assembly, role)) ? [`${role}: ${PERSON_NEED}`] : [],
    ),
    ...(Option.isNone(assembly.b2bClient) ? ['b2b: the B2B Storefront Client file (--b2b-client)'] : []),
  ];
  const file = Option.map(
    Option.all({ profileId: assembly.retailProfileId, shopper: shopperLogin }),
    ({ profileId, shopper }) => ({
      ...Option.match(b2b, {
        onNone: () => ({}),
        onSome: (members) => ({ b2b: { ...members, languageTag: assembly.languageTag } }),
      }),
      portal: { authBaseUrl: assembly.portal.authBaseUrl, trustedOrigin: assembly.portal.trustedOrigin },
      retail: { pricedQuery: assembly.pricedQuery, retailProfileId: profileId, shopper },
      schemaVersion: 1,
    }),
  );
  const customersText = file.pipe(
    Option.flatMap((content) => decodeCustomersFile(content)),
    Option.flatMap((customers) => encodeCustomersText(customers)),
    Option.map((text) => `${text}\n`),
  );
  return { businessMissing, customersText, missing };
};

const decodeMe = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontMeReadResponseSchema), {
  onExcessProperty: 'error',
});
export const activeRetailProfile = (body: string) =>
  decodeMe(body).pipe(
    Option.flatMap((me) => {
      const [only, other] = 'retailProfiles' in me ? me.retailProfiles.filter(({ state }) => state === 'ACTIVE') : [];
      return only !== undefined && other === undefined ? Option.some(only.profileId) : Option.none<string>();
    }),
  );
