import { ContentPublicationSchema, RequestContextSchema } from '@app/content-contracts/scope';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallForbiddenSchema, CallUnavailableSchema, callOkSchema } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type {
  CurrentStorefrontApplicationRequest,
  CurrentStorefrontApplicationResponse,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { DateTime, Effect, Layer, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { admittedCollectionContext, admittedContext } from '../../src/api/public-read.ts';
import { publishedContentCalls } from '../../src/api/published-content.read.ts';
import { StorefrontContextVerifierLive } from '../../src/integrations/storefront-context-verifier.ts';

/*
 * Who is asked, and when, before a published read looks anything up. Core's stand-ins die on a call while a
 * transaction is open. The owner's answers are stated here; what Storefront Registry answers is proven composed, for the
 * build of Channel Publication (#2230) by that module's owner admission acceptance.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const at = '2026-12-01T10:00:00.000Z';
const earlier = '2026-11-01T00:00:00.000Z';
const later = '2027-01-01T00:00:00.000Z';
/** The Registry's own identity of the application registered now, and of one that held the same id before it. */
const registered = '55555555-5555-4555-8555-555555555555';
const former = '66666666-6666-4666-8666-666666666666';

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '99999999-9999-4999-8999-999999999999',
  authContextRef: 'session:content-admission',
  authMethod: 'session',
  principalId: '88888888-8888-4888-8888-888888888888',
  tenantId,
});
const scope: OperationalScope = { ...principal, correlationId: 'content-admission' };

type Answer = (asked: CurrentStorefrontApplicationRequest) => CallOutcome<CurrentStorefrontApplicationResponse>;

const answering =
  (stated: Record<string, Schema.Json>): Answer =>
  (asked) =>
    callOkSchema(CurrentStorefrontApplicationResponseSchema).make({
      value: Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)({ ...asked, ...stated }),
    });

const current = answering({
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: earlier, effectiveTo: later },
  lifecycle: 'ACTIVE',
  nextApplicabilityBoundary: later,
  observedAt: earlier,
  outcome: 'CURRENT',
  ownerRevision: 'r1',
  storefrontApplicationId: registered,
});
const unidentified = answering({
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: earlier, effectiveTo: later },
  lifecycle: 'ACTIVE',
  observedAt: earlier,
  outcome: 'CURRENT',
  ownerRevision: 'r1',
});
const channelNotAllowed = answering({
  allowedChannels: ['B2C'],
  outcome: 'CHANNEL_NOT_ALLOWED',
  ownerRevision: 'r1',
  reason: 'not registered for the channel',
});

/** What a verified assertion may carry besides the Tenant: a company, and inside it a trusted Storefront. */
const company = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  ...principal,
  legalEntityId: '77777777-7777-4777-8777-777777777777',
});
const storefrontOf = (appId: string, resourceId?: string) => {
  const named = { ...company, trustedStorefrontId: appId };
  return Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(
    resourceId === undefined ? named : { ...named, trustedStorefrontResourceId: resourceId },
  );
};
const withCompany: OperationalScope = { ...company, correlationId: 'content-admission' };
const inStorefront = (appId: string, resourceId: string | undefined = registered): OperationalScope => ({
  ...storefrontOf(appId, resourceId),
  correlationId: 'content-admission',
});

interface Asking {
  readonly answer?: Answer;
  readonly asking?: OperationalScope;
  readonly collection?: boolean;
  readonly machine?: boolean;
  /** The publication the request names; a request names none unless the test states one. */
  readonly named?: Readonly<Record<string, string>> | undefined;
  readonly personOnly?: true;
  /** Core admitted the read on a binding of Channel Publication's workload. */
  readonly publicationWorkload?: boolean;
}

/** One admission. Without an `answer`, asking the owner at all dies. */
const admission = (
  context: Record<string, string>,
  {
    answer,
    asking = scope,
    collection = false,
    machine = false,
    named,
    personOnly,
    publicationWorkload = false,
  }: Asking = {},
) => {
  const standIn = makeExecutionStandIn(publishedContentCalls, {
    answers: answer === undefined ? {} : { storefrontCurrent: (asked) => Effect.sync(() => answer(asked)) },
    operationAt: DateTime.makeUnsafe(at),
    services: () => ({
      admittedMachines: Effect.succeed({ publicationWorkload, storefrontClient: machine }),
    }),
  });
  const run = Effect.gen(function* admitContext() {
    const services = yield* Layer.build(StorefrontContextVerifierLive.pipe(Layer.provide(nodeCryptoLayer)));
    yield* TestClock.setTime(Date.parse(at));
    const asked = yield* Schema.decodeUnknownEffect(RequestContextSchema)(context).pipe(Effect.orDie);
    const stated =
      named === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(ContentPublicationSchema)(named).pipe(Effect.orDie);
    // Only a read declared for Channel Publication's workload passes the publication its request names.
    let rules;
    if (personOnly !== undefined) {
      rules = { personOnly };
    } else if (publicationWorkload || named !== undefined) {
      rules = { publication: stated };
    }
    const admit = collection ? admittedCollectionContext : admittedContext;
    return yield* admit(
      asked,
      { scope: asking, transaction: standIn.transaction },
      (request) => standIn.call('storefrontCurrent', request),
      rules,
    ).pipe(Effect.provideContext(services));
  });
  return { run, steps: () => standIn.steps.map((step) => (step.kind === 'call' ? { input: step.input } : step.kind)) };
};

const shop = { channel: 'B2C', storefrontAppId: 'shop-cz' };

const refusedAs = <Success, Failure, Services>(read: Effect.Effect<Success, Failure, Services>, tag: string) =>
  Effect.map(Effect.flip(read), (failure) => expect(Predicate.isTagged(failure, tag)).toBe(true));

const forbidden: Answer = () => CallForbiddenSchema.make({ reason: 'denied' });
const down: Answer = () => CallUnavailableSchema.make({ reason: 'down', retryable: true });

describe('Content published read admission', () => {
  it.effect('asks no owner for the Tenant or a channel context', () =>
    Effect.gen(function* broader() {
      const tenant = admission({}, { machine: true });
      expect(yield* tenant.run).toEqual({ target: { kind: 'TENANT' } });
      expect(tenant.steps()).toEqual([]);
      const channel = admission({ channel: 'B2B' });
      expect(yield* channel.run).toEqual({ target: { channel: 'B2B', kind: 'CHANNEL' } });
      expect(channel.steps()).toEqual(['begin', 'end']);
    }),
  );

  it.effect('refuses a tenant-scoped storefront client a channel or Storefront context before anyone is asked', () =>
    Effect.gen(function* machine() {
      for (const context of [{ channel: 'B2C' }, shop]) {
        const asked = admission(context, { machine: true });
        yield* refusedAs(asked.run, 'ReadPermissionDenied');
        expect(asked.steps()).toEqual(['begin', 'end']);
      }
    }),
  );

  it.effect('asks the owner about the trusted Tenant with no transaction open and keeps its boundary', () =>
    Effect.gen(function* eligible() {
      const asked = admission(shop, { answer: current });
      expect(yield* asked.run).toEqual({
        nextApplicabilityBoundary: later,
        storefront: 'ELIGIBLE',
        storefrontApplicationId: registered,
        target: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
      });
      expect(asked.steps()).toEqual([
        'begin',
        'end',
        { input: { effectiveAt: at, requestedChannel: 'B2C', storefrontAppId: 'shop-cz', tenantId } },
      ]);
    }),
  );

  it.effect('holds a channel the Storefront does not allow as not eligible, never as the channel context', () =>
    Effect.gen(function* wrongChannel() {
      const asked = { ...shop, channel: 'B2B' };
      expect(yield* admission(asked, { answer: channelNotAllowed }).run).toEqual({
        storefront: 'NOT_ELIGIBLE',
        target: { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
      });
      yield* refusedAs(admission(asked, { answer: channelNotAllowed, collection: true }).run, 'ReadHandlerNotFound');
    }),
  );

  it.effect('tells a refusal of the requester apart from an owner that cannot answer', () =>
    Effect.gen(function* failures() {
      for (const collection of [false, true]) {
        yield* refusedAs(admission(shop, { answer: forbidden, collection }).run, 'ReadPermissionDenied');
        yield* refusedAs(admission(shop, { answer: down, collection }).run, 'ReadHandlerUnavailable');
      }
    }),
  );

  it.effect(
    'admits the storefront client to its own channel and Storefront context only while its owner confirms it',
    () =>
      Effect.gen(function* scoped() {
        for (const [context, target] of [
          [{ channel: 'B2C' }, { channel: 'B2C', kind: 'CHANNEL' }],
          [shop, { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' }],
        ] as const) {
          for (const collection of [false, true]) {
            const asked = admission(context, {
              answer: current,
              asking: inStorefront('shop-cz'),
              collection,
              machine: true,
            });
            expect(yield* asked.run).toEqual({
              nextApplicabilityBoundary: later,
              storefront: 'ELIGIBLE',
              storefrontApplicationId: registered,
              target,
            });
            // The owner is asked about the application the verified assertion names, with no transaction open.
            expect(asked.steps()).toEqual([
              'begin',
              'end',
              { input: { effectiveAt: at, requestedChannel: 'B2C', storefrontAppId: 'shop-cz', tenantId } },
            ]);
          }
        }
      }),
  );

  it.effect('refuses a client verified for an earlier registration of its application id, or for none', () =>
    Effect.gen(function* reRegistered() {
      // Spread directly: passing `undefined` to the helper would take its default registration.
      for (const asking of [inStorefront('shop-cz', former), { ...withCompany, trustedStorefrontId: 'shop-cz' }]) {
        for (const context of [{ channel: 'B2C' }, shop]) {
          for (const collection of [false, true]) {
            const asked = admission(context, { answer: current, asking, collection, machine: true });
            yield* refusedAs(asked.run, 'ReadPermissionDenied');
          }
        }
      }
    }),
  );

  it.effect('answers nothing from an owner that confirms an application without naming its registration', () =>
    Effect.gen(function* withoutIdentity() {
      for (const asking of [inStorefront('shop-cz'), scope]) {
        const machine = asking !== scope;
        for (const collection of [false, true]) {
          const asked = admission(shop, { answer: unidentified, asking, collection, machine });
          yield* refusedAs(asked.run, 'ReadHandlerUnavailable');
        }
      }
    }),
  );

  it.effect('refuses another application, whatever it names, before any lookup or owner call', () =>
    Effect.gen(function* foreignApplication() {
      for (const collection of [false, true]) {
        // The same refusal for an application that exists and for one that does not.
        for (const storefrontAppId of ['shop-sk', 'no-such-shop']) {
          const asked = admission(
            { channel: 'B2C', storefrontAppId },
            { asking: inStorefront('shop-cz'), collection, machine: true },
          );
          yield* refusedAs(asked.run, 'ReadPermissionDenied');
          expect(asked.steps()).toEqual(['begin', 'end']);
        }
      }
    }),
  );

  it.effect('refuses a storefront client that carries a company but no trusted Storefront', () =>
    Effect.gen(function* noStorefront() {
      for (const context of [{ channel: 'B2C' }, shop]) {
        const asked = admission(context, { asking: withCompany, machine: true });
        yield* refusedAs(asked.run, 'ReadPermissionDenied');
        expect(asked.steps()).toEqual(['begin', 'end']);
      }
    }),
  );

  it.effect('holds a channel its owner does not confirm for the client as no context at all', () =>
    Effect.gen(function* channelRefused() {
      const asking = inStorefront('shop-cz');
      const context = { channel: 'B2B' };
      expect(yield* admission(context, { answer: channelNotAllowed, asking, machine: true }).run).toEqual({
        storefront: 'NOT_ELIGIBLE',
        target: { channel: 'B2B', kind: 'CHANNEL' },
      });
      yield* refusedAs(
        admission(context, { answer: channelNotAllowed, asking, collection: true, machine: true }).run,
        'ReadHandlerNotFound',
      );
      for (const collection of [false, true]) {
        const asked = { answer: forbidden, asking, collection, machine: true };
        yield* refusedAs(admission(context, asked).run, 'ReadPermissionDenied');
        yield* refusedAs(admission(context, { ...asked, answer: down }).run, 'ReadHandlerUnavailable');
      }
    }),
  );

  it.effect('refuses a person with a selected company or trusted Storefront every published context', () =>
    Effect.gen(function* personWithCompany() {
      // Staff in a Shell browser session, and a customer session the edge could relay.
      for (const asking of [withCompany, inStorefront('shop-cz')]) {
        for (const context of [{}, { channel: 'B2C' }, shop]) {
          for (const collection of [false, true]) {
            const asked = admission(context, { asking, collection });
            yield* refusedAs(asked.run, 'ReadPermissionDenied');
            expect(asked.steps().every(Predicate.isString)).toBe(true);
          }
        }
      }
    }),
  );

  it.effect('keeps a person-only read open to a selected company and closed to the storefront client', () =>
    Effect.gen(function* personOnlyRead() {
      const staff = { asking: withCompany, collection: true, personOnly: true } as const;
      expect(yield* admission({}, staff).run).toEqual({ target: { kind: 'TENANT' } });
      expect(yield* admission({ channel: 'B2C' }, staff).run).toEqual({
        target: { channel: 'B2C', kind: 'CHANNEL' },
      });
      expect(yield* admission(shop, { ...staff, answer: current }).run).toMatchObject({ storefront: 'ELIGIBLE' });
      for (const context of [{ channel: 'B2C' }, shop]) {
        const asked = admission(context, { asking: inStorefront('shop-cz'), machine: true, personOnly: true });
        yield* refusedAs(asked.run, 'ReadPermissionDenied');
        expect(asked.steps()).toEqual(['begin', 'end']);
      }
    }),
  );
});

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const principalId = uuid('c2000000');
const applicationId = uuid('c3000000');
const ownerReads = 'commerce.channel-publication.owner-reads';
const jobKey = 'commerce.channel-publication.revision-builder';

const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('c4000000')}`,
  authMethod: 'system',
  correlationId: 'publication-admission',
  principalId,
  tenantId,
};

const buildScope = (claim: Readonly<Record<string, string>> = {}): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    systemScope,
    'a'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('c5000000'),
      bindingIncarnation: uuid('c6000000'),
      declarationKey: 'commerce.content.published.read',
      entrypointKey: 'commerce.content.api.published-content',
      jobKey,
      legalEntityScope: 'optional',
      originalOwnerBindingIncarnation: uuid('c7000000'),
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: uuid('c8000000'),
      originalWorkloadKey: ownerReads,
      runReference: uuid('c4000000'),
      schemaVersion: '1',
      sourceAppId: 'channel-publication',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: 'commerce.channel-publication.build-revision',
      workloadKey: ownerReads,
      ...claim,
    }),
  );

const currentFacts = {
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: earlier, effectiveTo: later },
  lifecycle: 'ACTIVE',
  nextApplicabilityBoundary: later,
  observedAt: earlier,
  outcome: 'CURRENT',
  ownerRevision: 'r1',
  publicPublicationChannels: ['B2C'],
  storefrontApplicationId: applicationId,
};
const published = answering(currentFacts);

const publication = { channel: 'B2C', storefrontAppId: 'shop-cz', storefrontApplicationId: applicationId };
const contexts = [{}, { channel: 'B2C' }, shop];

const askedAbout = { effectiveAt: at, requestedChannel: 'B2C', storefrontAppId: 'shop-cz', tenantId };

/** The build of Channel Publication asking for the publication it names, unless the test states otherwise. */
const buildAdmission = (context: Record<string, string>, asking: Asking = {}) =>
  admission(context, { asking: buildScope(), named: publication, publicationWorkload: true, ...asking });

describe('Content admission of a publication build', () => {
  it.effect('asks the owner about the named publication for every exact context, the Tenant one too', () =>
    Effect.gen(function* exact() {
      for (const [context, target] of [
        [contexts[0], { kind: 'TENANT' }],
        [contexts[1], { channel: 'B2C', kind: 'CHANNEL' }],
        [contexts[2], { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' }],
      ] as const) {
        for (const collection of [false, true]) {
          const asked = buildAdmission(context ?? {}, { answer: published, collection });
          expect(yield* asked.run).toEqual({
            nextApplicabilityBoundary: later,
            publication,
            storefront: 'ELIGIBLE',
            storefrontApplicationId: applicationId,
            target,
          });
          expect(asked.steps()).toEqual(['begin', 'end', { input: askedAbout }]);
        }
      }
    }),
  );

  it.effect('holds an application or channel the owner does not publish as no context of the publication', () =>
    Effect.gen(function* unpublished() {
      const { publicPublicationChannels: _channels, ...silent } = currentFacts;
      for (const answer of [
        answering(silent),
        answering({ ...currentFacts, allowedChannels: ['B2C', 'B2B'], publicPublicationChannels: ['B2B'] }),
        answering({ ...currentFacts, storefrontApplicationId: uuid('c9000000') }),
        answering({ outcome: 'NOT_FOUND', reason: 'none' }),
        answering({ lifecycle: 'SUSPENDED', outcome: 'NOT_CURRENT', ownerRevision: 'r1', reason: 'suspended' }),
      ]) {
        for (const context of contexts) {
          expect(yield* buildAdmission(context, { answer }).run).toMatchObject({ storefront: 'NOT_ELIGIBLE' });
          yield* refusedAs(buildAdmission(context, { answer, collection: true }).run, 'ReadHandlerNotFound');
        }
      }
    }),
  );

  it.effect('tells a refusal of the owner apart from an owner that cannot answer', () =>
    Effect.gen(function* failures() {
      for (const context of contexts) {
        yield* refusedAs(buildAdmission(context, { answer: forbidden }).run, 'ReadPermissionDenied');
        yield* refusedAs(buildAdmission(context, { answer: down }).run, 'ReadHandlerUnavailable');
      }
    }),
  );

  it.effect('refuses a context outside the named publication, and a request that names none', () =>
    Effect.gen(function* outside() {
      for (const [context, named] of [
        [{ channel: 'B2B' }, publication],
        [{ channel: 'B2C', storefrontAppId: 'shop-sk' }, publication],
        ...contexts.map((unnamed) => [unnamed, undefined] as const),
      ] as const) {
        const asked = buildAdmission(context, { named });
        yield* refusedAs(asked.run, 'ReadPermissionDenied');
        expect(asked.steps()).toEqual(['begin', 'end']);
      }
    }),
  );

  it.effect('refuses every other workload and every other holder of the binding before anyone is asked', () =>
    Effect.gen(function* others() {
      const session: OperationalScope = {
        ...systemScope,
        authBindingId: uuid('ca000000'),
        authContextRef: 'api-key:integration',
        authMethod: 'api_key',
      };
      for (const asking of [
        // a system principal that no registered delivery stands for
        systemScope,
        // the integration or a person who holds the workload binding and calls Content directly
        session,
        buildScope({ sourceAppId: 'commerce-search' }),
        buildScope({ workloadKey: 'commerce.search.discovery-projection' }),
        buildScope({ sourceMode: 'admission' }),
      ]) {
        for (const context of contexts) {
          for (const collection of [false, true]) {
            const asked = buildAdmission(context, { asking, collection });
            yield* refusedAs(asked.run, 'ReadPermissionDenied');
            expect(asked.steps()).toEqual(['begin', 'end']);
          }
        }
      }
    }),
  );

  it.effect('gives the publication a request names no weight for a person', () =>
    Effect.gen(function* person() {
      const asking: OperationalScope = {
        ...systemScope,
        authBindingId: uuid('cb000000'),
        authContextRef: 'session:content-admission',
        authMethod: 'session',
      };
      const asked = buildAdmission({ channel: 'B2C' }, { asking, publicationWorkload: false });
      expect(yield* asked.run).toEqual({ target: { channel: 'B2C', kind: 'CHANNEL' } });
      expect(asked.steps()).toEqual(['begin', 'end']);
    }),
  );
});
