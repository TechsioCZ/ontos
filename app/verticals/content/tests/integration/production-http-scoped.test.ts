import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { paragraph, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { nativeServices, relayedClient } from '../support/production-http.fixture.ts';
import type { ContentResponse, Principal } from '../support/production-http.fixture.ts';
import { publicMedia } from '../support/public-media.fixture.ts';
import { publishedTenant } from '../support/published.fixture.ts';
import type { Target } from '../support/published.fixture.ts';
import { storefrontOwners } from '../support/storefront-owners.fixture.ts';

/*
 * Machine reads of one Channel's and one Storefront's Content (#2230, D25) over the module's production HTTP assembly
 * with real Core admission, SpiceDB decisions and native PostgreSQL. Shell's delegation and Storefront Registry are
 * STAND-INS (`storefront-owners.fixture.ts`): nothing here is evidence of what either owner decides.
 */

const FIRST = 'storefront-one';
const SECOND = 'storefront-two';
/** The Registry's identities of the two applications, and of one registered later under the first one's id. */
const FIRST_APPLICATION = '11111111-1111-4111-8111-111111111111';
const SECOND_APPLICATION = '22222222-2222-4222-8222-222222222222';
const LATER_APPLICATION = '33333333-3333-4333-8333-333333333333';
const READ_FORBIDDEN = 'https://ontos.dev/problems/read-forbidden';
const UNTIL = '2100-01-01T00:00:00.000Z';

const channel = { channel: 'B2C' } as const;
const inStorefront = (storefrontAppId: string) => ({ channel: 'B2C', storefrontAppId }) as const;
const channelScope = { channel: 'B2C', kind: 'CHANNEL' } as const;
const storefrontScope = (storefrontAppId: string) => ({ channel: 'B2C', kind: 'STOREFRONT', storefrontAppId }) as const;

const text = (title: string) => ({ blocks: [paragraph('p', words(title))], title });
const asked = <Context extends object>(context: Context, useKey = 'about-us') => ({
  context,
  language: 'cs',
  use: { useKey },
});
const statusOf = ({ status }: ContentResponse) => status;
const answers = <Failure, Requirements>(responses: readonly Effect.Effect<ContentResponse, Failure, Requirements>[]) =>
  Effect.all(responses, { concurrency: 1 });

/**
 * A Tenant whose storefront client serves two Storefronts of one channel. Both are the same bound workload, as the
 * Tenant-wide binding makes them: only the Storefront each assertion is verified for tells them apart.
 */
const scopedTenant = Effect.fnUntraced(function* scopedTenant() {
  const owners = yield* storefrontOwners();
  const content = yield* publishedTenant(makeContentApiRuntime, owners.settings);
  const { fixture, storefront, tenantId } = content;
  // On this line a workload acts in a company only through its company registration (D6): the client serves this
  // Tenant's company, as the operator's install registers it.
  yield* content.registerWorkloadCompany(storefront, fixture.legalEntityId);
  const registerStorefront = (
    storefrontAppId: string,
    lifecycle: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE',
    until?: string,
    applicationId = storefrontAppId === SECOND ? SECOND_APPLICATION : FIRST_APPLICATION,
  ) => {
    const registration = { applicationId, channels: ['B2C'], lifecycle } as const;
    return owners.register(tenantId, storefrontAppId, until === undefined ? registration : { ...registration, until });
  };
  yield* registerStorefront(FIRST);
  yield* registerStorefront(SECOND);
  const clientOf = (trustedStorefrontId: string, trustedStorefrontResourceId: string): Principal => ({
    ...storefront,
    legalEntityId: fixture.legalEntityId,
    trustedStorefrontId,
    trustedStorefrontResourceId,
  });
  /** One page published for one exact scope and chosen for that target. */
  const chosen = Effect.fnUntraced(function* chosen(title: string, target: Target, useKey = 'about-us') {
    const page = yield* content.publishedVariant('PAGE', text(title), { scope: target });
    yield* content.select(page, { target, useKey });
    return page;
  });
  return {
    ...content,
    chosen,
    clientOf,
    first: clientOf(FIRST, FIRST_APPLICATION),
    owners,
    registerStorefront,
    second: clientOf(SECOND, SECOND_APPLICATION),
  };
});

it.layer(nativeServices, { excludeTestServices: true })(
  'machine reads of one Channel and one Storefront over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '2230-a shows each Storefront its own revision, the channel the channel one and the Tenant the Tenant one',
      () =>
        Effect.gen(function* distinct() {
          const content = yield* scopedTenant();
          const { changes, chosen, first, owners, published, second, set, tenantId } = content;
          const tenantPage = yield* chosen('Tenant', { kind: 'TENANT' });
          const channelPage = yield* chosen('Channel', channelScope);
          // Taken before the first Storefront's selection, so a replay from it covers that change.
          const early = yield* set({ context: inStorefront(FIRST) }, first);
          const firstPage = yield* chosen('First', storefrontScope(FIRST));
          const secondPage = yield* chosen('Second', storefrontScope(SECOND));
          const askedBefore = owners.asked.length;
          const delegatedBefore = owners.delegations.length;

          const own = [
            yield* published(asked(inStorefront(FIRST)), first),
            yield* published(asked(inStorefront(SECOND)), second),
            yield* published(asked(channel), first),
            yield* published(asked({})),
          ];

          expect(own).toMatchObject(
            [firstPage, secondPage, channelPage, tenantPage].map(({ revisionId }) => ({
              outcome: 'PUBLISHED',
              revisionRef: { resourceId: revisionId },
            })),
          );
          expect(own.map((answer) => ('matchedTarget' in answer ? answer.matchedTarget : undefined))).toEqual([
            storefrontScope(FIRST),
            storefrontScope(SECOND),
            channelScope,
            { kind: 'TENANT' },
          ]);
          // The owner is asked for the verified Storefront, relayed for the Tenant alone; the Tenant context asks nobody.
          expect(owners.asked.slice(askedBefore)).toMatchObject(
            [FIRST, SECOND, FIRST].map((storefrontAppId) => ({
              requestedChannel: 'B2C',
              storefrontAppId,
              tenantId,
            })),
          );
          expect(owners.delegations.slice(delegatedBefore)).toMatchObject(
            Array.from({ length: 3 }, () => ({ audience: 'storefront-registry', legalEntityScope: 'tenant' })),
          );

          const whole = yield* set({ context: inStorefront(FIRST) }, first);
          expect(whole.entries).toMatchObject([{ revisionId: firstPage.revisionId }]);
          expect(whole.completeness?.scope.predicateRef).toBe(
            `commerce.content.published:v1|STOREFRONT|B2C|${FIRST}@${FIRST_APPLICATION}|*|*`,
          );

          // A position is the Tenant's: one kept from a Storefront is accepted for another and tells of that one alone.
          const kept = yield* changes({ after: 0, context: inStorefront(FIRST) }, first);
          const replayed = yield* changes({ after: early.changePosition, context: inStorefront(SECOND) }, second);
          const selected = (feed: typeof kept) =>
            feed.changes.flatMap((change) => (change.kind === 'SELECTION_CHANGED' ? [change.target] : []));
          expect(selected(kept)).toEqual([storefrontScope(FIRST)]);
          expect(selected(replayed)).toEqual([storefrontScope(SECOND)]);
          expect(JSON.stringify(replayed)).not.toContain(firstPage.variantId);
          expect(JSON.stringify(kept)).not.toContain(secondPage.variantId);
        }),
      120_000,
    );

    suite.effect(
      '2293 answers a storefront client in its company the public ids of its confirmed application alone',
      () =>
        Effect.gen(function* publicUse() {
          const content = yield* scopedTenant();
          const { askPublished, first, publishedVariant, select, tenantId } = content;
          const media = yield* publicMedia(content.administrator, tenantId);
          const image = yield* media.readyImage();
          const own = yield* media.grant(image, FIRST_APPLICATION);
          const target = storefrontScope(FIRST);
          const page = yield* publishedVariant(
            'PAGE',
            { blocks: [{ assetRef: image, blockId: 'photo', type: 'mediaPlacement' }], title: 'Photo' },
            { scope: target },
          );
          yield* select(page, { target });
          const context = inStorefront(FIRST);
          const asking = (storefrontApplicationId: string) =>
            askPublished({ ...asked(context), mediaPublicUse: { storefrontApplicationId } }, first);

          const answer = yield* asking(FIRST_APPLICATION);
          expect(answer.status, answer.text).toBe(200);
          expect(answer.body).toMatchObject({
            blocks: [{ publicId: own }],
            mediaPublicUse: 'ANSWERED',
            outcome: 'PUBLISHED',
          });
          // Content holds the confirmed registration, so no other application's ids are asked for in its context.
          const foreign = yield* asking(SECOND_APPLICATION);
          expect(foreign.status, foreign.text).toBe(403);
          expect(foreign.body).toMatchObject({ type: READ_FORBIDDEN });
        }),
      120_000,
    );

    suite.effect(
      '2230-b answers a missing, unpublished, withdrawn or untranslated Storefront selection with its reason alone',
      () =>
        Effect.gen(function* noFallback() {
          const content = yield* scopedTenant();
          const { chosen, contentRef, first, newVariant, published, publishedVariant, select, withdraw } = content;
          const target = storefrontScope(FIRST);
          // The Tenant and the channel determine all of these; none of that may answer the Storefront.
          for (const useKey of ['missing', 'unpublished', 'withdrawn']) {
            yield* chosen('Tenant', { kind: 'TENANT' }, useKey);
            yield* chosen('Channel', channelScope, useKey);
          }
          const draft = yield* newVariant('PAGE', { scope: target });
          yield* select(draft, { target, useKey: 'unpublished' });
          yield* withdraw(yield* chosen('Withdrawn', target, 'withdrawn'));
          const german = yield* publishedVariant('PAGE', text('Seite'), { language: 'de' });
          const foreign = yield* chosen('Second', storefrontScope(SECOND), 'foreign');
          yield* chosen('First', target, 'foreign');

          const context = inStorefront(FIRST);
          const expecting = (useKey: string, contentId: string) => ({
            ...asked(context, useKey),
            expectedContentRef: contentRef(contentId),
          });
          const missing = yield* published(asked(context, 'missing'), first);
          expect(Object.keys(missing).toSorted()).toEqual(['changePosition', 'outcome']);
          expect(missing.outcome).toBe('NO_SELECTION');
          expect(yield* published(asked(context, 'unpublished'), first)).toMatchObject({
            outcome: 'SELECTED_NOT_PUBLISHED',
          });
          expect(yield* published(asked(context, 'withdrawn'), first)).toMatchObject({ outcome: 'SELECTED_WITHDRAWN' });
          expect(yield* published(expecting('untranslated', german.contentId), first)).toMatchObject({
            outcome: 'LANGUAGE_MISSING',
          });
          // Expecting another Storefront's Content shows nothing of it.
          const unexpected = yield* published(expecting('foreign', foreign.contentId), first);
          expect(unexpected.outcome).toBe('NO_SELECTION');
          expect(JSON.stringify(unexpected)).not.toContain(foreign.revisionId);
        }),
      120_000,
    );

    suite.effect(
      '2230-c refuses a foreign Storefront, a client without a verified one and staff in a company, asking no owner',
      () =>
        Effect.gen(function* refused() {
          const content = yield* scopedTenant();
          const { askChanges, askPublished, askSet, chosen, editor, first, fixture, owners, storefront } = content;
          yield* chosen('Second', storefrontScope(SECOND));
          const askedBefore = owners.asked.length;
          const delegatedBefore = owners.delegations.length;
          const everyRead = <Context extends Readonly<Record<string, string>>>(
            context: Context,
            principal: Principal,
          ) =>
            answers([
              askPublished(asked(context), principal),
              askSet({ context }, principal),
              askChanges({ after: 0, context }, principal),
            ]);

          const inCompany = { ...storefront, legalEntityId: fixture.legalEntityId };
          const staffInCompany = { ...editor, legalEntityId: fixture.legalEntityId };
          const responses = [
            ...(yield* everyRead(inStorefront(SECOND), first)),
            ...(yield* everyRead(inStorefront(FIRST), storefront)),
            ...(yield* everyRead(channel, storefront)),
            ...(yield* everyRead(channel, inCompany)),
            // A request that states a company asks for no Tenant context, whoever sends it.
            ...(yield* everyRead({}, first)),
            ...(yield* everyRead({}, staffInCompany)),
            ...(yield* everyRead(channel, staffInCompany)),
          ];

          for (const response of responses) {
            expect(response.status, response.text).toBe(403);
            expect(response.body).toMatchObject({ type: READ_FORBIDDEN });
          }
          expect(owners.asked).toHaveLength(askedBefore);
          expect(owners.delegations).toHaveLength(delegatedBefore);
          // Staff of the Tenant read any context with no company, as before.
          expect((yield* askPublished(asked(inStorefront(SECOND)), editor)).status).toBe(200);
        }),
      120_000,
    );

    suite.effect(
      '2230-c confirms nothing for a foreign channel, application or Tenant, and never guesses while Registry cannot say',
      () =>
        Effect.gen(function* unconfirmed() {
          const content = yield* scopedTenant();
          const { anotherTenant, askChanges, askPublished, askSet, chosen, first, makeWorkload } = content;
          const { fixture, owners, published } = content;
          yield* chosen('First', storefrontScope(FIRST));
          const other = yield* anotherTenant;
          yield* makeWorkload(other.reader, 'commerce.storefront-client');
          yield* content.registerWorkloadCompany(other.reader, other.legalEntityId);
          const otherClient: Principal = {
            ...relayedClient(other.reader),
            legalEntityId: other.legalEntityId,
            trustedStorefrontId: FIRST,
            trustedStorefrontResourceId: FIRST_APPLICATION,
          };
          const contexts = [
            [{ channel: 'B2B', storefrontAppId: FIRST }, first],
            [{ channel: 'B2B' }, first],
            [inStorefront('storefront-three'), { ...first, trustedStorefrontId: 'storefront-three' }],
            [inStorefront(FIRST), otherClient],
          ] as const;

          for (const [context, principal] of contexts) {
            expect(yield* published(asked(context), principal)).toMatchObject({ outcome: 'NOT_FOUND' });
            expect((yield* askSet({ context }, principal)).status).toBe(404);
            expect((yield* askChanges({ after: 0, context }, principal)).status).toBe(404);
          }
          expect(owners.asked.at(-1)?.tenantId).toBe(other.tenantId);
          // The first Tenant's company and client are nothing in the other Tenant.
          const crossed = { ...otherClient, legalEntityId: fixture.legalEntityId };
          expect((yield* askPublished(asked(inStorefront(FIRST)), crossed)).status).toBe(403);

          for (const [kind, status] of [
            ['REFUSED', 403],
            ['DOWN', 503],
          ] as const) {
            yield* owners.registryOutage(kind);
            const responses = yield* answers([
              askPublished(asked(inStorefront(FIRST)), first),
              askSet({ context: inStorefront(FIRST) }, first),
              askChanges({ after: 0, context: channel }, first),
            ]);
            expect(responses.map(statusOf)).toEqual([status, status, status]);
          }
        }),
      120_000,
    );

    suite.effect(
      '2230-c stops a traversal on its next request once the Storefront is suspended or the client revoked',
      () =>
        Effect.gen(function* revoked() {
          const content = yield* scopedTenant();
          const { askChanges, askPublished, askSet, chosen, endStorefrontClient, first, registerStorefront, set } =
            content;
          yield* chosen('One', storefrontScope(FIRST), 'alpha');
          yield* chosen('Two', storefrontScope(FIRST), 'beta');
          const context = inStorefront(FIRST);
          const started = yield* set({ context, limit: 1 }, first);
          expect(started.traversalFinished).toBe(false);
          const continued = () =>
            answers([
              askSet({ context, cursor: started.nextCursor }, first),
              askChanges({ after: started.changePosition, context }, first),
            ]);

          yield* registerStorefront(FIRST, 'SUSPENDED');
          expect((yield* continued()).map(statusOf)).toEqual([404, 404]);
          expect((yield* askPublished(asked(context, 'alpha'), first)).body).toMatchObject({ outcome: 'NOT_FOUND' });

          yield* registerStorefront(FIRST);
          yield* endStorefrontClient;
          expect((yield* continued()).map(statusOf)).toEqual([403, 403]);
          expect((yield* askPublished(asked(context, 'alpha'), first)).status).toBe(403);
        }),
      120_000,
    );

    suite.effect(
      '2230-c continues a cursor in its own context only and proves a set complete no longer than it is',
      () =>
        Effect.gen(function* continuation() {
          const content = yield* scopedTenant();
          const { askSet, changes, chosen, editor, first, registerStorefront, second, select, set } = content;
          yield* chosen('One', storefrontScope(FIRST), 'alpha');
          yield* chosen('Two', storefrontScope(FIRST), 'beta');
          const context = inStorefront(FIRST);
          yield* registerStorefront(FIRST, 'ACTIVE', UNTIL);

          const started = yield* set({ context, limit: 1 }, first);
          const { nextCursor: cursor } = started;
          const finished = yield* set({ context, cursor }, first);
          const boundary = finished.completeness?.nextApplicabilityBoundary;
          expect(boundary === undefined ? undefined : DateTime.formatIso(boundary)).toBe(UNTIL);

          const replayed = yield* answers([
            askSet({ context: inStorefront(SECOND), cursor }, second),
            askSet({ context: channel, cursor }, first),
            askSet({ context, cursor }, editor),
          ]);
          // The cursor is a place in one context's set, not a credential: staff may continue the same set.
          expect(replayed.map(statusOf)).toEqual([422, 422, 200]);

          // A change committed between two pages leaves the traversal without a proof.
          const again = yield* set({ context, limit: 1 }, first);
          yield* select('NONE', { target: storefrontScope(FIRST), useKey: 'later' });
          const rest = yield* set({ context, cursor: again.nextCursor }, first);
          expect(rest.traversalFinished).toBe(true);
          expect(rest).not.toHaveProperty('completeness');
          // No signal is needed: the feed after the kept position names what this Storefront missed.
          const missed = yield* changes({ after: again.changePosition, context }, first);
          expect(missed.changes).toMatchObject([
            { kind: 'SELECTION_CHANGED', target: storefrontScope(FIRST), use: { useKey: 'later' } },
          ]);
          expect(missed.complete).toBe(true);
        }),
      120_000,
    );

    suite.effect(
      '2230-d gives an application registered again under an id nothing that was chosen for the earlier one',
      () =>
        Effect.gen(function* registeredAgain() {
          const content = yield* scopedTenant();
          const { askChanges, askPublished, askSet, changes, chosen, clientOf, first, published } = content;
          const { registerStorefront, select, set } = content;
          const target = storefrontScope(FIRST);
          const context = inStorefront(FIRST);
          const page = yield* chosen('Earlier', target);
          yield* select(page, { target, useKey: 'second-use' });
          const started = yield* set({ context, limit: 1 }, first);
          expect(started.nextCursor).toBeDefined();

          yield* registerStorefront(FIRST, 'ACTIVE', undefined, LATER_APPLICATION);
          // The client of the earlier registration, and one that names none, reads neither context any more.
          const { trustedStorefrontResourceId: _resourceId, ...unnamed } = first;
          for (const principal of [first, unnamed]) {
            const refused = yield* answers([
              askPublished(asked(context), principal),
              askSet({ context }, principal),
              askChanges({ after: 0, context }, principal),
              askPublished(asked(channel), principal),
              askSet({ context: channel }, principal),
              askChanges({ after: 0, context: channel }, principal),
            ]);
            expect(refused.map(statusOf)).toEqual([403, 403, 403, 403, 403, 403]);
          }

          const later = clientOf(FIRST, LATER_APPLICATION);
          expect((yield* askSet({ context, cursor: started.nextCursor }, later)).status).toBe(422);
          expect(yield* published(asked(context), later)).toMatchObject({ outcome: 'NO_SELECTION' });
          expect((yield* set({ context }, later)).entries).toEqual([]);
          // R13: the registration hides both earlier selections, but the variant's publication still names its IDs.
          const publication = { ...page, changePosition: 1, kind: 'PUBLICATION_CHANGED' };
          expect(yield* changes({ after: 0, context }, later)).toStrictEqual({
            changes: [publication],
            complete: true,
            nextPosition: 3,
          });

          // Choosing the same variant again determines it for the registration that is Current now.
          expect(yield* select(page, { expectedVersion: 1, target })).toBe(2);
          expect(yield* published(asked(context), later)).toMatchObject({
            outcome: 'PUBLISHED',
            revisionRef: { resourceId: page.revisionId },
          });
          const told = yield* changes({ after: 0, context }, later);
          expect(told.changes).toMatchObject([
            publication,
            { changePosition: 4, kind: 'SELECTION_CHANGED', target, variantId: page.variantId },
          ]);
          expect(told.changes[1]).not.toHaveProperty('previousVariantId');
          expect((yield* askPublished(asked(context), first)).status).toBe(403);
        }),
      120_000,
    );
  },
);
