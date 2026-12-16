import { expect, it } from 'effect-rstest';

import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import {
  OwnerRefusalOutcomeSchema,
  ResolutionReasonSchema,
  StorefrontMarketAnswerSchema,
  StorefrontResolutionSchema,
} from '@app/storefront-foundation/resolution';
import { urlResolutionDouble } from '@app/storefront-foundation/testing';
import { StorefrontApplicationIdentitySchema } from '@app/storefront-url-contracts';
import { Effect, Exit, Layer, Option, Schema } from 'effect';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const application = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)({
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
});
const decodes = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: Schema.Json): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema)(input));

const choice = { marketId: 'cz', sellingLegalEntityId: '0198c000-0000-7000-8000-000000000008' };

const selectionAnswer = (choices: Schema.Json) => ({ choices, status: 'SELECTION_REQUIRED' });

it('offers at least one distinct Market when an owner asks for a selection', () => {
  expect(decodes(StorefrontMarketAnswerSchema, selectionAnswer([choice]))).toBe(true);
  expect(decodes(StorefrontMarketAnswerSchema, selectionAnswer([]))).toBe(false);
  expect(decodes(StorefrontMarketAnswerSchema, selectionAnswer([choice, { ...choice }]))).toBe(false);
});

it('names a conflicting configuration among the refusals an owner can give', () => {
  expect(Schema.is(OwnerRefusalOutcomeSchema)('CONFIGURATION_CONFLICT')).toBe(true);
  for (const reason of [
    'CONFIGURATION_CONFLICT',
    'ADDRESS_RETIRED',
    'ADDRESS_RETIRED_NOT_ATTESTED',
    'APPLICATION_SUSPENDED',
  ]) {
    expect(Schema.is(ResolutionReasonSchema)(reason), reason).toBe(true);
  }
});

const czech = {
  catalogLocale: 'cs-CZ',
  language: 'cs',
  namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
  preferredHost: 'shop.example.test',
  urlSegment: 'cs',
};
const profile = {
  application,
  approvedHosts: [{ host: 'shop.example.test', origin: 'https://shop.example.test' }],
  contentUses: { homepage: [], product: [] },
  d24: { apiBaseUrl: 'https://api.example.test/', channel: 'B2C', tokenUrl: 'https://api.example.test/token' },
  ingress: { hostSource: 'HOST' },
  languages: [czech],
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths: ['/health'],
};

it('refuses a profile whose reserved paths take a language or a namespace, repeat, or reserve the root', () => {
  expect(decodes(StorefrontDeploymentProfileSchema, profile)).toBe(true);
  for (const reservedPaths of [['/cs'], ['/health', '/health'], ['/'], ['/cs/produkt'], ['/cs/kategorie', '/health']]) {
    expect(decodes(StorefrontDeploymentProfileSchema, { ...profile, reservedPaths }), reservedPaths.join(',')).toBe(
      false,
    );
  }
  const { urlSegment: _removed, ...withoutSegment } = czech;
  expect(
    decodes(StorefrontDeploymentProfileSchema, {
      ...profile,
      languages: [withoutSegment],
      reservedPaths: ['/produkt'],
    }),
  ).toBe(false);
  expect(
    decodes(StorefrontDeploymentProfileSchema, { ...profile, languages: [withoutSegment], reservedPaths: ['/health'] }),
  ).toBe(true);
});

it('refuses a catalog locale with a space and an API base URL with a query', () => {
  expect(
    decodes(StorefrontDeploymentProfileSchema, { ...profile, languages: [{ ...czech, catalogLocale: 'cs CZ' }] }),
  ).toBe(false);
  expect(
    decodes(StorefrontDeploymentProfileSchema, {
      ...profile,
      d24: { ...profile.d24, apiBaseUrl: 'https://api.example.test/?tenant=x' },
    }),
  ).toBe(false);
});

const notFound = { outcome: 'NOT_FOUND', reason: 'UNKNOWN' } as const;

const resolution = (diagnostic: Schema.Json | undefined, publicOutcome: Schema.Json) =>
  diagnostic === undefined ? { publicOutcome } : { diagnostic, publicOutcome };

it('keeps the diagnostic of a resolution from contradicting its public outcome', () => {
  for (const agreed of [
    resolution({ reason: 'ADDRESS_UNKNOWN' }, notFound),
    resolution({ reason: 'ADDRESS_RETIRED' }, { outcome: 'GONE' }),
    resolution({ reason: 'ADDRESS_RETIRED_NOT_ATTESTED' }, notFound),
    resolution({ reason: 'ADDRESS_STORE_UNAVAILABLE' }, { outcome: 'UNAVAILABLE', reason: 'INDETERMINATE' }),
    resolution({ reason: 'NOT_DISCLOSED' }, { outcome: 'NOT_FOUND', reason: 'MASKED' }),
  ]) {
    expect(decodes(StorefrontResolutionSchema, agreed), JSON.stringify(agreed)).toBe(true);
  }
  for (const contradicted of [
    resolution({ reason: 'ADDRESS_UNKNOWN' }, { outcome: 'GONE' }),
    resolution({ reason: 'ADDRESS_RETIRED' }, notFound),
    resolution({ reason: 'ADDRESS_RETIRED_NOT_ATTESTED' }, { outcome: 'GONE' }),
    resolution({ reason: 'ADDRESS_STORE_UNAVAILABLE' }, notFound),
    resolution({ reason: 'HOST_ADMISSION_UNAVAILABLE' }, { outcome: 'FORBIDDEN' }),
    resolution({ reason: 'OWNER_RATE_LIMITED' }, notFound),
  ]) {
    expect(decodes(StorefrontResolutionSchema, contradicted), JSON.stringify(contradicted)).toBe(false);
  }
});

it.effect('refuses to build a resolution double that contradicts itself', () =>
  Effect.gen(function* contradictory() {
    const exit = yield* Effect.exit(
      Layer.build(urlResolutionDouble({ diagnostic: { reason: 'ADDRESS_RETIRED' }, publicOutcome: notFound })),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  }).pipe(Effect.scoped),
);

const unavailable = (reason: string) => ({ outcome: 'UNAVAILABLE', reason });
const redirect = { location: 'https://shop.example.test/cs', outcome: 'PERMANENT_REDIRECT', status: 308 };

it('ties the public reason to the reason of the diagnostic, and wants a diagnostic on every refusal', () => {
  for (const agreed of [
    resolution({ reason: 'OWNER_UNAVAILABLE' }, unavailable('OWNER_UNAVAILABLE')),
    resolution({ reason: 'OWNER_INDETERMINATE' }, unavailable('INDETERMINATE')),
    resolution({ reason: 'OWNER_CONFIGURATION' }, unavailable('CONFIGURATION')),
    resolution({ reason: 'OWNER_CAPABILITY_MISSING' }, unavailable('CAPABILITY_MISSING')),
    resolution({ reason: 'NOT_DISCLOSED' }, { outcome: 'NOT_FOUND', reason: 'MASKED' }),
    resolution({ reason: 'LANGUAGE_MISSING' }, { outcome: 'NOT_FOUND', reason: 'LANGUAGE_MISSING' }),
    resolution({ reason: 'SELECTED_WITHDRAWN' }, { outcome: 'NOT_FOUND', reason: 'UNPUBLISHED' }),
    resolution({ reason: 'FORBIDDEN' }, { outcome: 'FORBIDDEN' }),
    resolution({ reason: 'OWNER_RATE_LIMITED' }, { outcome: 'RATE_LIMITED' }),
    resolution({ reason: 'ADDRESS_STATE_UNPROVEN' }, unavailable('INDETERMINATE')),
    resolution(undefined, redirect),
  ]) {
    expect(decodes(StorefrontResolutionSchema, agreed), JSON.stringify(agreed)).toBe(true);
  }
  for (const refused of [
    // The renames the review of B3-F08 and C-F18 forbids.
    resolution({ reason: 'OWNER_INDETERMINATE' }, unavailable('OWNER_UNAVAILABLE')),
    resolution({ reason: 'OWNER_UNAVAILABLE' }, unavailable('INDETERMINATE')),
    resolution({ reason: 'OWNER_CONFIGURATION' }, unavailable('INDETERMINATE')),
    resolution({ reason: 'ADDRESS_UNKNOWN' }, { outcome: 'NOT_FOUND', reason: 'UNPUBLISHED' }),
    resolution({ reason: 'NOT_DISCLOSED' }, notFound),
    resolution({ reason: 'ADDRESS_STATE_UNPROVEN' }, notFound),
    resolution({ reason: 'ADDRESS_STATE_UNPROVEN' }, unavailable('OWNER_UNAVAILABLE')),
    // No diagnostic behind a refusal.
    resolution(undefined, { outcome: 'GONE' }),
    resolution(undefined, unavailable('INDETERMINATE')),
    resolution(undefined, { outcome: 'FORBIDDEN' }),
    resolution(undefined, { outcome: 'RATE_LIMITED' }),
    // A diagnostic behind a page.
    resolution({ reason: 'ADDRESS_UNKNOWN' }, redirect),
  ]) {
    expect(decodes(StorefrontResolutionSchema, refused), JSON.stringify(refused)).toBe(false);
  }
});
