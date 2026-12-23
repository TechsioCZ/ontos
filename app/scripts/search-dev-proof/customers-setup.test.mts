import { Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  BUSINESS_ROLES,
  activeRetailProfile,
  EMPTY_SETUP_STATE,
  SETUP_ROLES,
  SetupStateSchema,
  assembleCustomers,
  beginSetupRun,
  emailDigest,
} from './customers-setup-state.mts';
import type { CustomersAssembly, SetupRole } from './customers-setup-state.mts';
import { StorefrontCustomersFileSchema } from './customers.mts';
import { verificationTokenOf } from './mail-inbox.mts';

/*
 * The customer setup's pure parts: the verification token it reads from the e-mail, the digest a principals file names
 * a person by, the customers file it writes (only one the proof reads back) and the state that keeps passwords redacted.
 */

const PRINCIPALS = {
  administrator: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  buyerA: 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e',
  buyerB: 'd1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a',
  shopper: 'c2e1d3a6-55a0-4cf6-a6b3-6c1fbf8d0d0e',
} satisfies Record<SetupRole, string>;
const retailProfileId = 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b';
const PERSON_NEED = 'a verified portal person with its Principal in --principals';
const emailOf = (role: SetupRole) => `ontos-search-proof-${role.toLowerCase()}-0a1b2c3d@example.invalid`;
const encodedPerson = (role: SetupRole, verified: boolean) => ({
  attemptId: '7d1c5e2a-3b4f-4a6d-9e8f-1a2b3c4d5e6f',
  email: emailOf(role),
  inboxPassword: `inbox-password-${role}`,
  password: `portal-password-${role}`,
  role,
  verified,
});
const stateOf = (unverified: ReadonlySet<SetupRole>) =>
  Schema.decodeUnknownSync(SetupStateSchema)({
    ...EMPTY_SETUP_STATE,
    people: SETUP_ROLES.map((role) => encodedPerson(role, !unverified.has(role))),
  });
const principals = Object.fromEntries(SETUP_ROLES.map((role) => [emailDigest(emailOf(role)), PRINCIPALS[role]]));
const client = {
  clientId: '4ace6e93-22c5-48ef-bae2-d57096f883df',
  marketId: '6062b373-37a2-4c50-a1fa-db60087590e6',
  secret: 'b2b-client-secret',
  sellingLegalEntityId: '8ecba3b9-7ea2-4840-a58c-05a36dfac693',
  storefrontAppId: 'ontos-demo-b2b',
  storefrontApplicationId: '14d14c1b-cd49-43c0-9c4a-c7f2558bd688',
};
const assembly = (overrides: Partial<CustomersAssembly>): CustomersAssembly => ({
  b2bClient: Option.some(client),
  languageTag: 'cs',
  portal: {
    authBaseUrl: 'https://ontos.web-revolution.cz/api/portal-auth',
    trustedOrigin: 'https://ontos-shop.web-revolution.cz',
  },
  pricedQuery: 'orchidej',
  principals,
  retailProfileId: Option.some(retailProfileId),
  state: stateOf(new Set()),
  ...overrides,
});
const readBack = (text: Option.Option<string>) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontCustomersFileSchema))(Option.getOrThrow(text));

it('reads the token of the verification link from the e-mail, never from another link', () => {
  const text =
    'Verify your email address using this link:\n\n' +
    'https://ontos-shop.web-revolution.cz/api/portal-auth/verify-email?token=abc.def&amp;callbackURL=%2F.\n' +
    'Help: https://ontos.web-revolution.cz/napoveda';
  expect(Option.getOrNull(verificationTokenOf(text))).toBe('abc.def');
  expect(
    Option.getOrNull(
      verificationTokenOf('Help: https://ontos.web-revolution.cz/napoveda https://x.invalid/v?token=t1'),
    ),
  ).toBe('t1');
  expect(Option.isNone(verificationTokenOf('Help: https://ontos.web-revolution.cz/napoveda'))).toBe(true);
});

it('names a person by the SHA-256 of its lowercase e-mail, as the DEV principal read does', () => {
  expect(emailDigest('ONTOS-search-proof-shopper-0a1b2c3d@example.invalid')).toBe(
    '5d2574e52f3566674a8a5fa5790c1e15f06809b205092e291bdee4c4084d3e17',
  );
});

it('writes a customers file the proof reads back, with every person, only B2B Principals and the B2B client', () => {
  const assembled = assembleCustomers(assembly({}));
  expect(assembled.missing).toEqual([]);
  const file = readBack(assembled.customersText);
  expect(file.retail?.retailProfileId).toBe(retailProfileId);
  expect(Option.getOrThrow(assembled.customersText)).not.toContain(PRINCIPALS.shopper);
  expect(assembled.businessMissing).toEqual([]);
  expect(file.b2b?.administrator.principalId).toBe(PRINCIPALS.administrator);
  expect(file.b2b?.buyerB.email).toBe(emailOf('buyerB'));
  expect(file.b2b?.client.storefrontAppId).toBe(client.storefrontAppId);
  expect(file.retail === undefined ? '' : Redacted.value(file.retail.shopper.password)).toBe('portal-password-shopper');
});

it('writes Retail without any Principal and names every missing business prerequisite', () => {
  const assembled = assembleCustomers(assembly({ b2bClient: Option.none(), principals: {} }));
  const file = readBack(assembled.customersText);
  expect(file.retail?.shopper.email).toBe(emailOf('shopper'));
  expect(file.b2b).toBeUndefined();
  expect(assembled.missing).toEqual([]);
  expect(assembled.businessMissing).toEqual([
    ...BUSINESS_ROLES.map((role) => `${role}: ${PERSON_NEED}`),
    'b2b: the B2B Storefront Client file (--b2b-client)',
  ]);
});

it('leaves an unverified buyer out and keeps the Retail file without the B2B member', () => {
  const assembled = assembleCustomers(assembly({ state: stateOf(new Set(['buyerB'])) }));
  expect(assembled.businessMissing).toEqual([`buyerB: ${PERSON_NEED}`]);
  const file = readBack(assembled.customersText);
  expect(file.b2b).toBeUndefined();
  expect(file.retail?.shopper.email).toBe(emailOf('shopper'));
});

it('keeps the passwords redacted in memory and writes them back unchanged', () => {
  const encoded = { ...EMPTY_SETUP_STATE, people: [encodedPerson('shopper', true)] };
  const state = Schema.decodeUnknownSync(SetupStateSchema)(encoded);
  expect(JSON.stringify(state.people[0]?.password)).not.toContain('portal-password-shopper');
  expect(Schema.encodeSync(SetupStateSchema)(state)).toEqual(encoded);
});

it('requires a verified enrollment and a profile from the signed-in read', () => {
  for (const overrides of [
    { state: stateOf(new Set<SetupRole>(['shopper'])) },
    { retailProfileId: Option.none<string>() },
    { state: EMPTY_SETUP_STATE },
  ]) {
    const result = assembleCustomers(assembly(overrides));
    expect(Option.isNone(result.customersText)).toBe(true);
    expect(result.missing.length).toBeGreaterThan(0);
  }
});
it('accepts only a single ACTIVE Retail selector from an exact /me response', () => {
  const active = { profileId: retailProfileId, state: 'ACTIVE' };
  const inactive = { profileId: PRINCIPALS.buyerA, state: 'ARCHIVED' };
  expect(activeRetailProfile(JSON.stringify({ retailProfiles: [inactive, active] }))).toEqual(
    Option.some(retailProfileId),
  );
  for (const body of [
    { counterparties: [] },
    { retailProfiles: [active, active] },
    { retailProfiles: [inactive] },
    { retailProfiles: [{ ...active, principalId: PRINCIPALS.shopper }] },
    { counterparties: [], retailProfiles: [active] },
  ]) {
    expect(Option.isNone(activeRetailProfile(JSON.stringify(body)))).toBe(true);
  }
});

it('does not let saved buyer verification and supplied Principals stand in for a current login', () => {
  const saved = stateOf(new Set());
  const fresh = beginSetupRun(saved);
  const state = { ...fresh, people: fresh.people.map((person) => ({ ...person, verified: person.role !== 'buyerA' })) };
  const assembled = assembleCustomers(assembly({ state }));
  expect(assembled.businessMissing).toEqual([`buyerA: ${PERSON_NEED}`]);
  expect(readBack(assembled.customersText).b2b).toBeUndefined();
  expect(fresh.people.every((person) => !person.verified)).toBe(true);
});
