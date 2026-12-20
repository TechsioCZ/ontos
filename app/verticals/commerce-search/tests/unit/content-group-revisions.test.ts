import {
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { CoreSearchProjectionHit, OperationalScope } from '@app/core-runtime';
import { CORE_SEARCH_TIER_MECHANISMS } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredGroupPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV2 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { SearchOptionsSchema } from '../../src/configuration/policy/schema.ts';
import { buildGroupUnits } from '../../src/projection/groups/build.ts';
import type { GroupBuildPorts } from '../../src/projection/groups/build.ts';
import { catchUpGroupUnits } from '../../src/projection/groups/catch-up.ts';
import { contentDocumentKey } from '../../src/projection/groups/documents.ts';
import type { GroupCatchUpPorts } from '../../src/projection/groups/catch-up.ts';
import { groupRegistration, GroupUnitRowSchema } from '../../src/projection/groups/units.ts';
import type { GroupOwnerReads } from '../../src/projection/groups/units.ts';
import { productLane } from '../support/content-group-unit.ts';
import { TEST_STOREFRONT_REGISTRATION } from '../support/group-page-fakes.ts';
import { sellerOf } from '../support/group-unit-fakes.ts';

/*
 * The Search Content group follows only Content's Current published revision of a page use (#1694, F4): the unit's
 * one document of a use carries the revision Content publishes now, a draft or a change signal is never a revision of
 * its own, a newer publication replaces the older one in place, and a withdrawal removes it. A replayed or late change
 * re-reads what Content publishes now and so never brings a superseded or withdrawn revision back.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const unitId = '40000000-0000-4000-8000-000000000071';
const pageLaneId = '40000000-0000-4000-8000-000000000081';
const storefrontAppId = 'store-one';
const language = 'cs';
const useKey = 'pece-o-stul';
const contentId = '30000000-0000-4000-8000-000000000001';
const variantId = '30000000-0000-4000-8000-000000000002';
const insertedUseKey = 'aaa-pece-o-stul';
const insertedContentId = '30000000-0000-4000-8000-000000000003';
const insertedVariantId = '30000000-0000-4000-8000-000000000004';
const r2 = { revisionId: '30000000-0000-4000-8000-000000000012', title: 'Péče o dubový stůl' };
const r3 = { revisionId: '30000000-0000-4000-8000-000000000013', title: 'Olejování dubového stolu' };
const inserted = { revisionId: '30000000-0000-4000-8000-000000000014', title: 'Vložený článek' };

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

const idsOf = (key: string) =>
  key === useKey ? { contentId, variantId } : { contentId: insertedContentId, variantId: insertedVariantId };

/** The row Content's published-pages read hands over for the use at a revision. */
const rowOf = (key: string, { revisionId, title }: Published) => ({
  ...idsOf(key),
  namedCatalog: { productIds: [], variantIds: [] },
  publicationScope: 'TENANT' as const,
  revisionId,
  texts: revisionId === r3.revisionId ? ['voskovani'] : [],
  title,
  useKey: key,
});

/** What one Search hit serves: the use, its title and the Content, variant and revision ids it carries. */
const servedOf = (document: CoreSearchProjectionHit) => ({
  ids: Object.fromEntries(document.metadata.map(({ key, value }) => [key, value])),
  sourceRevision: document.sourceRevision,
  title: document.title,
  useKey: document.ref.resourceId,
});

/** The hit Search serves while Content publishes the use at that revision. */
const hitOfUse = (key: string, { revisionId, title }: Published) => {
  const ids = idsOf(key);
  return {
    ids: {
      'content-id': ids.contentId,
      'named-products': [],
      'revision-id': revisionId,
      'variant-id': ids.variantId,
    },
    sourceRevision: revisionId,
    title,
    useKey: contentDocumentKey('TENANT', key),
  };
};
const hitOf = (row: Published) => hitOfUse(useKey, row);

/** The unit reads the pages of exactly the page choice it was requested for. */
const readFor = (pageChoice: Parameters<GroupOwnerReads['contentChanges']>[0]) =>
  expect(pageChoice).toEqual({
    channel: 'B2C',
    storefrontAppId,
    storefrontApplicationId: TEST_STOREFRONT_REGISTRATION,
  });

/** Content as the runner reads it: the use's Current published revision (none once withdrawn) and scripted changes. */
const contentOwner = () => {
  const reads: string[] = [];
  const changes: { readonly uses: readonly string[]; readonly watermark: string }[] = [];
  const published = new Map<string, Published>([[useKey, r2]]);
  // What the keyed re-read hands over, when a test makes Content answer with an older row than it publishes now.
  let keyedOverride: Option.Option<Published> = Option.none();
  // Runs once, right after an inventory page is answered: Content acting while the build holds that page.
  let duringPage: (() => void) | null = null;
  const keysOfPage = (ids: Option.Option<readonly string[]>, after: string, limit: number): readonly string[] => {
    if (Option.isSome(ids)) {
      return ids.value.filter((key) => published.has(key) || (key === useKey && Option.isSome(keyedOverride)));
    }
    const keys: string[] = [];
    for (const key of [...published.keys()].toSorted()) {
      if (key > after) {
        keys.push(key);
      }
    }
    return keys.slice(0, limit);
  };
  const owners: GroupOwnerReads = {
    categoryChanges: () => Effect.die('No Catalog read is expected'),
    categoryDocuments: () => Effect.die('No Catalog read is expected'),
    contentChanges: (pageChoice, after, limit) =>
      Effect.sync(() => {
        readFor(pageChoice);
        reads.push(`changes:${after}:${String(limit)}`);
        const next = changes.shift() ?? { uses: [], watermark: after === '0' ? '10' : after };
        return {
          more: false,
          position: next.watermark,
          restart: false,
          uses: next.uses.map((key) => ({ language, publicationScope: 'TENANT' as const, useKey: key })),
          watermark: next.watermark,
        };
      }),
    contentDocuments: (pageChoice, languageTag, page, limit) =>
      Effect.sync(() => {
        readFor(pageChoice);
        expect(languageTag).toBe(language);
        reads.push(Option.isSome(page.ids) ? `keyed:${page.ids.value.join(',')}` : `page:${String(limit)}`);
        const after = Option.getOrElse(page.after, () => '');
        // Answered before the hook runs, so the page carries the older row even though Content moved on.
        const rows = keysOfPage(page.ids, after, limit).flatMap((key) => {
          const override = key === useKey ? keyedOverride : Option.none<Published>();
          const row = Option.isSome(override) ? override.value : published.get(key);
          return row === undefined ? [] : [rowOf(key, row)];
        });
        if (Option.isNone(page.ids) && duringPage !== null) {
          const hook = duringPage;
          duringPage = null;
          hook();
        }
        return rows;
      }),
  };
  return {
    change: (uses: readonly string[], watermark: string) => changes.push({ uses, watermark }),
    duringPage: (hook: () => void) => {
      duringPage = hook;
    },
    insert: (key: string, row: Published) => {
      published.set(key, row);
    },
    keyedOverride: (row: Option.Option<Published>) => {
      keyedOverride = row;
    },
    owners,
    publish: (row: Option.Option<Published>) => {
      if (Option.isSome(row)) {
        published.set(useKey, row.value);
      } else {
        published.delete(useKey);
      }
    },
    reads,
  };
};

const fixtureWith = (prepare: (content: ReturnType<typeof contentOwner>) => void) =>
  Effect.gen(function* contentUnitFixture() {
    const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(discoveryDefaultsV2.options);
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
      channel: 'B2C',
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
      storefrontApplicationId: TEST_STOREFRONT_REGISTRATION,
      unitId,
    });
    const { registration, unit } = yield* groupRegistration(row, tenantId);
    const binding = yield* Effect.fromNullishOr(
      Result.getOrUndefined(resolveCoreSearchStructuredProfile(registration, unit)),
    );
    // The unit is read only as a group beside a Product page: here a lane of the same storefront and language.
    const lane = yield* productLane({ laneId: pageLaneId, languageTag: language, options, storefrontAppId, tenantId });
    const registrations = [registration, lane.registration];
    const core = yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
      Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
    );
    yield* lane.publish(core.projectionStore, [
      { moduleId: 'commerce.catalog', resourceId: pageLaneId, resourceType: 'commerce.catalog.product', tenantId },
    ]);
    const content = contentOwner();
    prepare(content);
    const seller = sellerOf(row);
    let generations = 0;
    const ports: GroupBuildPorts & GroupCatchUpPorts = {
      context: worker,
      leased: (work) => work({ owners: content.owners, state: seller.state }),
      // Every build begins a new generation with its own key.
      newId: Effect.sync(() => {
        generations += 1;
        return `50000000-0000-4000-8000-${String(70 + generations).padStart(12, '0')}`;
      }),
      storeFor: () => Effect.succeed({ binding, catchUp: core.catchUpStore, projection: core.projectionStore, unit }),
    };
    const titleSearch = (
      query: string,
    ): Pick<CoreSearchStructuredGroupPageRequestInput, 'binding' | 'lexical' | 'order'> => ({
      binding: 'configuration-1',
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
    });
    /** What the unit answers for one title word: each hit's use, title and the revision ids it carries. */
    const found = (query: string) =>
      core.structuredStore
        .queryPage(
          {
            ...titleSearch(query),
            counts: [],
            filters: [],
            include: { matchedMembers: 0, total: false },
            pageSize: 1,
            profileFingerprint: lane.profileFingerprint,
            unit: lane.unit,
          },
          scope,
          undefined,
          [{ ...titleSearch(query), pageSize: 5, profileFingerprint: binding.fingerprint, unit }],
        )
        .pipe(Effect.map(({ groups }) => (groups?.[0]?.hits ?? []).map(servedOf)));
    const catchUp = catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
    const runBuild = () => buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 });
    yield* runBuild();
    return { catchUp, content, found, runBuild, seller };
  });

const fixture = fixtureWith(() => {});

describe('Search Content group revisions', () => {
  it.effect('finds an already published page from Content inventory when no change event ever named it', () =>
    Effect.gen(function* inventory() {
      const { content, found, seller } = yield* fixture;
      // The build read the owner position and its inventory only; the change read named no use.
      expect(content.reads).toStrictEqual(['changes:0:0', 'page:100']);
      expect(seller.current()).toMatchObject({ coveredPosition: Option.some('10'), state: 'SERVING' });
      expect(yield* found('dubovy')).toStrictEqual([hitOf(r2)]);
    }),
  );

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

      expect(yield* found('voskovani')).toStrictEqual([]);
      // R3 is published: the use's one document now carries R3, and R2's own words no longer find it.
      content.publish(Option.some(r3));
      content.change([useKey], '12');
      yield* catchUp;
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('12'));
      expect(yield* found('voskovani')).toStrictEqual([hitOf(r3)]);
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

  it.effect('catches a publication inserted behind the read cursor while the inventory page is held', () =>
    Effect.gen(function* insertedBehindCursor() {
      const { catchUp, content, found, seller } = yield* fixtureWith((owner) => {
        owner.duringPage(() => {
          owner.insert(insertedUseKey, inserted);
          owner.change([insertedUseKey], '11');
        });
      });
      expect(content.reads).toStrictEqual(['changes:0:0', 'page:100']);
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('10'));
      expect(yield* found('vlozeny')).toStrictEqual([]);

      // Catch-up from the position read before the traversal names the inserted use and reads its Current row.
      yield* catchUp;
      expect(content.reads.slice(-2)).toStrictEqual(['changes:10:1000', `keyed:${insertedUseKey}`]);
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('11'));
      expect(yield* found('vlozeny')).toStrictEqual([hitOfUse(insertedUseKey, inserted)]);
      expect(yield* found('pece')).toStrictEqual([hitOf(r2)]);
    }),
  );

  it.effect('removes a use withdrawn while the inventory page is held, so the older page is not restored', () =>
    Effect.gen(function* withdrawnDuringInventory() {
      const { catchUp, content, found, seller } = yield* fixtureWith((owner) => {
        owner.duringPage(() => {
          owner.publish(Option.none());
          owner.change([useKey], '13');
        });
      });
      // The build has staged and activated the row answered before the withdrawal; catch-up removes it.
      expect(seller.current()).toMatchObject({ coveredPosition: Option.some('10'), state: 'SERVING' });
      expect(yield* found('dubovy')).toStrictEqual([hitOf(r2)]);

      yield* catchUp;
      expect(content.reads.slice(-2)).toStrictEqual(['changes:10:1000', `keyed:${useKey}`]);
      expect(seller.current().coveredPosition).toStrictEqual(Option.some('13'));
      expect(yield* found('pece')).toStrictEqual([]);
      expect(yield* found('dubovy')).toStrictEqual([]);
    }),
  );

  it.effect(
    'discovers a page use Search never knew on a Content inventory rebuild with no change event naming it',
    () =>
      Effect.gen(function* lostFirstSignal() {
        const { catchUp, content, found, runBuild, seller } = yield* fixtureWith((owner) =>
          owner.publish(Option.none()),
        );
        expect(yield* found('pece')).toStrictEqual([]);

        // Content publishes the use for the first time, but the change feed Search reads never names it: the first
        // publication signal was lost. Catch-up has no key to re-read, so the use stays unknown.
        content.publish(Option.some(r2));
        yield* catchUp;
        expect(content.reads.at(-1)).toBe('changes:10:1000');
        expect(content.reads.filter((read) => read.startsWith('keyed:'))).toStrictEqual([]);
        expect(yield* found('pece')).toStrictEqual([]);

        // A rebuild walks Content's Current published inventory from the start position, without an ID list or a change
        // event, and discovers the use with its Current safe owner data.
        yield* seller.state.rebuildUnits();
        expect(yield* runBuild()).toEqual({ pending: false });
        expect(content.reads.slice(-2)).toStrictEqual(['changes:0:0', 'page:100']);
        expect(yield* found('pece')).toStrictEqual([hitOf(r2)]);
        expect(seller.current()).toMatchObject({ coveredPosition: Option.some('10'), state: 'SERVING' });
      }),
  );
});
