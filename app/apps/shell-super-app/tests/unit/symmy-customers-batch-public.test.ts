import { discountedNetMinor } from '@app/shared-contracts/order-line-amounts';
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

const minor = (amount: string) => Math.round(Number(amount) * 100);

describe('Symmy customers batch public mapping', () => {
  it('preserves true, false and omission independently for each organization', () => {
    const organization = { businessName: 'Firma', kind: 'ORGANIZATION' };
    const customers = [
      { ...organization, customerId: 'c-1', priceGroupCode: 'SYMMY-T26-TRIDA_3', vatPayer: true },
      { ...organization, customerId: 'c-2', vatPayer: false },
      { ...organization, customerId: 'c-3' },
    ];
    const rows = mapSymmyCustomersBatchRequest(decode({ customers }));
    expect(rows).toMatchObject(customers);
    expect(rows[2]).not.toHaveProperty('vatPayer');
    expect(rows[0]).toMatchObject({ priceGroupCode: 'SYMMY-T26-TRIDA_3' });
    expect(rows[1]).not.toHaveProperty('priceGroupCode');
  });

  // Real ABRA order rows of class 3 firms (read 1 January 2027): firm discount %, class price, quantity, row net total.
  it.each([
    [45, '1.05', 100, '57.75'],
    [45, '1.71', 100, '94.05'],
    [45, '2.97', 50, '81.68'],
    [20, '5.05', 2, '8.08'],
    [10, '2.85', 5, '12.83'],
  ])(
    'carries a class 3 firm with %i %% so that %s CZK x %i is %s CZK, as ABRA has it',
    (percent, price, quantity, total) => {
      const [row] = mapSymmyCustomersBatchRequest(
        decode({
          customers: [
            {
              businessName: 'Firma',
              customerId: 'firm',
              dealerDiscountBps: percent * 100,
              kind: 'ORGANIZATION',
              priceGroupCode: 'SYMMY-T26-TRIDA_3',
            },
          ],
        }),
      );
      expect(row).toMatchObject({ dealerDiscountBps: percent * 100, priceGroupCode: 'SYMMY-T26-TRIDA_3' });
      expect(discountedNetMinor(minor(price), row?.dealerDiscountBps ?? 0, quantity)).toBe(minor(total));
      // A card ABRA excludes from discounts keeps the whole class price.
      expect(discountedNetMinor(minor('37.18'), 0, 2)).toBe(minor('74.36'));
    },
  );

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
