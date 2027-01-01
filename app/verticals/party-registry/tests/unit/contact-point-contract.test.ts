import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AddressContactPointValueSchema,
  AddressContactPointInputSchema,
  ContactPointEndSchema,
  ContactPointInputSchema,
  EmailContactPointInputSchema,
  PhoneContactPointInputSchema,
  normalizeAddress,
  normalizeContactPointInput,
  normalizeEmail,
  normalizePhone,
  assertAddressPurposeRules,
} from '../../shared/domain/contact-point.ts';
import { SourceContactPointSchema } from '../../shared/apis/source-contact-points.ts';
import { OutboxPayloadSchema as ContactPointAddedOutboxPayloadSchema } from '../../shared/outbox/party-registry-contact-point-added-v1.ts';
import { AddContactPointPayloadSchema, addContactPointAction } from '../../src/actions/add-contact-point.action.ts';
import { EndContactPointPayloadSchema, endContactPointAction } from '../../src/actions/end-contact-point.action.ts';
import {
  UpdateContactPointPayloadSchema,
  updateContactPointAction,
} from '../../src/actions/update-contact-point.action.ts';
import { partyContactPointDetailRead } from '../../src/api/party-contact-point-detail.read.ts';
import { partyContactPointsRead } from '../../src/api/party-contact-points.read.ts';
import { normalizeContactPhone } from '../../shared/domain/contact-phone-normalization.ts';

const partyRef = {
  moduleId: 'party.registry',
  resourceId: '10000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party',
  tenantId: '20000000-0000-4000-8000-000000000001',
} as const;
const provenance = {
  authoritative: false,
  method: 'MANUAL_CONFIRMATION',
  source: 'USER_ASSERTION',
} as const;
it('uses the same canonical phone protocol for public ingress and durable contacts', () => {
  for (const [phone, country, extension] of [
    ['+420 (777) 123-456', undefined, '42'],
    ['777 123 456', ' cz ', undefined],
    ['+44 20 7946 0123', 'GB', undefined],
  ] as const) {
    expect(normalizeContactPhone(phone, country, extension)).toEqual({
      normalized: normalizePhone(phone, country, extension),
      ok: true,
    });
  }
  for (const [phone, country, extension] of [
    ['777123456', undefined, undefined],
    ['777123456', 'GB', undefined],
    ['+012345678', undefined, undefined],
    ['+1234567890123456', undefined, undefined],
    ['+420777123456', 'CZ', 'ext42'],
    ['+420777123456<script>', undefined, undefined],
  ] as const) {
    expect(normalizeContactPhone(phone, country, extension).ok).toBe(false);
    expect(() => normalizePhone(phone, country, extension)).toThrow();
  }
});
it('normalizes EMAIL without provider-specific identity heuristics', () => {
  expect(normalizeEmail('  Qa.Test+case@EXAMPLE.COM  ')).toEqual({
    displayValue: 'Qa.Test+case@EXAMPLE.COM',
    lookupValue: 'Qa.Test+case@example.com',
  });
  expect(normalizeEmail('qa.test+one@example.com').lookupValue).not.toBe(
    normalizeEmail('qatest+two@example.com').lookupValue,
  );
  expect(() =>
    Schema.decodeSync(EmailContactPointInputSchema)({
      preferred: false,
      type: 'EMAIL',
      value: 'not-an-email',
    }),
  ).toThrow();
});
it('normalizes PHONE only with explicit international or country context and preserves extension', () => {
  expect(normalizePhone('+420 (777) 123-456', undefined, '42')).toEqual({
    countryCode: 'CZ',
    displayValue: '+420 (777) 123-456',
    extension: '42',
    lookupValue: '+420777123456',
  });
  expect(normalizePhone('777 123 456', 'CZ')).toEqual({
    countryCode: 'CZ',
    displayValue: '777 123 456',
    extension: null,
    lookupValue: '+420777123456',
  });
  expect(() => normalizePhone('777 123 456')).toThrow();
  expect(() =>
    Schema.decodeSync(PhoneContactPointInputSchema)({
      countryCode: 'CZ',
      preferred: false,
      type: 'PHONE',
      value: '+0123456789',
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeSync(PhoneContactPointInputSchema)({
      extension: '1234567890123',
      preferred: false,
      type: 'PHONE',
      value: '+420777123456',
    }),
  ).toThrow();
  expect(() => normalizePhone('+420777123456', 'CZ', '123456789012')).not.toThrow();
  expect(() =>
    Schema.decodeSync(PhoneContactPointInputSchema)({
      preferred: false,
      type: 'PHONE',
      value: '777 123 456',
    }),
  ).toThrow();
});
it('keeps ADDRESS structured, multi-purpose, and preferred independently per purpose', () => {
  const decoded = Schema.decodeSync(AddressContactPointInputSchema)({
    address: {
      addressLine1: '  Na Prikope 1  ',
      city: '  Praha  ',
      countryCode: 'cz',
      postalCode: '110 00',
    },
    purposes: [
      {
        preferred: true,
        purpose: 'REGISTERED',
        registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
      },
      { preferred: false, purpose: 'CORRESPONDENCE' },
    ],
    type: 'ADDRESS',
  });
  expect(normalizeAddress(decoded.address)).toEqual({
    addressLine1: 'Na Prikope 1',
    addressLine2: null,
    city: 'Praha',
    countryCode: 'CZ',
    postalCode: '110 00',
    region: null,
  });
  expect(decoded.purposes.map(({ preferred, purpose }) => ({ preferred, purpose }))).toEqual([
    { preferred: true, purpose: 'REGISTERED' },
    { preferred: false, purpose: 'CORRESPONDENCE' },
  ]);
  expect(() =>
    Schema.decodeUnknownSync(AddressContactPointInputSchema)({
      address: { addressLine1: 'One', city: 'Prague', countryCode: 'CZ' },
      purposes: [{ preferred: false, purpose: 'OTHER' }],
      type: 'ADDRESS',
    }),
  ).toThrow();
});
it('requires authoritative evidence for an explicitly registry-scoped REGISTERED purpose', () => {
  expect(() =>
    assertAddressPurposeRules(
      [
        {
          preferred: true,
          purpose: 'REGISTERED',
          registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
        },
      ],
      provenance,
    ),
  ).toThrow();
  expect(() =>
    assertAddressPurposeRules(
      [
        {
          preferred: true,
          purpose: 'REGISTERED',
          registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
        },
        { preferred: false, purpose: 'CORRESPONDENCE' },
      ],
      {
        ...provenance,
        authoritative: true,
        evidenceReference: 'evidence:ares:subject:1',
      },
    ),
  ).not.toThrow();
});
it('keeps the contact-point catalog closed to EMAIL, PHONE, and ADDRESS', () => {
  for (const input of [
    { preferred: false, type: 'EMAIL', value: 'a@example.test' },
    { countryCode: 'CZ', preferred: false, type: 'PHONE', value: '777123456' },
    {
      address: { addressLine1: 'One', city: 'Prague', countryCode: 'CZ' },
      purposes: [{ preferred: false, purpose: 'DELIVERY' }],
      type: 'ADDRESS',
    },
  ]) {
    expect(() => Schema.decodeUnknownSync(ContactPointInputSchema)(input)).not.toThrow();
  }
  expect(() => Schema.decodeUnknownSync(ContactPointInputSchema)({ type: 'OTHER' })).toThrow();
});
it('declares tenant-authorized idempotent Actions and prevents value overwrite through UPDATE', () => {
  for (const action of [addContactPointAction, updateContactPointAction, endContactPointAction]) {
    expect(action.descriptor.legalEntityScope).toBe('optional');
    expect(action.descriptor.idempotency).toBe('required');
    expect(action.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
    expect(action.descriptor.accessDeclaration?.kind).toBe('action');
    expect(action.descriptor.accessTarget).toBeDefined();
  }
  expect(() =>
    Schema.decodeSync(AddContactPointPayloadSchema)({
      contactPoint: {
        preferred: true,
        type: 'EMAIL',
        value: 'user@example.test',
      },
      partyRef,
      privacyClassification: 'PERSONAL',
      provenance,
      validFrom: '2026-09-01T00:00:00.000Z',
    }),
  ).not.toThrow();
  expect(() =>
    Schema.decodeUnknownSync(UpdateContactPointPayloadSchema, {
      onExcessProperty: 'error',
    })({
      change: { preferred: true, type: 'SET_CHANNEL_PREFERRED' },
      contactPointRef: {
        ...partyRef,
        resourceType: 'party.registry.party-contact-point',
      },
      expectedRevision: 1,
      provenance,
      value: 'replacement@example.test',
    }),
  ).toThrow();
});
it('governs contact reads with their own contact-point declarations even when Legal Entity context is optional', () => {
  expect(partyContactPointsRead.descriptor.legalEntityScope).toBe('optional');
  expect(partyContactPointDetailRead.descriptor.legalEntityScope).toBe('optional');
  expect(partyContactPointDetailRead.descriptor.accessActor).toEqual({
    callers: ['commerce-customer-context'],
    reason: expect.any(String),
    subject: 'rights',
  });
  expect(
    [partyContactPointsRead, partyContactPointDetailRead].map((read) => read.descriptor.accessDeclaration?.key),
  ).toEqual(['party.registry.contact-point.list', 'party.registry.contact-point.read']);
});
it('publishes stable references instead of mutable contact data', () => {
  const contactPointRef = {
    ...partyRef,
    resourceType: 'party.registry.party-contact-point',
  };
  expect(
    Schema.decodeUnknownSync(ContactPointAddedOutboxPayloadSchema)({
      contactPointRef,
      partyRef,
    }),
  ).toEqual({ contactPointRef, partyRef });
  expect(() =>
    Schema.decodeUnknownSync(ContactPointAddedOutboxPayloadSchema, {
      onExcessProperty: 'error',
    })({
      contactPointRef,
      displayValue: 'private@example.test',
      partyRef,
    }),
  ).toThrow();
});
it('models removal as a reasoned temporal end of a whole contact or one ADDRESS purpose', () => {
  const contactPointRef = {
    ...partyRef,
    resourceType: 'party.registry.party-contact-point',
  };
  for (const target of [
    { type: 'WHOLE_CONTACT_POINT' },
    { target: { purpose: 'DELIVERY' }, type: 'ADDRESS_PURPOSE' },
  ] as const) {
    expect(() =>
      Schema.decodeUnknownSync(EndContactPointPayloadSchema)({
        contactPointRef,
        effectiveEnd: '2026-09-03T10:00:00.000Z',
        provenance,
        reason: 'Party confirmed that this contact is no longer used',
        target,
      }),
    ).not.toThrow();
  }
  expect(() =>
    Schema.decodeUnknownSync(EndContactPointPayloadSchema)({
      contactPointRef,
      effectiveEnd: '2026-09-03T10:00:00.000Z',
      provenance,
      reason: '',
      target: { type: 'WHOLE_CONTACT_POINT' },
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(UpdateContactPointPayloadSchema)({
      change: {
        effectiveEnd: '2026-09-03T10:00:00.000Z',
        reason: 'Delivery purpose is no longer used',
        target: { purpose: 'DELIVERY' },
        type: 'END_ADDRESS_PURPOSE',
      },
      contactPointRef,
      expectedRevision: 1,
      provenance,
    }),
  ).not.toThrow();
  expect(() =>
    Schema.decodeUnknownSync(UpdateContactPointPayloadSchema)({
      change: { target: { purpose: 'DELIVERY' }, type: 'END_ADDRESS_PURPOSE' },
      contactPointRef,
      expectedRevision: 1,
      provenance,
    }),
  ).toThrow();
});
it('models an originally wrong Contact Point as an explicit correction with optional validated replacement', () => {
  const contactPointRef = {
    ...partyRef,
    resourceType: 'party.registry.party-contact-point',
  };
  expect(() =>
    Schema.decodeUnknownSync(UpdateContactPointPayloadSchema)({
      change: {
        evidenceReferences: ['evidence:customer-confirmation:42'],
        reason: 'The original mailbox never belonged to this Party',
        replacement: {
          contactPoint: {
            preferred: true,
            type: 'EMAIL',
            value: 'correct@example.test',
          },
          privacyClassification: 'PERSONAL',
          provenance: {
            ...provenance,
            evidenceReference: 'evidence:customer-confirmation:42',
          },
          validFrom: '2026-09-03T10:00:00.000Z',
        },
        type: 'CORRECT_CONTACT_POINT',
      },
      contactPointRef,
      expectedRevision: 3,
      provenance: {
        ...provenance,
        evidenceReference: 'evidence:customer-confirmation:42',
      },
    }),
  ).not.toThrow();
  expect(() =>
    Schema.decodeUnknownSync(UpdateContactPointPayloadSchema)({
      change: {
        evidenceReferences: [],
        reason: 'Correction without evidence',
        type: 'CORRECT_CONTACT_POINT',
      },
      contactPointRef,
      expectedRevision: 3,
      provenance,
    }),
  ).toThrow();
});
it('projects independently auditable whole-contact and ADDRESS-purpose ends', () => {
  const encodedEnd = {
    effectiveEnd: '2026-10-01T00:00:00.000Z',
    endedByActionInvocationId: '30000000-0000-4000-8000-000000000001',
    endedByPrincipalId: '40000000-0000-4000-8000-000000000001',
    provenance: {
      evidenceReferences: [],
      method: 'MANUAL_CONFIRMATION',
      source: 'USER_ASSERTION',
    },
    reason: 'Correspondence moved to another address',
    recordedAt: '2026-09-03T10:00:00.000Z',
  } as const;
  const end = Schema.decodeSync(ContactPointEndSchema)(encodedEnd);
  const address = Schema.decodeSync(AddressContactPointValueSchema)({
    address: {
      addressLine1: 'Na Prikope 1',
      addressLine2: null,
      city: 'Praha',
      countryCode: 'CZ',
      postalCode: '110 00',
      region: null,
    },
    purposes: [
      {
        current: true,
        end: encodedEnd,
        preferred: true,
        provenance,
        purpose: 'CORRESPONDENCE',
        recordedAt: '2026-09-01T00:00:00.000Z',
        revision: 2,
        state: 'ACTIVE',
        validFrom: '2026-09-01T00:00:00.000Z',
        validTo: '2026-10-01T00:00:00.000Z',
      },
    ],
    type: 'ADDRESS',
  });
  expect(address.purposes[0]?.end).toEqual(end);
  expect(address.purposes[0]?.current, 'a future end remains current before boundary').toBe(true);
});

it('accepts a declared REGISTERED purpose without registry authority or evidence', () => {
  expect(() => assertAddressPurposeRules([{ preferred: true, purpose: 'REGISTERED' }], provenance)).not.toThrow();
});
it('accepts contact input without verification and rejects removed verification payloads', () => {
  const payload = {
    contactPoint: { preferred: true, type: 'EMAIL', value: 'declared@example.test' },
    partyRef,
    privacyClassification: 'PERSONAL',
    provenance,
    validFrom: '2026-09-01T00:00:00.000Z',
  };
  expect(() => Schema.decodeUnknownSync(AddContactPointPayloadSchema)(payload)).not.toThrow();
  expect(() =>
    Schema.decodeUnknownSync(AddContactPointPayloadSchema, { onExcessProperty: 'error' })({
      ...payload,
      verification: { state: 'VERIFIED' },
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(UpdateContactPointPayloadSchema)({
      change: { type: 'ENRICH_VERIFICATION', verification: { state: 'VERIFIED' } },
      contactPointRef: { ...partyRef, resourceType: 'party.registry.party-contact-point' },
      expectedRevision: 1,
      provenance,
    }),
  ).toThrow();
});

it('rejects synthetic registry context and keeps it exclusive to REGISTERED', () => {
  const authoritative = { ...provenance, authoritative: true, evidenceReference: 'evidence:registry:1' };
  for (const registryContext of [
    { jurisdiction: 'CZ', registryKey: 'GENERAL' },
    { jurisdiction: 'ZZ', registryKey: 'ARES' },
    { jurisdiction: 'SK', registryKey: 'ARES' },
    { jurisdiction: 'CZ', registryKey: 'OTHER' },
    { jurisdiction: 'invalid', registryKey: 'ARES' },
  ]) {
    expect(() =>
      assertAddressPurposeRules([{ preferred: false, purpose: 'REGISTERED', registryContext }], authoritative),
    ).toThrow();
  }
  expect(() =>
    assertAddressPurposeRules(
      [
        {
          preferred: false,
          purpose: 'BILLING',
          registryContext: { jurisdiction: 'CZ', registryKey: 'ARES' },
        },
      ],
      authoritative,
    ),
  ).toThrow();
});

it('carries the optional phone usage without changing which number it is', () => {
  const input = { countryCode: 'CZ', preferred: false, type: 'PHONE', value: '777123456' } as const;
  const fax = Schema.decodeUnknownSync(ContactPointInputSchema)({ ...input, usage: 'FAX' });
  expect(normalizeContactPointInput(fax)).toMatchObject({ lookupValue: '+420777123456', usage: 'FAX' });
  expect(normalizeContactPointInput(Schema.decodeUnknownSync(ContactPointInputSchema)(input))).not.toHaveProperty(
    'usage',
  );
  expect(() => Schema.decodeUnknownSync(ContactPointInputSchema)({ ...input, usage: 'PAGER' })).toThrow();
});

it('keeps the e-mail for electronic documents apart from the preferred contact e-mail', () => {
  const input = { preferred: false, type: 'EMAIL', usage: 'DOCUMENTS', value: 'invoices@example.com' } as const;
  const decode = Schema.decodeUnknownSync(ContactPointInputSchema);
  expect(normalizeContactPointInput(decode(input))).toMatchObject({ preferred: false, usage: 'DOCUMENTS' });
  expect(() => decode({ ...input, preferred: true })).toThrow();
  expect(() => decode({ ...input, usage: 'MOBILE' })).toThrow();
});

it('states for every listed source contact whether somebody outside the source corrected it', () => {
  const item = {
    contactPointRef: {
      moduleId: 'party.registry',
      resourceId: '10000000-0000-4000-8000-000000000002',
      resourceType: 'party.registry.party-contact-point',
      tenantId: partyRef.tenantId,
    },
    kind: 'EMAIL',
    privacyClassification: 'PERSONAL',
    recordId: 'mail-1',
    revision: 1,
    validFrom: '2020-01-01T00:00:00.000Z',
    value: { displayValue: 'a@example.invalid', lookupValue: 'a@example.invalid', preferred: false, type: 'EMAIL' },
  };
  expect(Schema.decodeUnknownSync(SourceContactPointSchema)({ ...item, correctedOutsideSource: true })).toMatchObject({
    correctedOutsideSource: true,
  });
  expect(() => Schema.decodeUnknownSync(SourceContactPointSchema)(item)).toThrow();
});
