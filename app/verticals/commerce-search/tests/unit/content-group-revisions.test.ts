import {
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { CoreSearchProjectionHit, OperationalScope } from '@app/core-runtime';
import { CORE_SEARCH_TIER_MECHANISMS } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { SearchOptionsSchema } from '../../src/configuration/policy/schema.ts';
import { buildGroupUnits } from '../../src/projection/groups/build.ts';
import type { GroupBuildPorts } from '../../src/projection/groups/build.ts';
import { catchUpGroupUnits } from '../../src/projection/groups/catch-up.ts';
import type { GroupCatchUpPorts } from '../../src/projection/groups/catch-up.ts';
import { groupRegistration, GroupUnitRowSchema } from '../../src/projection/groups/units.ts';
import type { GroupOwnerReads } from '../../src/projection/groups/units.ts';
import { sellerOf } from '../support/group-unit-fakes.ts';

/*
 * The Search Content group follows only Content's Current published revision of a page use (#1694, F4): the unit's
 * one document of a use carries the revision Content publishes now, a draft or a change signal is never a revision of
 * its own, a newer publication replaces the older one in place, and a withdrawal removes it. A replayed or late change
 * re-reads what Content publishes now and so never brings a superseded or withdrawn revision back.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const unitId = '40000000-0000-4000-8000-000000000071';
const storefrontAppId = 'store-one';
const language = 'cs';
const useKey = 'pece-o-stul';
const contentId = '30000000-0000-4000-8000-000000000001';
const variantId = '30000000-0000-4000-8000-000000000002';
const r2 = { revisionId: '30000000-0000-4000-8000-000000000012', title: 'Péče o dubový stůl' };
const r3 = { revisionId: '30000000-0000-4000-8000-000000000013', title: 'Olejování dubového stolu' };

const worker = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  consumerModuleKey: 'commerce.search',
  deliveryId: 'delivery',
  domainEventId: 'event',
  legalEntityScope: 'required',
  messageId: 'message',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
});
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:content-group-revisions-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'content-group-revisions-test',
};

/** A revision of the use as Content publishes it. */
interface Published {
  readonly revisionId: string;
  readonly title: string;
}

/** The row Content's published-pages read hands over for the use at a revision. */
const rowOf = ({ revisionId, title }: Published) => ({ contentId, revisionId, texts: [], title, useKey, variantId });

/** What one Search hit serves: the use, its title and the Content, variant and revision ids it carries. */
const servedOf = (document: CoreSearchProjectionHit) => ({
  ids: Object.fromEntries(document.metadata.map(({ key, value }) => [key, value])),
  sourceRevision: document.sourceRevision,
  title: document.title,
  useKey: document.ref.resourceId,
});

/** The hit Search serves while Content publishes the use at that revision. */
const hitOf = ({ revisionId, title }: Published) => ({
  ids: { 'content-id': contentId, 'revision-id': revisionId, 'variant-id': variantId },
  sourceRevision: revisionId,
  title,
  useKey,
});

/** Content as the runner reads it: the use's Current published revision (none once withdrawn) and scripted changes. */
const contentOwner = () => {
  const reads: string[] = [];
  const changes: { readonly uses: readonly string[]; readonly watermark: string }[] = [];
  let published: Option.Option<Published> = Option.some(r2);
  // What the keyed re-read hands over, when a test makes Content answer with an older row than it publishes now.
  let keyedOverride: Option.Option<Published> = Option.none();
  const owners: GroupOwnerReads = {
    categoryChanges: () => Effect.die('No Catalog read is expected'),
    categoryDocuments: () => Effect.die('No Catalog read is expected'),
    contentChanges: (after, limit) =>
      Effect.sync(() => {
        reads.push(`changes:${after}:${String(limit)}`);
        const next = changes.shift() ?? { uses: [], watermark: after === '0' ? '10' : after };
        return {
          more: false,
          position: next.watermark,
          restart: false,
          uses: next.uses.map((key) => ({ language, useKey: key })),
          watermark: next.watermark,
        };
      }),
    contentDocuments: (languageTag, page, limit) =>
      Effect.sync(() => {
        expect(languageTag).toBe(language);
        reads.push(Option.isSome(page.ids) ? `keyed:${page.ids.value.join(',')}` : `page:${String(limit)}`);
        const answered = Option.isSome(keyedOverride) && Option.isSome(page.ids) ? keyedOverride : published;
        const after = Option.getOrElse(page.after, () => '');
        const named = Option.match(page.ids, { onNone: () => useKey > after, onSome: (ids) => ids.includes(useKey) });
        return named ? Option.toArray(answered).map(rowOf) : [];
      }),
  };
  return {
    change: (uses: readonly string[], watermark: string) => changes.push({ uses, watermark }),
    keyedOverride: (row: Option.Option<Published>) => {
      keyedOverride = row;
    },
    owners,
    publish: (row: Option.Option<Published>) => {
      published = row;
    },
    reads,
  };
};

const fixture = Effect.gen(function* contentUnitFixture() {
  const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(discoveryDefaultsV1.options);
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'CONTENT',
    language,
    metrics: [],
    options,
  });
  const row = yield* Schema.decodeUnknownEffect(GroupUnitRowSchema)({
    analyzerIdentity: 'none',
    build: {},
    coreActiveRevision: null,
    coreInvalidationRevision: null,
    coveredAtMs: null,
    coveredPosition: null,
    groupKind: 'CONTENT',
    incarnation: null,
    languageTag: language,
    nextEdgeMs: null,
    profile,
    profileFingerprint: 'profile',
    skippedCount: 0,
    state: 'REQUESTED',
    storefrontAppId,
    unitId,
  });
  const { registration, unit } = yield* groupRegistration(row, tenantId);
  const binding = yield* Effect.fromNullishOr(
    Result.getOrUndefined(resolveCoreSearchStructuredProfile(registration, unit)),
  );
  const core = yield* makeInMemoryCoreSearchCatchUp([registration]).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
  );
  const content = contentOwner();
  const seller = sellerOf(row);
  const ports: GroupBuildPorts & GroupCatchUpPorts = {
    context: worker,
    leased: (work) => work({ owners: content.owners, state: seller.state }),
    newId: Effect.succeed('50000000-0000-4000-8000-000000000071'),
    storeFor: () => Effect.succeed({ binding, catchUp: core.catchUpStore, projection: core.projectionStore, unit }),
  };
  const titleSearch = (query: string): CoreSearchStructuredPageRequestInput => ({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    lexical: {
      query,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: { actualLanguage: language, consumer: 'commerce-search', storefrontId: storefrontAppId, tenantId },
        slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
      },
    },
    order: {
      adjustments: [],
      classWeights: { A: 1000, B: 300, C: 100, D: 10 },
      kind: 'relevance',
      priorities: CORE_SEARCH_TIER_MECHANISMS,
    },
    pageSize: 5,
    profileFingerprint: binding.fingerprint,
    unit,
  });
  /** What the unit answers for one title word: each hit's use, title and the revision ids it carries. */
  const found = (query: string) =>
    core.structuredStore
      .queryPage(titleSearch(query), scope)
      .pipe(Effect.map(({ hits }) => hits.map(({ document }) => servedOf(document))));
  const catchUp = catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
  yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 });
  return { catchUp, content, found, seller };
});

describe('Search Content group revisions', () => {
  it.effect('serves the Current R2, ignores a draft R3, then replaces R2 by R3 once Content publishes it', () =>
    Effect.gen(function* revisions() {
      const { catchUp, content, found, seller } = yield* fixture;
      expect(seller.current()).toMatchObject({ coveredPosition: Option.some('10'), state: 'SERVING' });
      expect(yield* found('dubovy')).toStrictEqual([hitOf(r2)]);

      // A change names the use while R3 is only a draft: Content still publishes R2, so nothing Search serves changes.
      content.change([useKey], '11');
      yield* catchUp;
      expect(content.reads.slice(-2)).toStrictEqual(['changes:10:1000', `keyed:${useKey}`]);
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('11'));
      expect(yield* found('dubovy')).toStrictEqual([hitOf(r2)]);

      // R3 is published: the use's one document now carries R3, and R2's own words no longer find it.
      content.publish(Option.some(r3));
      content.change([useKey], '12');
      yield* catchUp;
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('12'));
      expect(yield* found('olejovani')).toStrictEqual([hitOf(r3)]);
      expect(yield* found('pece')).toStrictEqual([]);
      expect(yield* found('duboveho')).toStrictEqual([hitOf(r3)]);
      expect(yield* found('dubovy')).toStrictEqual([]);
    }),
  );

  it.effect('never lets a replayed or older change bring back a superseded revision', () =>
    Effect.gen(function* replay() {
      const { catchUp, content, found, seller } = yield* fixture;
      content.publish(Option.some(r3));
      content.change([useKey], '12');
      yield* catchUp;
      expect(yield* found('olejovani')).toStrictEqual([hitOf(r3)]);

      // The same change answered again (a redelivered notice wakes the runner twice): nothing is applied again.
      const writes = seller.writes.length;
      content.change([useKey], '12');
      yield* catchUp;
      expect(seller.writes.slice(writes)).toStrictEqual(['catch-up:12']);
      expect(yield* found('olejovani')).toStrictEqual([hitOf(r3)]);

      // An answer older than what the unit covers, even with R2's row in hand, writes nothing at all.
      content.keyedOverride(Option.some(r2));
      content.change([useKey], '11');
      yield* catchUp;
      expect(seller.writes.slice(writes)).toStrictEqual(['catch-up:12']);
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('12'));
      expect(yield* found('olejovani')).toStrictEqual([hitOf(r3)]);
      expect(yield* found('pece')).toStrictEqual([]);
    }),
  );

  it.effect('removes a withdrawn page use, and a late publish signal for it does not restore R2', () =>
    Effect.gen(function* withdrawal() {
      const { catchUp, content, found, seller } = yield* fixture;
      expect(yield* found('pece')).toStrictEqual([hitOf(r2)]);

      // Content withdraws the publication: the keyed re-read leaves the use out, so its document is deleted.
      content.publish(Option.none());
      content.change([useKey], '13');
      yield* catchUp;
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('13'));
      expect(yield* found('pece')).toStrictEqual([]);
      expect(yield* found('dubovy')).toStrictEqual([]);

      // R2's publish change arrives late and names the use again: Content still publishes nothing for it.
      content.change([useKey], '14');
      yield* catchUp;
      expect(content.reads.slice(-2)).toStrictEqual(['changes:13:1000', `keyed:${useKey}`]);
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('14'));
      expect(yield* found('pece')).toStrictEqual([]);
      expect(yield* found('dubovy')).toStrictEqual([]);
    }),
  );
});
