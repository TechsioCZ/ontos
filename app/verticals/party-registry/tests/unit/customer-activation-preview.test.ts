import { expect, test } from 'effect-rstest';
import { uniqueActiveEmailCount } from '../../src/routes/[lang]/prodej/zakaznici/customers-model.ts';

test('náhled nezapočte archivované zákazníky, chybějící adresy ani žádný ze sdílených kontaktů', () => {
  expect(
    uniqueActiveEmailCount([
      { email: ' Prvni@example.org ', status: 'ACTIVE' },
      { email: 'prvni@EXAMPLE.ORG', status: 'ACTIVE' },
      { email: 'druhy@example.org', status: 'ACTIVE' },
      { email: null, status: 'ACTIVE' },
      { email: 'treti@example.org', status: 'ARCHIVED' },
    ]),
  ).toBe(1);
});
