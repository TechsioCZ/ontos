// The Symmy catalog import runs in Merchandise as a registered service account and prices the goods it copies, so
// Merchandise asks Tax for the company's rates with that account as the subject. Only that workload, only through
// Merchandise and only in its registered company is admitted, and only on the two reads below.
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { applicableTaxRuleSetRead } from '../../src/api/applicable-tax-rule-set.read.ts';
import { sellerVatRegimeAtInstantRead } from '../../src/api/seller-vat-regime-at-instant.read.ts';
import { taxRuleHistoryRead } from '../../src/api/tax-rule-history.read.ts';

const IMPORT = 'demo.merchandise.symmy-catalog-import';
const tenantId = '10000000-0000-4000-8000-000000000001';
const company = '20000000-0000-4000-8000-000000000001';
const otherCompany = '20000000-0000-4000-8000-000000000002';
const account = '30000000-0000-4000-8000-000000000001';

interface Call {
  /** The workloads the registry binds the account to. */
  readonly bound?: readonly string[];
  /** The calling module; `null` is the account's own key, without a module between. */
  readonly caller?: string | null;
  readonly companyId?: string;
  readonly kind?: 'agent' | 'service';
}

const scopeOf = (caller: string | null, legalEntityId: string) => {
  const context = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'api-key:symmy-catalog-import',
    authMethod: 'api_key',
    legalEntityId,
    principalId: account,
    tenantId,
  });
  const trusted = trustVerifiedGatewayPrincipalContext(
    context,
    'c'.repeat(64),
    undefined,
    caller === null
      ? undefined
      : { appId: caller, buildMarker: 'build', principalId: '30000000-0000-4000-8000-000000000002' },
  );
  return preserveSystemPrincipalContextTrust(
    trusted,
    Object.freeze({ ...trusted, correlationId: 'symmy-import-rate-read' }),
  );
};

const gateOf = ({ bound = [IMPORT], kind = 'service' }: Call) =>
  makeAccessDecisionService({
    authorityFor: () => ({
      readCells: () => Effect.succeed([]),
      readCellsMany: (queries) => Effect.succeed(queries.map(() => [])),
      readConnection: () => Effect.succeed(Option.none()),
      // Both companies are the tenant's: the account's registration, not ownership, decides.
      readCompanyOwnership: () => Effect.succeed(true),
      readScope: () => Effect.succeed(Option.none()),
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('a workload is never decided by a human capability') },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(kind)) },
    workloadBindings: {
      readWorkloadAuthority: () =>
        Effect.succeed({
          activeCompanyIds: new Set([LegalEntityIdSchema.make(company)]),
          workloadKeys: new Set(bound),
        }),
    },
  });

type RateRead = typeof applicableTaxRuleSetRead | typeof sellerVatRegimeAtInstantRead | typeof taxRuleHistoryRead;

const answerOf = Effect.fn('SymmyImportRateRead.answer')(function* answerOf({ descriptor }: RateRead, call: Call = {}) {
  const { caller = 'merchandise', companyId = company } = call;
  const decision = yield* gateOf(call).decide({
    carrier: { accessActor: descriptor.accessActor, accessDeclaration: descriptor.accessDeclaration },
    legalEntityScope: descriptor.legalEntityScope,
    now: DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00Z')),
    scope: scopeOf(caller, companyId),
  });
  return [decision.outcome, ...decision.reasons.map(({ code }) => code)];
});

for (const read of [applicableTaxRuleSetRead, sellerVatRegimeAtInstantRead]) {
  const { readKey } = read.descriptor;

  it.effect(`${readKey} admits the Symmy catalog import through Merchandise in its company`, () =>
    Effect.gen(function* admitsImport() {
      expect(yield* answerOf(read)).toEqual(['ALLOWED', 'allow.actor_identity']);
    }),
  );

  it.effect(`${readKey} refuses every other workload, company, caller and a direct key`, () =>
    Effect.gen(function* refusesOthers() {
      const invalid = ['DENIED', 'deny.actor_subject_invalid'];
      // An account bound only to another Symmy job, or to nothing.
      expect(yield* answerOf(read, { bound: ['demo.merchandise.symmy-order-import-result'] })).toEqual(invalid);
      expect(yield* answerOf(read, { bound: ['demo.merchandise.symmy-order-export'] })).toEqual(invalid);
      expect(yield* answerOf(read, { bound: [] })).toEqual(invalid);
      expect(yield* answerOf(read, { companyId: otherCompany })).toEqual(['DENIED', 'deny.workload_unbound']);
      expect(yield* answerOf(read, { caller: 'finance-billing' })).toEqual(invalid);
      expect(yield* answerOf(read, { caller: 'pricing' })).toEqual(['DENIED', 'deny.actor_unbound']);
      expect(yield* answerOf(read, { kind: 'agent' })).toEqual(invalid);
      expect(yield* answerOf(read, { caller: null })).toEqual(['DENIED', 'deny.workload_forbidden']);
    }),
  );
}

it.effect('keeps the Tax Rule history closed to the Symmy catalog import', () =>
  Effect.gen(function* keepsHistoryClosed() {
    expect(yield* answerOf(taxRuleHistoryRead)).toEqual(['DENIED', 'deny.actor_subject_invalid']);
  }),
);
