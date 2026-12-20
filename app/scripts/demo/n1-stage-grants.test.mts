import { readFileSync } from 'node:fs';

import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  N1_LEGAL_ENTITY_ID,
  N1_TENANT_ID,
  N1StageGrantError,
  decodeN1Access,
  n1ManifestSources,
  refuseRetiredN1Grants,
} from './n1-stage-grants.mts';

const accessFile = 'n1-stage-access.json';
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf-8');

it.effect('the committed N1 identities decode to the stage tenant and both N1 accounts', () =>
  Effect.gen(function* committedAccess() {
    const access = yield* decodeN1Access(read(accessFile));
    expect(access.tenantId).toBe(N1_TENANT_ID);
    expect(access.legalEntityId).toBe(N1_LEGAL_ENTITY_ID);
    expect(access.accounts.map(({ email }) => email)).toEqual(['admin@n1.ontos.demo', 'catalog@n1.ontos.demo']);
  }),
);

it.effect('refuses an access file that reuses the tenant, company or the portal principal', () =>
  Effect.gen(function* refusesReservedIdentity() {
    const committed = yield* decodeN1Access(read(accessFile));
    const tampered = JSON.stringify({
      ...committed,
      accounts: committed.accounts.map((account, index) =>
        index === 0 ? { ...account, principalId: N1_TENANT_ID } : account,
      ),
    });
    const error = yield* decodeN1Access(tampered).pipe(Effect.flip);
    expect(Schema.is(N1StageGrantError)(error)).toBe(true);
  }),
);

it.effect('refuses the retired legacy N1 plan', () =>
  Effect.gen(function* refusesRetiredPlan() {
    const error = yield* refuseRetiredN1Grants('apply').pipe(Effect.flip);
    expect(Schema.is(N1StageGrantError)(error)).toBe(true);
  }),
);

it('keeps exactly the reviewed six owner modules as the N1 slice', () => {
  expect(n1ManifestSources.map(({ moduleId }) => moduleId)).toEqual([
    'demo.merchandise',
    'commerce.market-catalog',
    'commerce.storefront-registry',
    'work.tasks',
    'commerce.customer-context',
    'party.registry',
  ]);
});
