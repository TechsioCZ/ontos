import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'effect-rstest';

/*
 * Staff acting as customers stays off until the security team has reviewed it: nothing committed turns it on, and
 * nothing committed names who may.
 */

const repository = fileURLToPath(new URL('../../..', import.meta.url));
const filesWith = (text: string) =>
  execFileSync('/usr/bin/git', ['grep', '--files-with-matches', '--fixed-strings', text], {
    cwd: repository,
    encoding: 'utf-8',
  })
    .trim()
    .split('\n');

it('names the switch only where it is read, explained and tested, never in a template or a configuration', () => {
  expect(filesWith('ONTOS_STAFF_IMPERSONATION_ENABLED')).toEqual([
    'app/docs/architecture/DEPLOYMENT.md',
    'app/scripts/tests/staff-impersonation-switch.test.mts',
    'app/verticals/commerce-customer-context/src/portal-auth/impersonation/staff-impersonation-switch.ts',
    'app/verticals/commerce-customer-context/tests/integration/staff-impersonation.test.ts',
    'app/verticals/commerce-customer-context/tests/support/act-as-customer-world.spec.ts',
    'app/verticals/commerce-customer-context/tests/unit/start-customer-impersonation.test.ts',
  ]);
});

it('grants the right nowhere, and names no person in the feature', () => {
  const key = 'customer-session.act-as-customer';
  // The declaration, its generated catalog, the retirement of the old key and prose; no script, seed or policy.
  expect(filesWith(key).filter((file) => !/\/tests\/|\/docs\//u.test(file))).toEqual([
    'app/topology/access-catalog-retirements.json',
    'app/topology/authorization-catalog.json',
    'app/verticals/commerce-customer-context/src/actions/start-customer-impersonation.action.ts',
  ]);
  const feature = filesWith('mpersonation').filter((file) =>
    /^app\/verticals\/commerce-customer-context\/(?:api|shared|src)\/.*impersonation.*\.ts$/u.test(file),
  );
  expect(feature.length).toBeGreaterThan(10);
  for (const file of feature) {
    const source = readFileSync(`${repository}/${file}`, 'utf-8');
    const named = { address: /\w@\w/u.test(source), id: /[\da-f]{8}-[\da-f]{4}-/iu.test(source) };
    expect({ file, ...named }).toEqual({ address: false, file, id: false });
  }
});
