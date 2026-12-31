import { randomUUID } from 'node:crypto';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  defineDatabaseIdentityEnrollment,
  findPostgresFailure,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { and, eq, like } from 'drizzle-orm';

import { SetSourceProductVisibilityPayloadSchema } from '../../shared/domain/source-product-visibility.ts';
import {
  applicabilityBindingEndFacts,
  applicabilityBindings,
  ruleRevisions,
  stableRules,
} from '../../src/database/schema.ts';
import { publicationRulesOver } from '../../src/services/publication-disclosure.service.ts';
import { sourceProductVisibilityPersistenceForScope } from '../../src/services/source-product-visibility.service.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { RetireRulePayloadSchema } from '../../shared/actions/policy-administration.ts';
import type { SourceVisibilityRuleCreation } from '../../src/services/source-product-visibility.service.ts';
import {
  assortmentMeaningFingerprint,
  assortmentPolicyPersistenceForScope,
  stableRuleRef,
} from '../../src/services/policy-administration.service.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const enrollment = defineDatabaseIdentityEnrollment([]);

const databases = Effect.gen(function* visibilityDatabases() {
  const connections = yield* loadDatabaseIdentityConnections({ enrollment, envPath: '/dev/null' });
  const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
  const issuer = yield* makeTestPgClient(yield* identityConnectionString(connections, SHELL_GATEWAY_ISSUER_IDENTITY));
  const request = yield* makeTestPgClient(yield* identityConnectionString(connections, ASSORTMENT_REQUEST_IDENTITY));
  const [admin, runtime] = yield* Effect.all(
    [makeTestDatabaseFromClient(adminClient, coreRelations), makeTestDatabaseFromClient(request, coreRelations)],
    { concurrency: 1 },
  );
  const sealed: GuestVisibilityDatabases = { admin, gateway: { admin: adminClient, issuer }, runtime };
  return sealed;
});

const sourceRef = 'abra/products';

/** One source statement, written as the Assortment request login under the Seller's own company scope. */
const state = (
  fixture: GuestVisibilityFixture,
  productId: string,
  offered: { readonly B2B: boolean; readonly B2C: boolean },
) =>
  fixture.asRuntime((transaction) =>
    sourceProductVisibilityPersistenceForScope(transaction, fixture.scope).apply(
      Schema.decodeUnknownSync(SetSourceProductVisibilityPayloadSchema)({
        productId,
        reason: 'Source visibility test',
        scopes: [
          { channelId: 'B2C', offered: offered.B2C },
          { channelId: 'B2B', offered: offered.B2B },
        ],
        sourceEffectId: randomUUID(),
        sourceRef,
      }),
      randomUUID(),
    ),
  );

/** The current public rules of the Product, as `channel:effect`, whoever wrote them. */
const rulesOf = (fixture: GuestVisibilityFixture, productId: string) =>
  fixture
    .asTenantRuntime((transaction) =>
      publicationRulesOver(transaction).readRules(
        [fixture.legalEntityId],
        DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
      ),
    )
    .pipe(
      Effect.map(({ bindings }) =>
        bindings
          .filter((binding) => binding.selectorResourceId.toString().includes(productId))
          .map((binding) => `${binding.channelResourceId}:${binding.revisionEffect}`)
          .toSorted(),
      ),
    );

/** Retire through the Tenant's enrolled Assortment request role, not the administrative login. */
const retire = (fixture: GuestVisibilityFixture, rule: SourceVisibilityRuleCreation) =>
  fixture.asTenantRuntime((transaction) => {
    const { legalEntityId: _seller, trustedStorefrontId: _storefront, ...scope } = fixture.scope;
    const payload = Schema.decodeUnknownSync(RetireRulePayloadSchema)({
      effectiveAt: '2020-01-01T00:00:00.000Z',
      expectedBasisFingerprint: assortmentMeaningFingerprint({
        latestRevisionId: rule.ruleRevisionId,
        latestRevisionNumber: rule.revisionNumber,
        retired: false,
        stableCode: rule.stableCode,
      }),
      provenanceRef: 'acceptance:retire',
      reason: 'Retire the source rule',
      stableRuleRef: stableRuleRef(fixture.tenantId, rule.stableRuleId),
    });
    return assortmentPolicyPersistenceForScope(transaction, scope).retireRule({
      ...payload,
      actionInvocationId: randomUUID(),
      actorPrincipalId: scope.principalId,
      tenantId: fixture.tenantId,
    });
  });

it.live('writes the source rules of a Product once, changes only what differs and keeps other rules', () =>
  Effect.scoped(
    Effect.gen(function* sourceStatements() {
      const sealed = yield* databases;
      const fixture = guestVisibilityFixture(sealed);
      const productId = randomUUID();
      // A rule somebody else wrote for the same Product and scope is never the source's to end.
      const manual = yield* fixture.bind({ effect: 'DENY', selector: { productId } });

      const first = yield* state(fixture, productId, { B2B: false, B2C: true });
      expect(first.createdRules.map(({ effect }) => effect).toSorted()).toEqual(['ALLOW', 'DENY']);
      expect(first.createdBindings).toHaveLength(2);
      expect(first.endedBindingIds).toEqual([]);

      const repeated = yield* state(fixture, productId, { B2B: false, B2C: true });
      expect([repeated.createdRules, repeated.createdBindings, repeated.endedBindingIds]).toEqual([[], [], []]);

      const flipped = yield* state(fixture, productId, { B2B: true, B2C: false });
      expect(flipped.createdRules).toEqual([]);
      expect(flipped.createdBindings).toHaveLength(2);
      expect([...flipped.endedBindingIds].toSorted()).toEqual(
        first.createdBindings.map(({ bindingId }) => bindingId).toSorted(),
      );
      expect(flipped.endedBindingIds).not.toContain(manual.bindingId);

      const ends = yield* sealed.admin
        .select({
          action: applicabilityBindingEndFacts.actionInvocationId,
          bindingId: applicabilityBindingEndFacts.applicabilityBindingId,
          key: applicabilityBindingEndFacts.idempotencyKey,
        })
        .from(applicabilityBindingEndFacts)
        .where(eq(applicabilityBindingEndFacts.tenantId, fixture.tenantId));
      expect(ends).toHaveLength(2);
      expect(new Set(ends.map(({ action }) => action)).size).toBe(1);
      for (const { action, bindingId, key } of ends) {
        expect(key).toBe(`${action}:end-${bindingId}`);
      }
      const bindings = yield* sealed.admin
        .select({ id: applicabilityBindings.applicabilityBindingId })
        .from(applicabilityBindings)
        .where(eq(applicabilityBindings.tenantId, fixture.tenantId));
      expect(bindings).toHaveLength(5);
      // Assortment reads of the current rules see the latest statement beside the manual rule.
      expect(yield* rulesOf(fixture, productId)).toEqual(['B2B:ALLOW', 'B2C:DENY', 'B2C:DENY']);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('gives each company its own bindings and continues on a new rule after the source rule was retired', () =>
  Effect.scoped(
    Effect.gen(function* companiesAndRetirement() {
      const sealed = yield* databases;
      const first = guestVisibilityFixture(sealed);
      const second = guestVisibilityFixture(sealed, { tenantId: first.tenantId });
      const productId = randomUUID();
      const offered = { B2B: true, B2C: true };
      const written = yield* state(first, productId, offered);
      const other = yield* state(second, productId, offered);
      // The rule is a Tenant fact both companies bind; each company has its own applicability.
      expect(other.createdRules).toEqual([]);
      expect(other.createdBindings).toHaveLength(2);
      const [allow] = written.createdRules;
      if (allow === undefined) {
        return yield* Effect.die(new Error('Expected the source rule'));
      }
      expect(yield* retire(first, allow)).toEqual({ retired: true });
      const hidden = yield* state(first, productId, { B2B: false, B2C: false });
      const shown = yield* state(first, productId, offered);
      expect(hidden.createdBindings).toHaveLength(2);
      expect(shown.createdRules).toHaveLength(1);
      const codes = yield* sealed.admin
        .select({ stableCode: stableRules.stableCode })
        .from(stableRules)
        .where(and(eq(stableRules.tenantId, first.tenantId), eq(stableRules.stableRuleId, allow.stableRuleId)));
      expect(codes[0]?.stableCode).toMatch(/^source-visibility\.[0-9a-f]{48}\.allow\.1$/u);
      expect(shown.createdRules[0]?.stableCode).toMatch(/\.allow\.2$/u);
      return yield* Effect.void;
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('lets a company add only the first revision of a source rule, never meaning on another rule', () =>
  Effect.scoped(
    Effect.gen(function* revisionInsertGuard() {
      const sealed = yield* databases;
      const fixture = guestVisibilityFixture(sealed);
      const productId = randomUUID();
      const written = yield* state(fixture, productId, { B2B: true, B2C: true });
      const [own] = written.createdRules;
      yield* fixture.bind({ effect: 'DENY', selector: { productId: randomUUID() } });
      if (own === undefined) {
        return yield* Effect.die(new Error('Expected the source rule'));
      }
      const [held] = yield* sealed.admin
        .select({ stableRuleId: stableRules.stableRuleId })
        .from(stableRules)
        .where(and(eq(stableRules.tenantId, fixture.tenantId), like(stableRules.stableCode, 'guest.%')));
      const addRevision = (stableRuleId: string, revisionNumber: number) =>
        fixture
          .asRuntime((transaction) =>
            transaction.insert(ruleRevisions).values({
              actionInvocationId: randomUUID(),
              actorPrincipalId: fixture.scope.principalId,
              effect: 'ALLOW',
              idempotencyKey: randomUUID(),
              provenanceRef: 'source-visibility:abra/products',
              purpose: 'VISIBILITY',
              reason: 'Add meaning to a rule',
              revisionNumber,
              selectorKind: 'PRODUCT',
              selectorTargetOwnerModuleId: 'commerce.catalog',
              selectorTargetResourceId: productId,
              selectorTargetResourceType: 'commerce.catalog.product',
              semanticFingerprint: 'a'.repeat(64),
              stableRuleId,
              tenantId: fixture.tenantId,
            }),
          )
          .pipe(Effect.flip);
      const refusals = [
        yield* addRevision(own.stableRuleId, 2),
        yield* addRevision(held?.stableRuleId ?? randomUUID(), 1),
      ];
      for (const refusal of refusals) {
        expect(Option.map(findPostgresFailure(refusal), ({ code }) => code)).toEqual(Option.some('42501'));
      }
      return yield* Effect.void;
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('replaces a binding left on a retired rule when the source states the same again', () =>
  Effect.scoped(
    Effect.gen(function* restatedAfterRetirement() {
      const sealed = yield* databases;
      const fixture = guestVisibilityFixture(sealed);
      const productId = randomUUID();
      const offered = { B2B: true, B2C: true };
      const written = yield* state(fixture, productId, offered);
      const [allow] = written.createdRules;
      if (allow === undefined) {
        return yield* Effect.die(new Error('Expected the source rule'));
      }
      expect(yield* retire(fixture, allow)).toEqual({ retired: true });
      const restated = yield* state(fixture, productId, offered);
      expect([...restated.endedBindingIds].toSorted()).toEqual(
        written.createdBindings.map(({ bindingId }) => bindingId).toSorted(),
      );
      expect(restated.createdRules[0]?.stableCode).toMatch(/\.allow\.2$/u);
      expect(restated.createdBindings).toHaveLength(2);
      const repeated = yield* state(fixture, productId, offered);
      expect([repeated.createdBindings, repeated.endedBindingIds]).toEqual([[], []]);
      return yield* Effect.void;
    }),
  ).pipe(withStandInDatabaseClock),
);
