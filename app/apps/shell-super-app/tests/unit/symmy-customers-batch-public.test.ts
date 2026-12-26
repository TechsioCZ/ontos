import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { mapSymmyCustomersBatchRequest } from '../../api/symmy/customers-batch-public-contract.ts';
import { SymmyCustomersBatchRequestSchema } from '../../api/symmy/customers-batch-request-contract.ts';

const decode = Schema.decodeUnknownSync(SymmyCustomersBatchRequestSchema, { onExcessProperty: 'error' });
const postalAddress = { addressLine1: 'Ulice 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };

const companyAt = (address: Readonly<Record<string, string>>) => ({
  customers: [
    {
      addresses: [{ postalAddress: address, purposes: ['BILLING'] }],
      businessName: 'Firma',
      customerId: 'c-1',
      kind: 'ORGANIZATION',
    },
  ],
});

describe('Symmy customers batch public mapping', () => {
  it('preserves true, false and omission independently for each organization', () => {
    const organization = { businessName: 'Firma', kind: 'ORGANIZATION' };
    const customers = [
      { ...organization, customerId: 'c-1', vatPayer: true },
      { ...organization, customerId: 'c-2', vatPayer: false },
      { ...organization, customerId: 'c-3' },
    ];
    const rows = mapSymmyCustomersBatchRequest(decode({ customers }));
    expect(rows).toMatchObject(customers);
    expect(rows[2]).not.toHaveProperty('vatPayer');
  });

  it('names every optional list and the owner name of an identifier', () => {
    const rows = mapSymmyCustomersBatchRequest(
      decode({
        customers: [
          { customerId: 'c-1', firstName: ' Jana ', kind: 'PERSON', lastName: 'Nováková' },
          {
            addresses: [{ label: 'Sídlo', postalAddress, purposes: ['BILLING', 'DELIVERY'] }],
            businessName: 'Firma s.r.o.',
            contacts: [{ preferred: true, type: 'EMAIL', value: 'a@b.cz' }],
            customerId: 'c-2',
            kind: 'ORGANIZATION',
            officialIdentifiers: [
              { type: 'ICO', value: '00000019' },
              { type: 'CZ_DIC', value: 'CZ00000019' },
            ],
          },
        ],
      }),
    );
    expect(rows).toEqual([
      {
        addresses: [],
        contacts: [],
        customerId: 'c-1',
        firstName: 'Jana',
        kind: 'PERSON',
        lastName: 'Nováková',
        officialIdentifiers: [],
      },
      {
        addresses: [{ label: 'Sídlo', postalAddress, purposes: ['BILLING', 'DELIVERY'] }],
        businessName: 'Firma s.r.o.',
        contacts: [{ preferred: true, type: 'EMAIL', value: 'a@b.cz' }],
        customerId: 'c-2',
        kind: 'ORGANIZATION',
        officialIdentifiers: [
          { identifierType: 'ICO', value: '00000019' },
          { identifierType: 'CZ_DIC', value: 'CZ00000019' },
        ],
      },
    ]);
  });

  it('reads a padded address as the address it is, and refuses a line that is only whitespace', () => {
    const full = { ...postalAddress, addressLine2: 'Patro 2', region: 'Praha' };
    const padded = {
      addressLine1: ' Ulice 1',
      addressLine2: 'Patro 2 ',
      city: 'Praha  ',
      countryCode: 'CZ',
      postalCode: '11000\t',
      region: ' Praha ',
    };
    expect(mapSymmyCustomersBatchRequest(decode(companyAt(padded)))).toEqual(
      mapSymmyCustomersBatchRequest(decode(companyAt(full))),
    );
    for (const line of ['addressLine1', 'addressLine2', 'city', 'postalCode', 'region']) {
      expect(() => decode(companyAt({ ...full, [line]: ' ' }))).toThrow();
    }
  });

  it('refuses text PostgreSQL cannot store, which every retry would fail on', () => {
    const company = { businessName: 'Firma', customerId: 'c-1', kind: 'ORGANIZATION' };
    const person = { customerId: 'c-1', firstName: 'Jana', kind: 'PERSON', lastName: 'Nováková' };
    const address = { label: 'Sídlo', postalAddress, purposes: ['BILLING'] };
    const customers = (text: string) => [
      { ...company, customerId: text },
      { ...company, businessName: text },
      { ...person, firstName: text },
      { ...person, lastName: text },
      { ...company, addresses: [{ ...address, label: text }] },
      { ...company, addresses: [{ ...address, postalAddress: { ...postalAddress, city: text } }] },
    ];
    for (const customer of customers('Žluťoučký 🐎')) {
      expect(() => decode({ customers: [customer] })).not.toThrow();
    }
    for (const customer of [...customers('a\u0000b'), ...customers('a\uD83D')]) {
      expect(() => decode({ customers: [customer] })).toThrow();
    }
  });

  it('never carries a contract version, a plan or an owner fact the body does not state', () => {
    const rows = mapSymmyCustomersBatchRequest(
      decode({ customers: [{ businessName: 'Firma', customerId: 'c-1', kind: 'ORGANIZATION' }] }),
    );
    expect(Object.keys(rows[0] ?? {}).toSorted()).toEqual([
      'addresses',
      'businessName',
      'contacts',
      'customerId',
      'kind',
      'officialIdentifiers',
    ]);
  });
});
