import { DateTime, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { FailureDetailSchema } from '../../../shared/diagnostic-contracts.ts';
import { RevisionIssuanceIdSchema } from '../../../shared/lifecycle-identifiers.ts';
import {
  GenerationAttemptIdSchema,
  PublicationRevisionIdSchema,
  PublicationTargetIdSchema,
} from '../../../src/domain/identifiers.ts';
import { offerVariantKey } from '../../../src/domain/items.ts';
import { contentScopeOfCategory, RECORD_CATEGORIES } from '../../../src/lifecycle/evidence.ts';
import { OfferIdentityKeySchema, offerExternalId, offerIdentityKey } from '../../../src/offers/external-id.ts';
import { problemGroups } from '../../../src/operations/problem-reads.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import { REPORT_MAX_ENTRIES } from '../../../src/ports/output-builder.ts';
import type { OutputBuilders } from '../../../src/ports/output-builder.ts';
import { RetentionRulesPort } from '../../../src/ports/retention-rules.ts';
import { RetentionEvaluatedBuildersLive } from '../../../src/refresh/retention-evaluation.ts';
import {
  acceptanceServices,
  boundedUntil,
  buildersOver,
  deactivate,
  documentPath,
  expireRunningLease,
  heldBuild,
  makeAcceptanceWorld,
  ownerInputs,
  requestRefresh,
  serve,
  setExclusion,
  sha256Of,
  shop,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import type { OwnerFacts } from '../../support/acceptance-world.fixture.ts';
import { offer, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import type { SellablePage, WorldOffer, WorldOptions } from '../../support/feed-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { ownerDown, testEvidence } from '../../support/owner-ports.fixture.ts';
import { instantIn, pastInstant } from '../../support/real-time.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { feedItemsOf, textOf } from '../../support/xml-wellformed.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

// A local HTTP boundary over the D27 document service. All owners are fixtures.
// Only the seller rule test adds the production retention evaluator.
const itemA = selectionOf({ variantId: selectionId(11) });
const itemB = selectionOf({ variantId: selectionId(12) });
const [keyA, keyB] = [offerIdentityKey(itemA), offerIdentityKey(itemB)];

const named = (name: string, selection: typeof itemA, patch: Partial<WorldOffer> = {}) =>
  offer(selection, {
    address: `https://obchod.cz/p/${name}`,
    description: { brandName: 'Acme', description: `Description of ${name}.`, name },
    ...patch,
  });

const both: OwnerFacts = { offers: [named('item-a', itemA), named('item-b', itemB)] };
/** The Catalog answers its whole inventory and says that it cannot establish B now: neither sellable nor gone. */
const withoutProofOfB: OwnerFacts = {
  inventory: { notEstablished: [{ productId: itemB.productId, variantId: itemB.variantId }] },
  offers: [named('item-a', itemA)],
};

const wording = 'Approved wording of A.';
const approvedText = {
  offers: [named('item-a', itemA, { approvedText: wording }), named('item-b', itemB)],
};
const changed = { offers: [named('item-a', itemA, { price: '99.00' }), named('item-b', itemB)] };

type Decorate = (builders: Layer.Layer<OutputBuilders>) => Layer.Layer<OutputBuilders>;

const refreshThrough = Effect.fnUntraced(function* refreshThrough(
  world: LifecycleWorld,
  target: SeededTarget,
  facts: OwnerFacts,
  decorate: Decorate,
) {
  yield* requestRefresh(world, target);
  return yield* workerRun(world, target, decorate(buildersOver(world, ownerInputs(facts))));
});

// A bound on completeness is opt-in. The original expiry test bounds only the inputs.
const holdingFor =
  (validUntil: DateTime.Utc, unbounded?: 'AVAILABILITY' | 'COMPLETENESS'): Decorate =>
  (builders) => {
    if (unbounded === 'COMPLETENESS') {
      return boundedUntil(builders, validUntil);
    }
    const bounds = { completenessUntil: validUntil };
    return boundedUntil(builders, validUntil, unbounded === undefined ? bounds : { ...bounds, unbounded });
  };

const S = '"channel_publication"';
const variantB = offerVariantKey(itemB.productId, itemB.variantId);
const missingB = { key: variantB, reason: 'CATALOG_NOT_ESTABLISHED' };
const NOT_VERIFIED = 'MANDATORY_FACT_UNVERIFIABLE:PUBLISHED_ITEM_NOT_VERIFIED';
const RETENTION_GATED = 'MANDATORY_FACT_UNVERIFIABLE:retention_rule_not_approved';
const ZERO = 'NO_ELIGIBLE_ITEMS:NO_ELIGIBLE_OFFER';

const Published = Schema.Struct({
  activation: Schema.Int,
  attemptId: GenerationAttemptIdSchema,
  digest: Schema.String,
  issuanceId: RevisionIssuanceIdSchema,
  itemKeys: Schema.Array(OfferIdentityKeySchema),
  revisionId: PublicationRevisionIdSchema,
});

/** Bind the pointer to the issued attempt, its listed keys and the digest of its XML. */
const publishedOf = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(
      Published,
      `SELECT p.activation_epoch AS activation, p.revision_id::text AS "revisionId", i.id::text AS "issuanceId",
       r.attempt_id::text AS "attemptId", encode(f.sha256, 'hex') AS digest,
       ARRAY(SELECT item_key FROM ${S}.attempt_item WHERE tenant_id = p.tenant_id
         AND attempt_id = r.attempt_id AND list = 'listed' ORDER BY item_key) AS "itemKeys"
     FROM ${S}.published_revision p
     JOIN ${S}.issuance i ON i.tenant_id = p.tenant_id AND i.id = p.issuance_id AND i.revision_id = p.revision_id
     JOIN ${S}.publication_revision r ON r.tenant_id = p.tenant_id AND r.id = p.revision_id
     JOIN ${S}.revision_artifact f ON f.tenant_id = p.tenant_id AND f.revision_id = r.id AND f.name = 'feed.xml'
     WHERE p.tenant_id = $1 AND p.target_id = $2`,
      [target.tenantId, target.targetId],
    )
    .pipe(Effect.map(([row]) => row));

/** Counts also include any unissued candidates. */
const historyOf = Effect.fnUntraced(function* historyOf(world: LifecycleWorld, target: SeededTarget) {
  const [history] = yield* world.select(
    Schema.Struct({ ended: Schema.Array(Schema.String), issuances: Schema.Int, revisions: Schema.Int }),
    `SELECT (SELECT count(*)::int FROM ${S}.publication_revision WHERE tenant_id = $1 AND target_id = $2) AS revisions,
       (SELECT count(*)::int FROM ${S}.issuance WHERE tenant_id = $1 AND target_id = $2) AS issuances,
       ARRAY(SELECT item_key FROM ${S}.attempt_item WHERE tenant_id = $1 AND target_id = $2 AND change = 'ENDED'
         ORDER BY item_key) AS ended`,
    [target.tenantId, target.targetId],
  );
  return { ...history, published: yield* publishedOf(world, target) };
});

const Attempt = Schema.Struct({
  diagnostics: FailureDetailSchema,
  ended: Schema.Array(Schema.String),
  findings: Schema.Array(Schema.Struct({ key: Schema.String, list: Schema.String, reason: Schema.String })),
  generation: Schema.Int,
  id: GenerationAttemptIdSchema,
  listed: Schema.Array(Schema.String),
  proof: Schema.Array(Schema.String),
  reason: Schema.OptionFromNullOr(Schema.String),
  state: Schema.String,
});

const attemptOf = Effect.fnUntraced(function* attemptOf(world: LifecycleWorld, target: SeededTarget) {
  const [attempt] = yield* world.select(
    Attempt,
    `SELECT a.id::text, a.generation_sequence::int AS generation, a.state, a.failure_reason AS reason,
        CASE WHEN a.state = 'FAILED' THEN a.failure_detail ELSE a.build_report END AS diagnostics,
        ARRAY(SELECT owner FROM ${S}.source_evidence WHERE tenant_id = a.tenant_id AND attempt_id = a.id
          AND role = 'COMPLETENESS') AS proof,
        ARRAY(SELECT item_key FROM ${S}.attempt_item WHERE tenant_id = a.tenant_id AND attempt_id = a.id
          AND list = 'listed' ORDER BY item_key) AS listed,
        ARRAY(SELECT item_key FROM ${S}.attempt_item WHERE tenant_id = a.tenant_id AND attempt_id = a.id
          AND change = 'ENDED' ORDER BY item_key) AS ended,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('key', item_key, 'list', list, 'reason', reason)), '[]')
          FROM ${S}.attempt_item WHERE tenant_id = a.tenant_id AND attempt_id = a.id AND reason IS NOT NULL) AS findings
      FROM ${S}.publication_target t JOIN ${S}.generation_attempt a
        ON a.tenant_id = t.tenant_id AND a.target_id = t.id AND a.generation_sequence = t.generation_sequence
      WHERE t.tenant_id = $1 AND t.id = $2`,
    [target.tenantId, target.targetId],
  );
  return attempt ?? (yield* Effect.die('Expected an attempt of the current generation'));
});

const sequencesOf = Effect.fnUntraced(function* sequencesOf(world: LifecycleWorld, target: SeededTarget) {
  const [row] = yield* world.select(
    Schema.Struct({ generation: Schema.Int, invalidation: Schema.Int, state: Schema.String }),
    `SELECT generation_sequence::int AS generation, invalidation_sequence::int AS invalidation, intent_state AS state
     FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
    [target.tenantId, target.targetId],
  );
  return row ?? (yield* Effect.die('Expected a publication target'));
});

const invalidationsAfter = (world: LifecycleWorld, target: SeededTarget, sequence: number) =>
  world.select(
    Schema.Struct({
      key: Schema.String,
      reason: Schema.String,
      sequence: Schema.Int,
      subject: Schema.OptionFromNullOr(Schema.String),
    }),
    `SELECT business_intent_key AS key, reason, sequence::int, subject_key AS subject FROM ${S}.invalidation
     WHERE tenant_id = $1 AND target_id = $2 AND sequence > $3 ORDER BY sequence`,
    [target.tenantId, target.targetId, sequence],
  );

/** Require a fresh failure and exactly the effects of that failure, including when two reasons repeat. */
const failedRefresh = Effect.fnUntraced(function* failedRefresh(
  world: LifecycleWorld,
  target: SeededTarget,
  facts: OwnerFacts,
  decorate: Decorate,
  reason: string,
  stop?: string,
) {
  const before = yield* sequencesOf(world, target);
  const history = yield* historyOf(world, target);
  yield* requestRefresh(world, target);
  const held = yield* heldBuild(world, target, decorate(buildersOver(world, ownerInputs(facts))));
  const result = yield* held.release;
  expect(result).toEqual({ outcome: 'NOT_STAGED', reason: reason.split(':')[0] });
  const attempt = yield* attemptOf(world, target);
  const zero = reason === ZERO;
  expect(attempt).toMatchObject({
    ended: zero ? [keyA, keyB] : [],
    generation: before.generation + 1,
    proof: zero ? ['CATALOG'] : [],
    reason: Option.some(reason),
    state: 'FAILED',
  });
  const sequence = before.invalidation + (stop === undefined ? 0 : 1);
  expect(yield* sequencesOf(world, target)).toEqual({
    generation: attempt.generation,
    invalidation: sequence,
    state: 'ACTIVE',
  });
  expect(yield* invalidationsAfter(world, target, before.invalidation)).toEqual(
    stop === undefined
      ? []
      : [
          {
            key: `${zero ? 'no-eligible-items' : 'continuity'}:${attempt.id}`,
            reason: zero ? 'OWNER_SIGNAL' : 'REVALIDATION',
            sequence,
            subject: Option.some(stop),
          },
        ],
  );
  expect(yield* historyOf(world, target)).toEqual(zero ? { ...history, ended: [keyA, keyB] } : history);
  yield* Effect.logInfo('Checked failed feed attempt').pipe(
    Effect.annotateLogs({
      attemptId: attempt.id,
      generation: attempt.generation,
      reason,
      sequence,
      stop: stop ?? 'none',
      targetId: target.targetId,
    }),
  );
  return { ...attempt, built: held.built };
});

type Server = Effect.Success<ReturnType<typeof serve>>;

const downloadIssued = Effect.fnUntraced(function* downloadIssued(
  world: LifecycleWorld,
  { download }: Server,
  target: SeededTarget,
  result: Effect.Success<ReturnType<typeof workerRun>>,
  keys: readonly string[],
  descriptionA = 'Description of item-a.',
) {
  const history = yield* historyOf(world, target);
  const published = history.published ?? (yield* Effect.die('Expected a published revision'));
  expect(result).toEqual({ outcome: 'ISSUED', revisionId: published.revisionId });
  expect(published.itemKeys).toEqual(keys);
  const served = yield* download(documentPath(target));
  expect(served.status).toBe(200);
  const digest = yield* sha256Of(served.bytes);
  const etag = `"${published.revisionId}.${digest}"`;
  expect([published.digest, served.headers['etag']]).toEqual([digest, etag]);
  const items = feedItemsOf(served.text).map((item) => ({
    description: textOf(item, 'DESCRIPTION'),
    id: textOf(item, 'ITEM_ID'),
    name: textOf(item, 'PRODUCTNAME'),
  }));
  const expected = [{ description: descriptionA, id: yield* offerExternalId(itemA), name: 'item-a' }];
  if (keys.includes(keyB)) {
    expected.push({ description: 'Description of item-b.', id: yield* offerExternalId(itemB), name: 'item-b' });
  }
  expect(items).toHaveLength(expected.length);
  expect(items).toEqual(expect.arrayContaining(expected));
  yield* Effect.logInfo('Checked issued feed').pipe(
    Effect.annotateLogs({
      targetId: target.targetId,
      ...published,
      etag,
      itemKeys: keys.join(' '),
    }),
  );
  return { etag, history, published, served };
});

const issuedPair = Effect.fnUntraced(function* issuedPair(
  world: LifecycleWorld,
  server: Server,
  target: SeededTarget,
  decorate: Decorate,
  facts: OwnerFacts = both,
) {
  const result = yield* refreshThrough(world, target, facts, decorate);
  const issued = yield* downloadIssued(
    world,
    server,
    target,
    result,
    [keyA, keyB],
    facts === approvedText ? wording : undefined,
  );
  expect(issued.history).toMatchObject({ ended: [], issuances: 1, revisions: 1 });
  return issued;
});

type Issued = Effect.Success<ReturnType<typeof issuedPair>>;

const expectKept = Effect.fnUntraced(function* expectKept({ download }: Server, target: SeededTarget, issued: Issued) {
  const path = documentPath(target);
  const kept = yield* download(path);
  expect([kept.status, kept.headers['etag'], kept.bytes]).toEqual([200, issued.etag, issued.served.bytes]);
  const cached = yield* download(path, { 'if-none-match': issued.etag });
  expect([cached.status, cached.headers['etag'], cached.bytes.byteLength]).toEqual([304, issued.etag, 0]);
});

const expectStopped = Effect.fnUntraced(function* expectStopped(
  { download }: Server,
  target: SeededTarget,
  etag: string,
  status = 503,
) {
  for (const headers of [{}, { 'if-none-match': etag }]) {
    const stopped = yield* download(documentPath(target), headers);
    expect([stopped.status, stopped.headers['cache-control'], stopped.headers['etag']]).toEqual([
      status,
      'no-store',
      undefined,
    ]);
    expect(stopped.text).not.toMatch(/<\?xml|<SHOP|<ITEM_ID|item-a|item-b/u);
  }
});

const expectEvidence = Effect.fnUntraced(function* expectEvidence(
  world: LifecycleWorld,
  target: SeededTarget,
  issued: Issued,
  unbounded?: 'AVAILABILITY' | 'COMPLETENESS',
) {
  const rows = yield* world.select(
    Schema.Struct({ expired: Schema.Boolean, owner: Schema.String, role: Schema.String, unbounded: Schema.Boolean }),
    `SELECT e.role, e.owner, e.valid_until IS NULL AS unbounded, coalesce(e.valid_until <= now(), false) AS expired
      FROM ${S}.revision_evidence r JOIN ${S}.source_evidence e ON e.tenant_id = r.tenant_id AND e.id = r.evidence_id
      WHERE r.tenant_id = $1 AND r.revision_id = $2`,
    [target.tenantId, issued.published.revisionId],
  );
  expect(rows.filter((row) => row.role === 'COMPLETENESS')).toHaveLength(1);
  expect(rows.some((row) => row.role === 'INPUT' && row.owner === 'AVAILABILITY')).toBe(true);
  expect(rows.some((row) => row.expired)).toBe(false);
  for (const row of rows) {
    expect(row.unbounded).toBe(unbounded === 'COMPLETENESS' ? row.role === unbounded : row.owner === unbounded);
  }
});

const expectDoubt = Effect.fnUntraced(function* expectDoubt(
  world: LifecycleWorld,
  target: SeededTarget,
  attempt: Effect.Success<ReturnType<typeof failedRefresh>>,
) {
  if (!Predicate.isTagged(attempt.built, 'Built')) {
    throw new Error('Expected A with a complete inventory and B in doubt');
  }
  expectTagged(attempt.built.completeness, 'SetComplete');
  expect(attempt.built.items?.listed.map(({ key }) => key)).toEqual([keyA]);
  expect(attempt.built.items?.findings).toContainEqual({ ...missingB, list: 'missing' });
  expect(attempt.listed).toEqual([keyA]);
  expect(attempt.findings).toContainEqual({ ...missingB, list: 'missing' });
  expect(attempt.diagnostics).toMatchObject({
    code: 'PUBLISHED_ITEM_NOT_VERIFIED',
    detail: expect.stringContaining(keyB),
    report: { ended: [], missing: [missingB] },
  });
  const seen = yield* world.inTenant(target.tenantId, (transaction) =>
    problemGroups(transaction, { targetId: PublicationTargetIdSchema.make(target.targetId) }),
  );
  expect(seen.coverage).toMatchObject({ attemptId: attempt.id, attemptState: 'FAILED' });
  expect(seen.itemChanges?.groups.map(({ change, itemKeys }) => ({ change, keys: itemKeys.toSorted() }))).toEqual([
    { change: 'UNVERIFIED', keys: [keyA, keyB] },
  ]);
});

const issue = (world: LifecycleWorld, target: SeededTarget, revisionId: string, expectedPrevious?: string) =>
  world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).switching.issue({ expectedPrevious, revisionId }),
  );

const stageOnly = Effect.fnUntraced(function* stageOnly(
  world: LifecycleWorld,
  target: SeededTarget,
  facts: OwnerFacts,
  decorate: Decorate,
) {
  yield* requestRefresh(world, target);
  const failure = yield* workerRun(world, target, decorate(buildersOver(world, ownerInputs(facts))), {
    actions: { unanswered: 'ISSUE_NOT_TAKEN' },
  }).pipe(Effect.flip);
  expectTagged(failure, 'SystemActionUnavailable', { failure: 'TimeoutError' });
  const attempt = yield* attemptOf(world, target);
  expect(attempt.state).toBe('COMPLETED');
  const [revision] = yield* world.select(
    Schema.Struct({ id: Schema.String }),
    `SELECT id::text FROM ${S}.publication_revision WHERE tenant_id = $1 AND target_id = $2 AND attempt_id = $3`,
    [target.tenantId, target.targetId, attempt.id],
  );
  return { id: revision?.id ?? (yield* Effect.die('Expected a staged revision')), listed: attempt.listed };
});

const expectExcluded = Effect.fnUntraced(function* expectExcluded(
  world: LifecycleWorld,
  target: SeededTarget,
  issued: Issued,
) {
  const attempt = yield* attemptOf(world, target);
  expect(attempt.id).toBe(issued.published.attemptId);
  expect(attempt.ended).toEqual([keyB]);
  expect(attempt.diagnostics.report?.ended).toEqual([{ cause: 'TENANT_EXCLUSION', key: keyB }]);
  const exclusion = { key: keyB, reason: 'TENANT_EXCLUDED' };
  expect(attempt.diagnostics.report?.withheld).toEqual([exclusion]);
  expect(attempt.findings).toContainEqual({ ...exclusion, list: 'withheld' });
});

/** TEST-ONLY. No approved period or deployment permission. */
const TEST_ONLY_RULE = {
  dispositionOutcome: 'RETAIN' as const,
  effectiveFrom: DateTime.makeUnsafe('2026-01-01T00:00:00Z'),
  ruleRef: 'test-only-rule-no-approval',
  ruleVersion: 1,
};

const retentionFor = (inner: Decorate, missingFor?: string) => {
  const calls: { controller: string; scopes: readonly string[] }[] = [];
  const rules = Layer.succeed(RetentionRulesPort, {
    statuses: (controller, scopes) =>
      Effect.sync(() => {
        calls.push({ controller, scopes });
        return {
          _tag: 'Answered' as const,
          scopes: scopes.map((contentScopeRef) =>
            controller === missingFor && contentScopeRef === 'commerce.channel-publication.record:PUBLICATION_ITEM'
              ? { contentScopeRef, status: 'NO_APPROVED_RULE' as const }
              : { contentScopeRef, rule: TEST_ONLY_RULE, status: 'RULE_APPROVED' as const },
          ),
        };
      }),
  });
  const decorate: Decorate = (builders) =>
    RetentionEvaluatedBuildersLive.pipe(Layer.provide(Layer.merge(inner(builders), rules)));
  return { calls, decorate };
};

const expectGated = Effect.fnUntraced(function* expectGated(
  world: LifecycleWorld,
  target: SeededTarget,
  facts: OwnerFacts,
  decorate: Decorate,
  stop?: string,
) {
  const attempt = yield* failedRefresh(world, target, facts, decorate, RETENTION_GATED, stop);
  expect(attempt.diagnostics.report?.retention?.unresolved).toEqual([
    { category: 'PUBLICATION_ITEM', obligation: 'APPLICABLE_RULE_NOT_APPROVED' },
  ]);
});

const evidence = testEvidence('CATALOG');
const next = OpaqueCursorSchema.make('after-first-page');
const more = { _tag: 'MorePages', evidence, items: [itemA], next } as const;
const final = { _tag: 'FinalPage', completeness: { _tag: 'SetComplete', evidence }, evidence, items: [itemA] } as const;
const expired = { _tag: 'IncompleteTraversal', evidence, reason: 'CURSOR_EXPIRED' } as const;

const scripted = (...pages: readonly SellablePage[]) => {
  const cursors: (string | undefined)[] = [];
  const inventory: WorldOptions = {
    sellableSelections: (_scope, _language, cursor) =>
      Effect.sync(() => {
        const page = pages[cursors.length];
        cursors.push(cursor);
        if (page === undefined) {
          throw new Error('Unexpected extra Catalog page');
        }
        return page;
      }),
  };
  return { cursors, facts: { ...both, inventory } };
};

it.layer(Layer.merge(acceptanceServices, standInDatabaseClock), { excludeTestServices: true })(
  'acceptance #2387: an issued feed against doubt, exclusion, lost inventory and missing retention rules',
  (suite) => {
    suite.effect(
      'an unverified published item makes no shorter file: the same bytes while every owner bound holds, else none',
      () =>
        Effect.scoped(
          Effect.gen(function* unverifiedItem() {
            const world = yield* makeAcceptanceWorld;
            const server = yield* serve(world);
            const tenantId = yield* uuid;
            const cases = [
              [both, undefined, undefined],
              [both, 'AVAILABILITY', 'UNBOUNDED_EVIDENCE'],
              [both, 'COMPLETENESS', 'UNBOUNDED_EVIDENCE'],
              [approvedText, undefined, 'OWNER_HOLDS_COPY'],
              [both, undefined, 'PREVIOUS_REVISION_NOT_SAFE'],
            ] as const;
            for (const [facts, unbounded, stop] of cases) {
              const { target } = yield* shop(world, tenantId);
              const expires = stop === 'PREVIOUS_REVISION_NOT_SAFE';
              const until = yield* instantIn(expires ? 4 : 3600);
              const issued = yield* issuedPair(world, server, target, holdingFor(until, unbounded), facts);
              yield* expectEvidence(world, target, issued, unbounded);
              if (expires) {
                yield* pastInstant(until);
              }
              const decorate = holdingFor(yield* instantIn(3600));
              const doubtful = yield* failedRefresh(world, target, withoutProofOfB, decorate, NOT_VERIFIED, stop);
              yield* expectDoubt(world, target, doubtful);
              yield* stop === undefined
                ? expectKept(server, target, issued)
                : expectStopped(server, target, issued.etag);
              const recovery = yield* refreshThrough(world, target, facts, decorate);
              const whole = yield* downloadIssued(
                world,
                server,
                target,
                recovery,
                [keyA, keyB],
                facts === approvedText ? wording : undefined,
              );
              expect(whole.history).toMatchObject({ ended: [], issuances: 2, revisions: 2 });
              expect(whole.served.bytes).toEqual(issued.served.bytes);
            }
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'checks uncertainty beyond the report limit against the published pair while A alone is staged',
      () =>
        Effect.scoped(
          Effect.gen(function* publishedBaseline() {
            const world = yield* makeAcceptanceWorld;
            const server = yield* serve(world);
            const { target } = yield* shop(world, yield* uuid);
            const decorate = holdingFor(yield* instantIn(3600));
            const issued = yield* issuedPair(world, server, target, decorate);
            const offers = [named('item-a', itemA)];
            const candidate = yield* stageOnly(world, target, { offers }, decorate);
            expect(candidate.listed).toEqual([keyA]);
            expect(yield* historyOf(world, target)).toMatchObject({
              issuances: 1,
              published: issued.published,
              revisions: 2,
            });
            const earlier = Array.from({ length: REPORT_MAX_ENTRIES }, (_, i) => ({
              productId: selectionId(0),
              variantId: selectionId(100 + i),
            }));
            const facts = { inventory: { notEstablished: [...earlier, itemB] }, offers };
            const held = yield* failedRefresh(world, target, facts, decorate, NOT_VERIFIED);
            expect(held.diagnostics.detail).toContain(keyB);
            expect(held.diagnostics.report?.missing).not.toContainEqual(missingB);
            expect(held.findings).toContainEqual({ ...missingB, list: 'missing' });
            expect(held.diagnostics.report?.ended).toEqual([]);
            yield* expectKept(server, target, issued);
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'an excluded item leaves the old address and the next file although the Catalog doubts it, and no late build returns it',
      () =>
        Effect.scoped(
          Effect.gen(function* excludedItem() {
            const world = yield* makeAcceptanceWorld;
            const server = yield* serve(world);
            const { target } = yield* shop(world, yield* uuid);
            const decorate = holdingFor(yield* instantIn(3600));
            const issued = yield* issuedPair(world, server, target, decorate);
            yield* requestRefresh(world, target);
            const late = yield* heldBuild(world, target, decorate(buildersOver(world, ownerInputs(changed))));
            expectTagged(late.built, 'Built');
            expect(late.built.items?.listed.map(({ key }) => key).toSorted()).toEqual([keyA, keyB]);
            yield* setExclusion(world, target, itemB, true);
            expect(yield* invalidationsAfter(world, target, 0)).toEqual([
              expect.objectContaining({ reason: 'CONFIGURATION_CHANGED', sequence: 1, subject: Option.none() }),
            ]);
            yield* expectStopped(server, target, issued.etag);
            yield* expireRunningLease(world, target);
            const result = yield* refreshThrough(world, target, withoutProofOfB, decorate);
            const after = yield* downloadIssued(world, server, target, result, [keyA]);
            expect(after.history).toMatchObject({ ended: [keyB], issuances: 2, revisions: 2 });
            yield* expectExcluded(world, target, after);
            expect(yield* late.release).toEqual({ outcome: 'SUPERSEDED' });
            expect(yield* historyOf(world, target)).toEqual(after.history);
            yield* expectKept(server, target, after);
            const relisted = yield* refreshThrough(world, target, both, decorate);
            yield* downloadIssued(world, server, target, relisted, [keyA]);
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'refuses a staged pair after exclusion and cannot republish the original issuance by replay',
      () =>
        Effect.scoped(
          Effect.gen(function* staleSwitch() {
            const world = yield* makeAcceptanceWorld;
            const server = yield* serve(world);
            const { target } = yield* shop(world, yield* uuid);
            const decorate = holdingFor(yield* instantIn(3600));
            const original = yield* issuedPair(world, server, target, decorate);
            const previous = original.published.revisionId;
            const candidate = yield* stageOnly(world, target, changed, decorate);
            expect(candidate.listed).toEqual([keyA, keyB]);
            expect(candidate.id).not.toBe(previous);
            const staged = { ...original.history, revisions: 2 };
            expect(yield* historyOf(world, target)).toEqual(staged);
            yield* expectKept(server, target, original);
            yield* setExclusion(world, target, itemB, true);
            const retry = issue(world, target, candidate.id, previous).pipe(Effect.flip);
            const before = yield* retry;
            expectTagged(before, 'RevisionNotIssuable');
            expect(before).toMatchObject({
              reasons: expect.arrayContaining(['CONFIGURATION_SUPERSEDED', 'INVALIDATED_AFTER_EVIDENCE']),
            });
            expect(yield* historyOf(world, target)).toEqual(staged);
            yield* expectStopped(server, target, original.etag);

            const result = yield* refreshThrough(world, target, withoutProofOfB, decorate);
            const after = yield* downloadIssued(world, server, target, result, [keyA]);
            yield* expectExcluded(world, target, after);
            expect(after.history).toMatchObject({ ended: [keyB], issuances: 2, revisions: 3 });
            const unchanged = Effect.gen(function* unchanged() {
              expect(yield* historyOf(world, target)).toEqual(after.history);
              yield* expectKept(server, target, after);
              const oldTag = yield* server.download(documentPath(target), { 'if-none-match': original.etag });
              expect([oldTag.status, oldTag.headers['etag'], oldTag.bytes]).toEqual([
                200,
                after.etag,
                after.served.bytes,
              ]);
            });
            expect(yield* retry).toMatchObject({ reasons: expect.arrayContaining(['PUBLISHED_REVISION_CHANGED']) });
            yield* unchanged;
            const replay = yield* issue(world, target, previous);
            expectTagged(replay, 'AlreadyIssued', { issuanceId: original.published.issuanceId, stillPublished: false });
            yield* unchanged;
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'a lost, refused, moving or unfinished inventory is never a confirmed zero and ends no item',
      () =>
        Effect.scoped(
          Effect.gen(function* lostInventory() {
            const world = yield* makeAcceptanceWorld;
            const server = yield* serve(world);
            const { target } = yield* shop(world, yield* uuid);
            const decorate = holdingFor(yield* instantIn(3600));
            const issued = yield* issuedPair(world, server, target, decorate);
            const variants = [itemA, itemB].map(({ productId, variantId }) => ({ productId, variantId }));
            const incomplete = 'ELIGIBLE_SET_NOT_ESTABLISHED';
            const down = 'MANDATORY_FACT_UNVERIFIABLE';
            for (const [label, inventory, reason] of [
              ['unavailable', { traversal: 'down' }, down],
              ['coverage gap', { traversal: 'incomplete' }, incomplete],
              ['no completeness', { completeness: 'not-established' }, incomplete],
              ['repeated expiry', { expiries: 9, pageSize: 1 }, incomplete],
            ] as const) {
              const attempt = yield* failedRefresh(world, target, { ...both, inventory }, decorate, reason);
              expect(attempt.listed, label).toEqual([]);
              yield* expectKept(server, target, issued);
            }
            const unknown = yield* failedRefresh(
              world,
              target,
              { inventory: { notEstablished: variants }, offers: [] },
              decorate,
              NOT_VERIFIED,
            );
            expect(unknown.diagnostics.report?.ended).toEqual([]);
            expect(unknown.diagnostics.detail).toContain(keyA);
            expect(unknown.diagnostics.detail).toContain(keyB);
            yield* expectKept(server, target, issued);

            for (const [label, pages, reason] of [
              ['outage on continuation', [more, ownerDown], down],
              [
                'gap on continuation',
                [more, { _tag: 'IncompleteTraversal', evidence, reason: 'COVERAGE_GAP' }],
                incomplete,
              ],
              [
                'empty incomplete end',
                [more, { ...final, completeness: { _tag: 'SetNotEstablished' }, items: [] }],
                incomplete,
              ],
              ['three expired cursors', [more, expired, more, expired, more, expired], incomplete],
              ['doubt before A', [{ ...more, items: [], notEstablished: [itemB] }, final], NOT_VERIFIED],
            ] as const) {
              const { cursors, facts } = scripted(...pages);
              const held = yield* failedRefresh(world, target, facts, decorate, reason);
              expect(cursors, label).toEqual(pages.map((_, index) => (index % 2 === 0 ? undefined : next)));
              if (reason === NOT_VERIFIED) {
                yield* expectDoubt(world, target, held);
              }
              yield* expectKept(server, target, issued);
            }

            yield* failedRefresh(
              world,
              target,
              { ...both, inventory: { traversal: 'refused' } },
              decorate,
              'OWNER_REFUSED_CONTEXT',
              'KNOWN_LOSS_OF_DISCLOSURE',
            );
            yield* expectStopped(server, target, issued.etag);

            const second = yield* shop(world, yield* uuid);
            const live = yield* issuedPair(world, server, second.target, decorate);
            const refused = scripted(more, { _tag: 'OwnerRefused', evidence, reason: 'CONTEXT_NOT_ELIGIBLE' });
            yield* failedRefresh(
              world,
              second.target,
              refused.facts,
              decorate,
              'OWNER_REFUSED_CONTEXT',
              'KNOWN_LOSS_OF_DISCLOSURE',
            );
            expect(refused.cursors).toEqual([undefined, next]);
            yield* expectStopped(server, second.target, live.etag);

            // A restart discards the obsolete page, including its findings. An empty nonfinal page still continues.
            const restart = scripted(
              { ...more, items: [selectionOf({ variantId: selectionId(91) })], notEstablished: [itemB] },
              expired,
              { ...more, items: [] },
              { ...final, items: [itemA, itemB] },
            );
            const result = yield* refreshThrough(world, target, restart.facts, decorate);
            expect(restart.cursors).toEqual([undefined, next, undefined, next]);
            const current = yield* downloadIssued(world, server, target, result, [keyA, keyB]);
            expect(current.etag).not.toBe(issued.etag);
            expect((yield* attemptOf(world, target)).diagnostics.report?.missing).toEqual([]);

            const zero = yield* failedRefresh(world, target, { offers: [] }, decorate, ZERO, 'NO_ELIGIBLE_OFFER');
            expect(zero.diagnostics.report?.ended?.map(({ key }) => key).toSorted()).toEqual([keyA, keyB]);
            yield* expectStopped(server, target, current.etag);
          }),
        ),
      { timeout: 120_000 },
    );

    suite.effect(
      'a missing retention rule keeps the same output from being issued for its seller only, and holds no removal back',
      () =>
        Effect.scoped(
          Effect.gen(function* missingRule() {
            const world = yield* makeAcceptanceWorld;
            const server = yield* serve(world);
            const tenantId = yield* uuid;
            const { spec, target } = yield* shop(world, tenantId);
            const other = yield* shop(world, tenantId);
            const bounded = holdingFor(yield* instantIn(3600));
            const complete = retentionFor(bounded);
            const missing = retentionFor(bounded, spec.sellingLegalEntityId);
            const scopes = RECORD_CATEGORIES.map(contentScopeOfCategory);
            const affectedCall = { controller: spec.sellingLegalEntityId, scopes };

            yield* expectGated(world, target, both, missing.decorate);
            expect(yield* historyOf(world, target)).toMatchObject({ issuances: 0, revisions: 0 });
            expect((yield* server.download(documentPath(target))).status).toBe(503);
            yield* issuedPair(world, server, other.target, missing.decorate);
            expect(missing.calls).toEqual([affectedCall, { controller: other.spec.sellingLegalEntityId, scopes }]);

            const issued = yield* issuedPair(world, server, target, complete.decorate);
            expect(complete.calls).toEqual([affectedCall]);
            const approved = yield* attemptOf(world, target);
            expect(approved.id).toBe(issued.published.attemptId);
            expect(approved.diagnostics.report?.retention?.unresolved).toEqual([]);
            expect(approved.diagnostics.report?.retention?.covered).toContainEqual(
              expect.objectContaining({
                category: 'PUBLICATION_ITEM',
                ruleRef: TEST_ONLY_RULE.ruleRef,
                ruleVersion: TEST_ONLY_RULE.ruleVersion,
              }),
            );

            yield* expectGated(world, target, changed, missing.decorate);
            yield* expectKept(server, target, issued);
            const otherResult = yield* refreshThrough(world, other.target, changed, missing.decorate);
            const otherIssued = yield* downloadIssued(world, server, other.target, otherResult, [keyA, keyB]);
            expect(otherIssued.served.text).toContain('<PRICE_VAT>99.00</PRICE_VAT>');

            const undisclosed = { offers: [named('item-a', itemA), named('item-b', itemB, { disclosed: false })] };
            yield* expectGated(world, target, undisclosed, missing.decorate, 'KNOWN_LOSS_OF_DISCLOSURE');
            yield* expectStopped(server, target, issued.etag);

            const recovered = yield* refreshThrough(world, target, both, complete.decorate);
            const pair = yield* downloadIssued(world, server, target, recovered, [keyA, keyB]);
            // A confirmed removal has no withheld finding. The rule gate must still stop the old file.
            yield* expectGated(
              world,
              target,
              { offers: [named('item-a', itemA)] },
              missing.decorate,
              'KNOWN_LOSS_OF_DISCLOSURE',
            );
            yield* expectStopped(server, target, pair.etag);

            const restored = yield* refreshThrough(world, target, both, complete.decorate);
            const again = yield* downloadIssued(world, server, target, restored, [keyA, keyB]);
            yield* setExclusion(world, target, itemB, true);
            yield* expectStopped(server, target, again.etag);
            yield* expectGated(world, target, both, missing.decorate);
            yield* expectStopped(server, target, again.etag);
            expect((yield* deactivate(world, target)).outcome).toBe('WITHDRAWN');
            yield* expectStopped(server, target, again.etag, 404);
            yield* expectKept(server, other.target, otherIssued);
          }),
        ),
      { timeout: 120_000 },
    );
  },
);
