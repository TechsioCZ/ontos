import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Duration, Effect, Fiber, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { CommunicationDecisionRequestSchema } from '../../src/domain/catalog/decision-request.ts';
import { endpointMaskIsSafe, OriginalContactBindingSchema } from '../../src/domain/recipient/original-binding.ts';
import {
  CommunicationPurposeKeySchema,
  MessageTypeIdSchema,
  RecipientRoleSchema,
  CommunicationResourceRefSchema,
} from '../../src/domain/catalog/vocabulary.ts';
import { SourceOccurrenceAuthority } from '../../src/domain/intake/source-authority.ts';
import { RecipientCurrentGate, RecipientGateVerdict } from '../../src/domain/recipient/current-gate.ts';
import type { RecipientGateQuery } from '../../src/domain/recipient/current-gate.ts';
import { sourceVerdictStateKey } from '../../src/domain/catalog/approved-registry.ts';
import {
  portalAuthRecipientCurrentGateOver,
  portalAuthSourceOccurrenceAuthorityOver,
} from '../../src/integrations/portal-auth-owner.ts';
import type { PortalAuthOwnerTransport } from '../../src/integrations/portal-auth-owner.ts';
import { sourceOwnerPortsOver } from '../../src/integrations/source-owner-ports.ts';
import { actionOwnerCall, underOwnerCall } from '../../src/integrations/owner-call.ts';
import { withOwnerReading } from '../../src/integrations/owner-reading.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';
import { FIXTURE_TENANT_ID } from './support/catalog-fixtures.ts';
import { fixtureScope } from './support/recipient-fixtures.ts';

/**
 * #1394 BR-05, #1395 BR-03, #1401 I-07: the live owner adapters of the Portal Auth types ask Auth's PUBLISHED Read, with the
 * authority of the operation in progress, and read only its published answer. The transport here is SCRIPTED (it proves how the
 * adapters ask, read and fail closed, not that Auth answers so; Auth's own answer is proven in its Read suite). Every value is
 * FICTIONAL.
 */

const AUTH = 'commerce.customer-context';
const PURPOSE = 'commerce.customer-context.portal-auth.verify-email';
const STOP_REASONS = [
  'SOURCE_CONSUMED',
  'SOURCE_EXPIRED',
  'SOURCE_NOT_RESUMABLE',
  'SOURCE_REVOKED',
  'SOURCE_SUPERSEDED',
] as const;
const CURRENT = { kind: 'CURRENT' } as const;
const stopped = (reason: (typeof STOP_REASONS)[number]) => ({ kind: 'STOPPED', reason }) as const;
const SETTINGS = { checkTimeout: '5 seconds' } as const;

const decodeRequest = Schema.decodeUnknownSync(CommunicationDecisionRequestSchema);
const decodeRef = Schema.decodeUnknownSync(CommunicationResourceRefSchema);
const decodeContact = Schema.decodeUnknownSync(OriginalContactBindingSchema);

const sourceRequest = (overrides: { readonly moduleKey?: string; readonly occurrenceId?: string } = {}) =>
  decodeRequest({
    occurrence: { occurrenceId: overrides.occurrenceId ?? 'pa-1', revision: 1 },
    purpose: PURPOSE,
    source: { moduleKey: overrides.moduleKey ?? AUTH },
    tenantId: FIXTURE_TENANT_ID,
  });

const evidenceOf = (
  kind: 'AUTHORITATIVE_REFERENCE' | 'HISTORICAL_SNAPSHOT' | 'VERSIONED_SNAPSHOT',
  issuance: string,
) => {
  if (kind === 'HISTORICAL_SNAPSHOT') {
    return {
      kind,
      snapshotRef: { moduleId: AUTH, resourceId: issuance, resourceType: `${AUTH}.portal-auth-issuance` },
    };
  }
  return kind === 'VERSIONED_SNAPSHOT' ? { contactRevision: 1, kind } : { kind };
};

const gateQuery = (
  overrides: {
    readonly contactModule?: string;
    readonly evidence?: 'AUTHORITATIVE_REFERENCE' | 'HISTORICAL_SNAPSHOT' | 'VERSIONED_SNAPSHOT';
    readonly issuance?: string;
    readonly subject?: string;
  } = {},
): RecipientGateQuery => {
  const issuance = overrides.issuance ?? 'pa-1';
  const evidenceKind = overrides.evidence ?? 'HISTORICAL_SNAPSHOT';
  const evidence = evidenceOf(evidenceKind, issuance);
  return {
    contact: decodeContact({
      contactRef: {
        moduleId: overrides.contactModule ?? AUTH,
        resourceId: issuance,
        resourceType: `${AUTH}.portal-auth-endpoint`,
      },
      evidence,
    }),
    occurrence: sourceRequest({ occurrenceId: issuance }).occurrence,
    purpose: CommunicationPurposeKeySchema.make(PURPOSE),
    recipient: {
      recipientRef: decodeRef({
        moduleId: AUTH,
        resourceId: overrides.subject ?? 'subject-1',
        resourceType: `${AUTH}.portal-auth-account`,
      }),
      role: RecipientRoleSchema.make('account-holder'),
    },
    scope: fixtureScope(),
    sourceModule: sourceRequest().source.moduleKey,
    typeId: MessageTypeIdSchema.make(`${AUTH}.portal-auth.verify-email-message`),
  };
};

const call = actionOwnerCall({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '30000000-0000-4000-8000-000000000004',
    authContextRef: 'fixture:portal-auth-owner',
    authenticationNamespaceId: 'core.staff',
    authMethod: 'session',
    principalId: '30000000-0000-4000-8000-000000000003',
    tenantId: FIXTURE_TENANT_ID,
  }),
  correlationId: 'fixture:portal-auth-owner',
});

/** A scripted transport that records every question and the authority it was asked under. */
type Question = Parameters<PortalAuthOwnerTransport>[0];

const scripted = (answer: (question: Question, callNumber: number) => Effect.Effect<unknown, Error>) => {
  const asked: { readonly correlation: string; readonly question: Question }[] = [];
  const transport: PortalAuthOwnerTransport = (question, ownerCall) =>
    Effect.suspend(() => {
      asked.push({ correlation: ownerCall.correlation(), question });
      return answer(question, asked.length);
    });
  return { asked, transport };
};

const ENDPOINTS = {
  CURRENT: { kind: 'CURRENT', mask: 'h***@example.test' },
  NOT_CURRENT: { kind: 'NOT_CURRENT' },
} as const;

const facts = (
  verdict: typeof CURRENT | ReturnType<typeof stopped>,
  endpoint?: keyof typeof ENDPOINTS,
  { issuanceRef = 'pa-1', recipientSubjectId = 'subject-1' } = {},
) => {
  const stated = { binding: { issuanceRef, recipientSubjectId }, kind: 'FACTS', latestRevision: 1, verdict };
  return endpoint === undefined ? stated : { ...stated, originalEndpoint: ENDPOINTS[endpoint] };
};

/** What Auth answers a question that names no account. */
const sourceOnly = (verdict: typeof CURRENT | ReturnType<typeof stopped>, issuanceRef = 'pa-1') => ({
  binding: { issuanceRef },
  kind: 'FACTS',
  latestRevision: 1,
  verdict,
});

const recipientRefOf = (subject = 'subject-1') => gateQuery({ subject }).recipient.recipientRef;
const inReading =
  (subject = 'subject-1') =>
  <A, E, R>(program: Effect.Effect<A, E, R>) =>
    program.pipe(withOwnerReading({ recipientRef: recipientRefOf(subject) }));

const readSource = (transport: PortalAuthOwnerTransport, request = sourceRequest()) =>
  portalAuthSourceOccurrenceAuthorityOver(SETTINGS, transport).read(request).pipe(underOwnerCall(call));
const checkGate = (transport: PortalAuthOwnerTransport, query = gateQuery()) =>
  portalAuthRecipientCurrentGateOver(SETTINGS, transport).check(query).pipe(underOwnerCall(call));

describe('The Portal Auth source occurrence authority (#1394 BR-05, #1401 I-07)', () => {
  it.effect('states the Current occurrence from the verdict Auth gave, naming the account of the reading', () =>
    Effect.gen(function* currentOccurrence() {
      const { asked, transport } = scripted(() => Effect.succeed(facts(CURRENT, 'CURRENT')));
      const stated = yield* readSource(transport).pipe(inReading());
      expect(stated).toEqual({
        latestRevision: 1,
        occurrenceId: 'pa-1',
        state: sourceVerdictStateKey('CURRENT'),
        tenantId: FIXTURE_TENANT_ID,
      });
      // the question names the issuance and the account only: no address, no token
      expect(asked).toEqual([
        {
          correlation: 'fixture:portal-auth-owner',
          question: { issuanceRef: 'pa-1', recipientSubjectId: 'subject-1' },
        },
      ]);
      // outside a reading no one account is named
      const bare = scripted(() => Effect.succeed(sourceOnly(CURRENT)));
      expect((yield* readSource(bare.transport)).state).toBe(sourceVerdictStateKey('CURRENT'));
      expect(bare.asked.map(({ question }) => question)).toEqual([{ issuanceRef: 'pa-1' }]);
    }),
  );

  it.effect("reports every stop verdict as that verdict's own state, never as Current", () =>
    Effect.gen(function* everyVerdict() {
      for (const reason of STOP_REASONS) {
        const { transport } = scripted(() => Effect.succeed(facts(stopped(reason), 'NOT_CURRENT')));
        expect((yield* readSource(transport).pipe(inReading())).state).toBe(sourceVerdictStateKey(reason));
      }
    }),
  );

  it.effect("another account's issuance is an ineligible occurrence, never an unknown one (#1632)", () =>
    Effect.gen(function* foreign() {
      const { transport } = scripted(() => Effect.succeed({ kind: 'FOREIGN_RECIPIENT' }));
      expect((yield* readSource(transport).pipe(inReading('subject-2'))).state).toBe(
        sourceVerdictStateKey('FOREIGN_RECIPIENT'),
      );
      expect(yield* checkGate(transport, gateQuery({ subject: 'subject-2' }))).toEqual(
        RecipientGateVerdict.Unusable({ reason: 'SOURCE_NO_LONGER_VALID' }),
      );
    }),
  );

  it.effect('asks Auth again on every reading: nothing is remembered between two', () =>
    Effect.gen(function* askedAgain() {
      let verdict: typeof CURRENT | ReturnType<typeof stopped> = CURRENT;
      const { asked, transport } = scripted(() => Effect.succeed(facts(verdict)));
      const read = readSource(transport).pipe(inReading());
      expect((yield* read).state).toBe(sourceVerdictStateKey('CURRENT'));
      verdict = stopped('SOURCE_REVOKED');
      // the same program run again is a new reading, as a redelivery and a restart are
      expect((yield* read).state).toBe(sourceVerdictStateKey('SOURCE_REVOKED'));
      expect(asked).toHaveLength(2);
    }),
  );

  it.effect('an outage, a refusal, an invalid answer or no authority is an unavailable owner, never a state', () =>
    Effect.gen(function* failsClosed() {
      const failing = scripted(() => Effect.fail(new Error('owner down')));
      expect(yield* Effect.flip(readSource(failing.transport))).toMatchObject({ reason: 'OWNER_UNAVAILABLE' });
      const invalid = scripted(() => Effect.succeed({ kind: 'FACTS', verdict: 'whatever' }));
      expect(yield* Effect.flip(readSource(invalid.transport))).toMatchObject({ reason: 'OWNER_UNAVAILABLE' });
      // an answer with an extra field (an address) is refused, not read
      const widened = scripted(() => Effect.succeed({ ...sourceOnly(CURRENT), address: 'holder@example.test' }));
      expect(yield* Effect.flip(readSource(widened.transport))).toMatchObject({ reason: 'OWNER_UNAVAILABLE' });
      // no authority of an operation in progress means nothing is asked
      const unasked = scripted(() => Effect.succeed(sourceOnly(CURRENT)));
      const noCall = yield* Effect.flip(
        portalAuthSourceOccurrenceAuthorityOver(SETTINGS, unasked.transport).read(sourceRequest()),
      );
      expect(noCall).toMatchObject({ reason: 'OWNER_UNAVAILABLE' });
      expect(unasked.asked).toHaveLength(0);
    }),
  );

  it.effect(
    'only an owner that holds no such occurrence makes it unknown; an answer about another issuance is no answer (#1632)',
    () =>
      Effect.gen(function* unknown() {
        const nothing = scripted(() => Effect.succeed({ kind: 'NO_FACTS' }));
        expect(yield* Effect.flip(readSource(nothing.transport))).toMatchObject({ reason: 'OCCURRENCE_UNKNOWN' });
        const other = scripted(() => Effect.succeed(sourceOnly(CURRENT, 'pa-other')));
        expect(yield* Effect.flip(readSource(other.transport))).toMatchObject({ reason: 'OWNER_UNAVAILABLE' });
        // an occurrence that cannot be an Auth issuance is never put to Auth
        const unaskable = scripted(() => Effect.succeed(sourceOnly(CURRENT)));
        expect(
          yield* Effect.flip(readSource(unaskable.transport, sourceRequest({ occurrenceId: 'a'.repeat(150) }))),
        ).toMatchObject({ reason: 'OCCURRENCE_UNKNOWN' });
        expect(unaskable.asked).toHaveLength(0);
      }),
  );

  it.effect('a source module other than Portal Auth has no adapter: an unavailable owner, nothing asked', () =>
    Effect.gen(function* otherSource() {
      const { asked, transport } = scripted(() => Effect.succeed(sourceOnly(CURRENT)));
      expect(yield* Effect.flip(readSource(transport, sourceRequest({ moduleKey: 'fixture.source' })))).toMatchObject({
        reason: 'OWNER_UNAVAILABLE',
      });
      expect(asked).toHaveLength(0);
    }),
  );

  it.live(
    'a defect of the transport or of the answer is contained before any span or log of the adapter holds it',
    () =>
      Effect.gen(function* defects() {
        const held = 'holder@example.test fictional-token';
        const throwingAnswer = () =>
          Object.defineProperty({}, 'kind', {
            enumerable: true,
            get: (): never => {
              throw new Error(held);
            },
          });
        const transports: readonly PortalAuthOwnerTransport[] = [
          () => Effect.die(new Error(held)),
          () => {
            throw new Error(held);
          },
          () => Effect.sync(throwingAnswer),
        ];
        const seen = diagnostics();
        // in a reading too, so the shared ask of the reading ends with nothing of it either
        const failures = yield* seen.capture(
          Effect.forEach(
            transports,
            (transport) =>
              Effect.all([Effect.flip(readSource(transport)), Effect.flip(checkGate(transport))], {
                concurrency: 1,
              }).pipe(inReading()),
            { concurrency: 1 },
          ),
        );
        // every one is the port's own typed failure: of the source for the first, of the recipient authority for the second
        expect(
          failures.map(([source, gate]) => [
            Predicate.isTagged('SourceOccurrenceUnavailable')(source),
            Predicate.isTagged('RecipientAuthorityUnavailable')(gate),
          ]),
        ).toEqual(transports.map(() => [true, true]));
        expect(seen.spans.some((line) => line.startsWith('CommunicationsPortalAuthOwner.ask'))).toBe(true);
        expect(leaksIn(['holder@', 'fictional-token'], [...seen.spans, ...seen.logs, ...seen.output])).toEqual([]);
        expect(seen.logs.join('\n')).toContain('SOURCE_OWNER_DEFECT');
      }),
  );

  it.effect('an owner past the deadline is an unavailable owner', () =>
    Effect.gen(function* slowOwner() {
      const { transport } = scripted(() => Effect.never);
      const fiber = yield* Effect.forkChild(Effect.flip(readSource(transport)));
      yield* TestClock.adjust(Duration.seconds(6));
      expect(yield* Fiber.join(fiber)).toMatchObject({ reason: 'OWNER_UNAVAILABLE' });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

/** Both gates over the ports exactly as a composition builds them: one pair shares one assessment per reading. */
const bothGates = <A, E>(
  transport: PortalAuthOwnerTransport,
  run: (
    source: Effect.Effect<Effect.Success<ReturnType<typeof readSource>>, Effect.Error<ReturnType<typeof readSource>>>,
    gate: Effect.Effect<Effect.Success<ReturnType<typeof checkGate>>, Effect.Error<ReturnType<typeof checkGate>>>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* composedGates() {
    const source = yield* SourceOccurrenceAuthority;
    const gate = yield* RecipientCurrentGate;
    return yield* run(
      source.read(sourceRequest()).pipe(underOwnerCall(call)),
      gate.check(gateQuery()).pipe(underOwnerCall(call)),
    );
  }).pipe(Effect.provide(sourceOwnerPortsOver(SETTINGS, { portalAuth: transport })));

describe('One assessment per owner reading (#1632, #1618 AC2, D22-R3)', () => {
  it.effect('the owner is not even reached by the asker that reuses the answer of the reading', () =>
    Effect.gen(function* reachedOnce() {
      let reached = 0;
      const transport: PortalAuthOwnerTransport = () => {
        reached += 1;
        return Effect.succeed(facts(CURRENT, 'CURRENT'));
      };
      yield* bothGates(transport, (source, gate) => Effect.all([source, gate], { concurrency: 1 })).pipe(inReading());
      expect(reached).toBe(1);
    }),
  );

  it.effect('one answer feeds both the source and the recipient gate of one reading', () =>
    Effect.gen(function* oneAsk() {
      const { asked, transport } = scripted(() => Effect.succeed(facts(CURRENT, 'CURRENT')));
      const both = bothGates(transport, (source, gate) => Effect.all([source, gate], { concurrency: 'unbounded' }));
      const [source, verdict] = yield* both.pipe(inReading());
      expect(source.state).toBe(sourceVerdictStateKey('CURRENT'));
      expect(RecipientGateVerdict.$is('Usable')(verdict)).toBe(true);
      expect(asked).toHaveLength(1);
      // the next reading asks again, once
      yield* both.pipe(inReading());
      expect(asked).toHaveLength(2);
    }),
  );

  it.effect('another recipient or another issuance of one reading is another question', () =>
    Effect.gen(function* differentQuestions() {
      const { asked, transport } = scripted((question) =>
        Effect.succeed(
          facts(CURRENT, 'CURRENT', {
            issuanceRef: question.issuanceRef,
            recipientSubjectId: question.recipientSubjectId ?? 'subject-1',
          }),
        ),
      );
      yield* Effect.all(
        [
          checkGate(transport),
          checkGate(transport, gateQuery({ subject: 'subject-2' })),
          checkGate(transport, gateQuery({ issuance: 'pa-2' })),
        ],
        { concurrency: 1 },
      ).pipe(inReading());
      expect(asked.map(({ question }) => question)).toEqual([
        { issuanceRef: 'pa-1', recipientSubjectId: 'subject-1' },
        { issuanceRef: 'pa-1', recipientSubjectId: 'subject-2' },
        { issuanceRef: 'pa-2', recipientSubjectId: 'subject-1' },
      ]);
    }),
  );

  it.effect(
    'an owner that does not answer is not asked twice in the same reading, and is asked again in the next',
    () =>
      Effect.gen(function* unavailableOnce() {
        const { asked, transport } = scripted(() => Effect.fail(new Error('owner down')));
        const both = bothGates(transport, (source, gate) =>
          Effect.all([Effect.flip(source), Effect.flip(gate)], { concurrency: 1 }),
        ).pipe(inReading());
        yield* both;
        expect(asked).toHaveLength(1);
        yield* both;
        expect(asked).toHaveLength(2);
      }),
  );

  it.effect('without a reading every check asks Auth itself', () =>
    Effect.gen(function* noReading() {
      const { asked, transport } = scripted(() => Effect.succeed(facts(CURRENT, 'CURRENT')));
      yield* checkGate(transport);
      yield* checkGate(transport);
      expect(asked).toHaveLength(2);
    }),
  );
});

describe('The Portal Auth recipient Current gate (#1395 BR-03)', () => {
  it.effect('a Current issuance and original endpoint is usable with only its mask, never an address', () =>
    Effect.gen(function* usableEndpoint() {
      const { asked, transport } = scripted(() => Effect.succeed(facts(CURRENT, 'CURRENT')));
      const verdict = yield* checkGate(transport);
      expect(RecipientGateVerdict.$is('Usable')(verdict)).toBe(true);
      if (RecipientGateVerdict.$is('Usable')(verdict)) {
        const { endpoint } = verdict;
        expect(endpoint.mask).toBe('h***@example.test');
        expect(endpoint.channel).toBe('email');
        // the address is never disclosed over the assessment, so the endpoint is BOUND only: there is no address field
        expect(Object.keys(endpoint).toSorted()).toEqual(['channel', 'contactRef', 'mask', 'snapshotRef']);
        expect(endpointMaskIsSafe(endpoint.mask)).toBe(true);
        // the owner echoes the original contact and the snapshot it resolved
        expect(endpoint.contactRef.resourceId).toBe('pa-1');
        expect(endpoint.snapshotRef?.resourceId).toBe('pa-1');
      }
      // the question names the issuance and the account it is addressed to, nothing else
      expect(asked.map(({ question }) => question)).toEqual([{ issuanceRef: 'pa-1', recipientSubjectId: 'subject-1' }]);
    }),
  );

  it.effect("of two live reset links, one's contact never answers for the other's occurrence (#1632, #1633)", () =>
    Effect.gen(function* crossedReferences() {
      // both issuances are Current for the same account, so only the binding of occurrence and contact can refuse
      const { asked, transport } = scripted(({ issuanceRef }) =>
        Effect.succeed(facts(CURRENT, 'CURRENT', { issuanceRef, recipientSubjectId: 'subject-1' })),
      );
      const crossed: RecipientGateQuery = {
        ...gateQuery({ issuance: 'pa-2' }),
        occurrence: sourceRequest({ occurrenceId: 'pa-1' }).occurrence,
      };
      expect(yield* checkGate(transport, crossed)).toEqual(
        RecipientGateVerdict.Unusable({ reason: 'ORIGINAL_ENDPOINT_UNUSABLE' }),
      );
      expect(asked).toHaveLength(0);
    }),
  );

  it.effect('every stop verdict and a non-Current endpoint are unusable, each for its own reason', () =>
    Effect.gen(function* unusable() {
      for (const reason of STOP_REASONS) {
        const { transport } = scripted(() => Effect.succeed(facts(stopped(reason), 'NOT_CURRENT')));
        expect(yield* checkGate(transport)).toEqual(
          RecipientGateVerdict.Unusable({ reason: 'SOURCE_NO_LONGER_VALID' }),
        );
      }
      const moved = scripted(() => Effect.succeed(facts(CURRENT, 'NOT_CURRENT')));
      expect(yield* checkGate(moved.transport)).toEqual(
        RecipientGateVerdict.Unusable({ reason: 'ORIGINAL_ENDPOINT_UNUSABLE' }),
      );
      const bare = scripted(() => Effect.succeed(facts(CURRENT)));
      expect(yield* checkGate(bare.transport)).toEqual(
        RecipientGateVerdict.Unusable({ reason: 'ORIGINAL_ENDPOINT_UNUSABLE' }),
      );
    }),
  );

  it.effect('asks Auth again on every check, so a revocation after a Usable answer stops the next one', () =>
    Effect.gen(function* askedAgain() {
      const { asked, transport } = scripted((_question, callNumber) =>
        Effect.succeed(callNumber === 1 ? facts(CURRENT, 'CURRENT') : facts(stopped('SOURCE_REVOKED'), 'NOT_CURRENT')),
      );
      expect(RecipientGateVerdict.$is('Usable')(yield* checkGate(transport))).toBe(true);
      expect(yield* checkGate(transport)).toEqual(RecipientGateVerdict.Unusable({ reason: 'SOURCE_NO_LONGER_VALID' }));
      expect(asked).toHaveLength(2);
    }),
  );

  it.effect(
    'an outage, an invalid answer, an answer for another binding or no authority is an unavailable source owner',
    () =>
      Effect.gen(function* failsClosed() {
        const down = scripted(() => Effect.fail(new Error('owner down')));
        expect(yield* Effect.flip(checkGate(down.transport))).toMatchObject({ authority: 'SOURCE_OWNER' });
        for (const answer of [
          { kind: 'MAYBE' },
          // Auth holds no such issuance: nothing is proven about this recipient
          { kind: 'NO_FACTS' },
          facts(CURRENT, 'CURRENT', { issuanceRef: 'pa-other' }),
          facts(CURRENT, 'CURRENT', { recipientSubjectId: 'subject-other' }),
        ]) {
          const { transport } = scripted(() => Effect.succeed(answer));
          expect(yield* Effect.flip(checkGate(transport))).toMatchObject({ authority: 'SOURCE_OWNER' });
        }
        const unasked = scripted(() => Effect.succeed(facts(CURRENT, 'CURRENT')));
        const noCall = yield* Effect.flip(
          portalAuthRecipientCurrentGateOver(SETTINGS, unasked.transport).check(gateQuery()),
        );
        expect(noCall).toMatchObject({ authority: 'SOURCE_OWNER' });
        expect(unasked.asked).toHaveLength(0);
      }),
  );

  it.effect(
    "a contact that is not Auth's own endpoint, or is evidenced by a revision Auth never issues, is never put to Auth",
    () =>
      Effect.gen(function* notAuths() {
        const { asked, transport } = scripted(() => Effect.succeed(facts(CURRENT, 'CURRENT')));
        for (const query of [
          gateQuery({ contactModule: 'fixture.party' }),
          gateQuery({ evidence: 'VERSIONED_SNAPSHOT' }),
        ]) {
          expect(yield* Effect.flip(checkGate(transport, query))).toMatchObject({ authority: 'SOURCE_OWNER' });
        }
        expect(asked).toHaveLength(0);
      }),
  );

  it.effect('an owner past the deadline is an unavailable source owner', () =>
    Effect.gen(function* slowOwner() {
      const { transport } = scripted(() => Effect.never);
      const fiber = yield* Effect.forkChild(Effect.flip(checkGate(transport)));
      yield* TestClock.adjust(Duration.seconds(6));
      expect(yield* Fiber.join(fiber)).toMatchObject({ authority: 'SOURCE_OWNER' });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
