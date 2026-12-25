import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AgentIdSchema } from '../../src/access/ids.ts';
import type { Holder } from '../../src/access/model.ts';
import { makeTenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { person, principalHolder, tenant } from './access-decision-support.ts';

/*
 * Every governed read asks for its scope twice and every Action four times. That question is about the holders taking
 * part, so its statement must name them: a tenant with 50 000 customers has 100 000 memberships, and reading them all
 * to find one person's made every decision as slow as the tenant is large.
 */

const agentId = AgentIdSchema.make('00000000-0000-4000-8000-000000000012');
const scope: OperationalScope = Object.freeze({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000005',
    authContextRef: 'better-auth-session:asked-holders',
    authMethod: 'session',
    principalId: person,
    tenantId: tenant,
  }),
  correlationId: 'asked-holders',
});

interface MembershipRead {
  readonly params: readonly unknown[];
  readonly statement: string;
}

const membershipReadsOf = (holders: readonly Holder[]) =>
  Effect.gen(function* membershipReads() {
    const reads: MembershipRead[] = [];
    const executor = yield* makeTestDatabase((statement, params) => {
      if (statement.includes('"access_memberships"')) {
        reads.push({ params, statement });
      }
      return Effect.succeed(
        statement.includes('current_user') ? [{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenant }] : [],
      );
    });
    const loader = makeTenantIntentLoader({ enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, executor });
    yield* loader.loadScope(scope, { holders, tenantId: tenant });
    return reads;
  });

it.effect('the scope read selects the unrevoked memberships of the asked holders, never of the whole tenant', () =>
  Effect.gen(function* askedHoldersOnly() {
    const reads = yield* membershipReadsOf([principalHolder(), { _tag: 'Agent', agentId }]);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.params).toEqual([tenant, person, agentId]);
    expect(reads[0]?.statement).toMatch(/"principal_id" = \$2 and .*"agent_id" is null/u);
    expect(reads[0]?.statement).toMatch(/"principal_id" is null and .*"agent_id" = \$3/u);
    // The status stays a literal: as a parameter it would keep a generic plan off the partial unique indexes.
    expect(reads[0]?.statement).toMatch(/"status" <> 'revoked'/u);
  }),
);

it.effect('a scope read without a holder matches nobody, never everybody', () =>
  Effect.gen(function* noHolder() {
    const reads = yield* membershipReadsOf([]);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.params).toEqual([tenant]);
    expect(reads[0]?.statement).toMatch(/and \(false\)/u);
  }),
);
