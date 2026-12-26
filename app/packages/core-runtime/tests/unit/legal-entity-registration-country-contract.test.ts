import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  classifyLegalEntityRegistrationCountry,
  legalEntityRegistrationCountryRead,
} from '../../src/generated-reads/legal-entity-registration-country.ts';
import { ReadHandlerNotFound, ReadHandlerUnavailable } from '../../src/reads/errors.ts';
import {
  LegalEntityRegistrationCountryRequestSchema,
  LegalEntityRegistrationCountryResponseSchema,
} from '../../src/sdk/core-operations.ts';

const legalEntityRef = {
  moduleId: 'core.identity',
  resourceId: '00000000-0000-4000-8000-000000000002',
  resourceType: 'core.identity.legal-entity',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const updatedAt = DateTime.toDate(DateTime.makeUnsafe('2026-12-01T10:00:00.000Z'));

it('states one country code and a revision, and nothing else of the Legal Entity', () => {
  expect(legalEntityRegistrationCountryRead.descriptor.entrypoint.authorization.kind).toBe('authenticated_principal');
  expect(legalEntityRegistrationCountryRead.descriptor.accessDeclaration).toBeUndefined();
  expect(Object.keys(LegalEntityRegistrationCountryResponseSchema.fields).toSorted()).toEqual([
    'legalEntityRef',
    'registrationCountry',
    'revision',
  ]);
});

it.effect(
  'answers the country of the Tenant entity and refuses another Tenant, an absent entity and a corrupt country',
  Effect.fn(function* classifyCases() {
    const request = yield* Schema.decodeUnknownEffect(LegalEntityRegistrationCountryRequestSchema)({ legalEntityRef });
    const answered = yield* classifyLegalEntityRegistrationCountry(request, legalEntityRef.tenantId, [
      { registrationCountry: 'CZ', updatedAt },
    ]);
    expect(answered).toEqual({ legalEntityRef, registrationCountry: 'CZ', revision: '2026-12-01T10:00:00.000Z' });
    const absent = yield* Effect.flip(classifyLegalEntityRegistrationCountry(request, legalEntityRef.tenantId, []));
    expect(Schema.is(ReadHandlerNotFound)(absent)).toBe(true);
    const foreign = yield* Effect.flip(
      classifyLegalEntityRegistrationCountry(request, '00000000-0000-4000-8000-000000000099', [
        { registrationCountry: 'CZ', updatedAt },
      ]),
    );
    expect(Schema.is(ReadHandlerNotFound)(foreign)).toBe(true);
    const corrupt = yield* Effect.flip(
      classifyLegalEntityRegistrationCountry(request, legalEntityRef.tenantId, [
        { registrationCountry: 'Czechia', updatedAt },
      ]),
    );
    expect(Schema.is(ReadHandlerUnavailable)(corrupt)).toBe(true);
  }),
);
