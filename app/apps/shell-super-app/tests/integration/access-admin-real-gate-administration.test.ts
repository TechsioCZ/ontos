import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { SharedAccessAdminCase, sharedAccessAdminCaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { SPINE_DECLARATION, adminCapabilityKeys } from './access-admin-real-gate.fixture.ts';

it.layer(sharedAccessAdminCaseLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the real access gate',
  (suite) => {
    suite.effect('a bootstrapped owner may run every published administration capability', () =>
      Effect.gen(function* ownerRunsAdministration() {
        const accessCase = yield* SharedAccessAdminCase;
        const keys = adminCapabilityKeys(accessCase);
        expect(keys.length).toBeGreaterThan(0);
        for (const declarationKey of keys) {
          const answer = yield* accessCase.decide({ declarationKey, persona: 'owner' });
          expect({ declarationKey, outcome: answer.outcome }).toEqual({ declarationKey, outcome: 'ALLOWED' });
        }
      }),
    );

    suite.effect('a plain member of the tenant holds no administration capability', () =>
      Effect.gen(function* memberHoldsNothing() {
        const accessCase = yield* SharedAccessAdminCase;
        const answer = yield* accessCase.decide({ declarationKey: SPINE_DECLARATION, persona: 'member' });
        expect(answer.outcome).toBe('DENIED');
      }),
    );

    suite.effect('administration is decided in the tenant context, with no company selected', () =>
      Effect.gen(function* tenantContextAdministration() {
        const accessCase = yield* SharedAccessAdminCase;
        // The negative control first: an ordinary member is refused in the same tenant context.
        const denied = yield* accessCase.decide({
          declarationKey: SPINE_DECLARATION,
          persona: 'member',
          scope: 'tenant',
        });
        expect(denied.outcome).toBe('DENIED');
        const allowed = yield* accessCase.decide({
          declarationKey: SPINE_DECLARATION,
          persona: 'owner',
          scope: 'tenant',
        });
        expect(allowed.outcome).toBe('ALLOWED');
        expect(allowed.reasonCodes).not.toContain('deny.scope_mismatch');
      }),
    );

    suite.effect('a company administrator holds its company-local role and nothing in the other company', () =>
      Effect.gen(function* companyLocalAdministration() {
        const accessCase = yield* SharedAccessAdminCase;
        const [companyA, companyB] = accessCase.companies;
        const inside = yield* accessCase.decide({
          declarationKey: SPINE_DECLARATION,
          legalEntityId: companyA,
          persona: 'companyAdmin',
          scope: 'legal-entity',
        });
        expect(inside.outcome).toBe('ALLOWED');
        // The negative control: the same role in the neighbouring company is not a grant there.
        const outside = yield* accessCase.decide({
          declarationKey: SPINE_DECLARATION,
          legalEntityId: companyB,
          persona: 'companyAdmin',
          scope: 'legal-entity',
        });
        expect(outside.outcome).toBe('DENIED');
      }),
    );

    suite.effect('a suspended holder, an ended assignment and an agent hold nothing', () =>
      Effect.gen(function* revokedHolders() {
        const accessCase = yield* SharedAccessAdminCase;
        for (const persona of ['suspended', 'expiredAssignment', 'agent'] as const) {
          const answer = yield* accessCase.decide({
            declarationKey: SPINE_DECLARATION,
            legalEntityId: accessCase.companies[0],
            persona,
            scope: 'legal-entity',
          });
          expect({ outcome: answer.outcome, persona }).toEqual({ outcome: 'DENIED', persona });
        }
      }),
    );
  },
);
