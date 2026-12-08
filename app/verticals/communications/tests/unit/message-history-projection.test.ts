import { CommunicationResourceRefSchema } from '@app/communications-contracts/communication-request';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  EndpointMaskSchema,
  MESSAGE_HISTORY_MAX_PAGE_SIZE,
  MessageHistoryDetailResultSchema,
  TimelineEntryKindSchema,
  TimelineObservationKindSchema,
  TimelineTechnicalEvidenceSchema,
  MessageHistoryItemSchema,
  MessageHistoryListRequestFieldsSchema,
  TEMPLATE_PREVIEW_MARKER,
} from '../../shared/message-history-read.ts';
import { HistoryEntryKindSchema } from '../../src/domain/history/timeline.ts';
import { ObservationKindSchema, TechnicalEvidenceSchema } from '../../src/domain/history/vocabulary.ts';
import { projectMessageHistoryItem, projectTimeline } from '../../src/history/message-history-projection.ts';
import { TemplateUseAuditSchema } from '../../shared/template-revision.ts';
import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import {
  TEMPLATE_REVISION_ID,
  TEMPLATE_TYPE_ID,
  intentRecord,
  linksFixture,
  requestRecord,
} from './support/access-fixtures.ts';
import {
  ATTEMPT_1,
  ATTEMPT_2,
  attempt,
  conflict,
  factsOf,
  minute,
  observation,
  recovery,
  stop,
} from './support/history-fixtures.ts';

const strict = { onExcessProperty: 'error' } as const;
const decodeItem = Schema.decodeUnknownSync(Schema.toEncoded(MessageHistoryItemSchema), strict);
const encodeItem = Schema.encodeSync(MessageHistoryItemSchema);
const withMask = { includeEndpointMask: true };
const withoutMask = { includeEndpointMask: false };
const project = (options = withMask, intent = intentRecord()) =>
  projectMessageHistoryItem(requestRecord([intent]), intent, options);

/** The words and shapes a safe history must never carry, whatever the store holds. */
const FORBIDDEN = [
  /@(?!example\.test)/u,
  /https?:\/\//iu,
  /<[a-z/]/iu,
  /token|password|secret|otp|reset/iu,
  /\bbody\b|\bsubject\b/iu,
];

describe('The history projection is a typed allow-list of safe metadata (#1409, ACC-01, ACC-05)', () => {
  it.effect('[S01 AC-01] shows the real state of the message in the published vocabulary, field by field', () =>
    Effect.gen(function* realState() {
      const delivered = intentRecord({
        facts: factsOf({
          attempts: [attempt('ACCEPTED')],
          observations: [observation('DELIVERY_PROVEN', { observed: 5 })],
        }),
      });
      const item = yield* project(withMask, delivered);
      expect(item.headline).toMatchObject({
        attention: 'NO_FAILURE',
        deliveryProven: true,
        providerAccepted: true,
        status: 'DELIVERED',
      });
      expect(item).toMatchObject({
        recipient: { channel: 'email', endpointMask: 'p***@example.test', role: 'original-recipient' },
        source: { moduleId: 'fixture.source', occurrence: { revision: 1 }, purpose: 'fixture.purpose' },
        type: { typeId: 'fixture.single-message', typeRevision: 1 },
      });
      // everything is a reference, a closed code, a mask or a time: the encoded form is plain JSON of those and nothing else
      expect(() => decodeItem(encodeItem(item))).not.toThrow();
    }),
  );

  it.effect('[AC-04 S02] shows the template as a revision PREVIEW marker, never as the sent text', () =>
    Effect.gen(function* preview() {
      const item = yield* project();
      expect(item.template).toEqual({
        language: 'cs',
        messageType: 'fixture.single-message',
        mode: 'B',
        notice: TEMPLATE_PREVIEW_MARKER,
        revisionNumber: 3,
        source: 'TENANT_REVISION',
      });
      // no text of any template is representable: the pin has no body, subject or placeholder value field
      expect(Object.keys(item.template ?? {}).toSorted()).toEqual([
        'language',
        'messageType',
        'mode',
        'notice',
        'revisionNumber',
        'source',
      ]);
    }),
  );

  it.effect(
    '[S03 ACC-05] has no field for a reset body, a token or an address, and refuses one in every text field',
    () =>
      Effect.gen(function* noSecret() {
        const item = yield* project();
        for (const pattern of FORBIDDEN) {
          expect(JSON.stringify(item)).not.toMatch(pattern);
        }
        const encoded = encodeItem(item);
        for (const extra of ['body', 'subject', 'token', 'resetUrl', 'html', 'to', 'address', 'payload']) {
          expect(() => decodeItem({ ...encoded, [extra]: 'https://example.test/reset?token=secret' })).toThrow();
          expect(() =>
            decodeItem({ ...encoded, recipient: { ...encoded.recipient, [extra]: 'someone@example.test' } }),
          ).toThrow();
        }
        // a reason that is not a closed code (free text, a link, an address) is dropped, never shown
        const dirty = intentRecord({
          decisionReason: 'reset https://example.test/x?token=1',
          facts: factsOf({ intentStatus: 'SUPPRESSED', reason: 'someone@example.test' }),
        });
        const dirtyItem = yield* project(withMask, dirty);
        expect(dirtyItem.headline.reasonCodes).toEqual([]);
      }),
  );

  it.effect('shows the mask only when the field permission allows it and only when it still hides the endpoint', () =>
    Effect.gen(function* maskRules() {
      const denied = yield* project(withoutMask);
      expect(denied.recipient).not.toHaveProperty('endpointMask');
      expect(denied.recipient.ref).toBeDefined();
      for (const unsafe of ['someone@example.test', 'plain text', '', '*john.smith@example.test', '**x@example.test']) {
        const item = yield* project(withMask, intentRecord({ endpointMask: unsafe }));
        expect(item.recipient).not.toHaveProperty('endpointMask');
      }
      const absent = yield* project(withMask, intentRecord({ withoutMask: true }));
      expect(absent.recipient).not.toHaveProperty('endpointMask');
    }),
  );

  it('[S01 mask shape] a mask is structurally a mask: a short visible prefix, at least three hiding characters, then only a domain', () => {
    const isMaskText = Schema.is(EndpointMaskSchema);
    for (const mask of [
      'p***@example.test',
      'p***@e***.test',
      'x***',
      '***',
      '\u2022\u2022\u2022@example.test',
      'ab***cd',
    ]) {
      expect(isMaskText(mask)).toBe(true);
    }
    for (const notMask of [
      '*john.smith@example.test',
      '**x@example.test',
      '***john.smith@example.test',
      'john.smith@example.test',
      'p**@example.test',
      'abcd***@example.test',
      'p***@example.test@other.test',
      'p***@exam ple.test',
      'plain text',
      '',
    ]) {
      expect(isMaskText(notMask)).toBe(false);
    }
  });

  it.effect(
    'carries the history vocabulary: HELD_UNPROVEN needs re-evaluation and a conflict needs reconciliation',
    () =>
      Effect.gen(function* vocabulary() {
        const held = yield* project(
          withMask,
          intentRecord({
            facts: factsOf({ stops: [stop({ proven: false, reasonCodes: ['PRIVACY_INDETERMINATE'] })] }),
          }),
        );
        expect(held.headline).toMatchObject({
          attention: 'NEEDS_REEVALUATION',
          reasonCodes: ['PRIVACY_INDETERMINATE'],
          status: 'HELD_UNPROVEN',
        });
        const conflicting = yield* project(
          withMask,
          intentRecord({
            facts: factsOf({
              attempts: [attempt('ACCEPTED')],
              conflicts: [conflict('DELIVERY_PROVEN', { observed: 6 })],
              observations: [observation('DELIVERY_PROVEN', { observed: 5 })],
            }),
          }),
        );
        expect(conflicting.headline).toMatchObject({ attention: 'NEEDS_RECONCILIATION', needsReconciliation: true });
        const suppressed = yield* project(
          withMask,
          intentRecord({
            decisionReason: 'PRIVACY_NOT_ALLOWED',
            facts: factsOf({ intentStatus: 'SUPPRESSED', reason: 'PRIVACY_NOT_ALLOWED' }),
            withTemplate: false,
          }),
        );
        expect(suppressed).toMatchObject({ headline: { attention: 'FAILURE', status: 'SUPPRESSED' } });
        // a message stopped before any template was pinned shows no template at all
        expect(suppressed).not.toHaveProperty('template');
      }),
  );

  it.effect(
    'lists the timeline as proven facts only: kinds, statuses, times and closed codes, no identities or payloads',
    () =>
      Effect.gen(function* timeline() {
        const intent = intentRecord({
          facts: factsOf({
            attempts: [attempt('ACCEPTED')],
            observations: [
              observation('ACCEPTANCE_PROVEN', { observed: 3 }),
              observation('DELIVERY_PROVEN', { observed: 4 }),
            ],
          }),
        });
        const entries = yield* projectTimeline(intent);
        expect(entries.map(({ kind }) => kind)).toContain('PROVIDER_OBSERVED');
        const allowedKeys = new Set([
          'attemptNumber',
          'kind',
          'links',
          'observationKind',
          'occurredAt',
          'outOfOrder',
          'reasonCodes',
          'recordedAt',
          'status',
          'technical',
        ]);
        for (const entry of entries) {
          expect(Object.keys(entry).every((key) => allowedKeys.has(key))).toBe(true);
          expect(Object.keys(entry)).toEqual(
            expect.arrayContaining(['kind', 'occurredAt', 'outOfOrder', 'reasonCodes', 'recordedAt', 'status']),
          );
        }
        const detail = Schema.encodeSync(MessageHistoryDetailResultSchema)({
          message: yield* project(withMask, intent),
          timeline: entries,
        });
        expect(JSON.stringify(detail)).not.toMatch(/attemptId|observationId|providerRef|observationKey/u);
      }),
  );

  it('[AC-01] bounds every page with ONE named technical cap and refuses a larger limit instead of clamping it', () => {
    const decode = Schema.decodeUnknownSync(MessageHistoryListRequestFieldsSchema, strict);
    expect(decode({ limit: MESSAGE_HISTORY_MAX_PAGE_SIZE }).limit).toBe(MESSAGE_HISTORY_MAX_PAGE_SIZE);
    for (const limit of [0, -1, MESSAGE_HISTORY_MAX_PAGE_SIZE + 1, 1.5]) {
      expect(() => decode({ limit })).toThrow();
    }
    // the request chooses neither Tenant nor Legal Entity: only Core's trusted scope can
    for (const extra of ['tenantId', 'legalEntityId']) {
      expect(() => decode({ [extra]: '11111111-1111-4111-8111-111111111111' })).toThrow();
      expect(() => decode({ scope: { [extra]: '11111111-1111-4111-8111-111111111111' } })).toThrow();
    }
  });

  it('[AC-01] the published timeline vocabulary is exactly the history domain vocabulary: neither can move alone', () => {
    // plus the one fact the Read adds from Core's delivery state, which the owner never stores (#1660, #1672)
    expect(TimelineEntryKindSchema.literals.filter((kind) => kind !== 'CORE_DELIVERY_STATE')).toEqual(
      HistoryEntryKindSchema.literals,
    );
    expect(TimelineEntryKindSchema.literals).toContain('CORE_DELIVERY_STATE');
    expect(TimelineObservationKindSchema.literals).toEqual(ObservationKindSchema.literals);
    expect(TimelineTechnicalEvidenceSchema.literals).toEqual(TechnicalEvidenceSchema.literals);
  });
});

const ORIGINAL = MessageIntentIdSchema.make('99999999-9999-4999-8999-999999999991');
const RESEND = MessageIntentIdSchema.make('99999999-9999-4999-8999-999999999992');
const ACTIVATOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const REACTIVATOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const RETRY_LINK = {
  attemptId: ATTEMPT_2,
  basisKind: 'PRIOR_REJECTED',
  previousAttemptId: ATTEMPT_1,
  reasonCode: 'PRIOR_NOT_ACCEPTED',
} as const;
const retriedFacts = factsOf({
  attempts: [attempt('REJECTED', { prepared: 1 }), attempt('ACCEPTED', { id: ATTEMPT_2, number: 2, prepared: 3 })],
});

describe('Explicit Resend and Technical Retry explain their link from either end (#1402 D9, AC-09; #1403 AC-05)', () => {
  it.effect('[AC-09] a resend names its original and an original names its resend, with the approved reason', () =>
    Effect.gen(function* resendLinks() {
      const resend = yield* project(
        withMask,
        intentRecord({
          links: linksFixture({ resendOf: { intentId: ORIGINAL, reasonCode: 'PRIOR_DELIVERY_FAILED' } }),
        }),
      );
      expect(resend.links).toEqual([
        { direction: 'RESEND_OF', intentId: ORIGINAL, kind: 'EXPLICIT_RESEND', reasonCode: 'PRIOR_DELIVERY_FAILED' },
      ]);
      const original = yield* project(
        withMask,
        intentRecord({
          links: linksFixture({ resentAs: [{ intentId: RESEND, reasonCode: 'SOURCE_APPROVED_RESEND' }] }),
        }),
      );
      expect(original.links).toEqual([
        { direction: 'RESENT_AS', intentId: RESEND, kind: 'EXPLICIT_RESEND', reasonCode: 'SOURCE_APPROVED_RESEND' },
      ]);
      // the timeline of each end carries the same link on the decision fact
      const entries = yield* projectTimeline(
        intentRecord({
          links: linksFixture({ resendOf: { intentId: ORIGINAL, reasonCode: 'PRIOR_DELIVERY_FAILED' } }),
        }),
      );
      expect(entries[0]?.links).toEqual(resend.links);
    }),
  );

  it.effect('[AC-09] a Technical Retry names both attempts and its basis, on the item and on both attempt facts', () =>
    Effect.gen(function* retryLinks() {
      const intent = intentRecord({ facts: retriedFacts, links: linksFixture({ retries: [RETRY_LINK] }) });
      const item = yield* project(withMask, intent);
      const expected = {
        attemptNumber: 2,
        basisKind: 'PRIOR_REJECTED',
        kind: 'TECHNICAL_RETRY',
        previousAttemptNumber: 1,
        reasonCode: 'PRIOR_NOT_ACCEPTED',
      };
      expect(item.links).toEqual([expected]);
      const prepared = (yield* projectTimeline(intent)).filter(({ kind }) => kind === 'ATTEMPT_PREPARED');
      // from the earlier attempt and from the retry, the same link explains itself
      expect(prepared.map(({ attemptNumber, links }) => [attemptNumber, links])).toEqual([
        [1, [expected]],
        [2, [expected]],
      ]);
    }),
  );

  it.effect('a message without a link has no link at all, and a code that is not closed is never shown', () =>
    Effect.gen(function* noLinks() {
      const plain = yield* project();
      expect(plain.links).toEqual([]);
      const entries = yield* projectTimeline(intentRecord());
      for (const entry of entries) {
        expect(entry).not.toHaveProperty('links');
      }
      const dirty = yield* project(
        withMask,
        intentRecord({
          links: linksFixture({ resendOf: { intentId: ORIGINAL, reasonCode: 'see https://example.test/x' } }),
        }),
      ).pipe(Effect.flip);
      expect(Schema.isSchemaError(dirty)).toBe(true);
    }),
  );
});

describe('The history shows that a document was disclosed, by reference only (#1409, #1396)', () => {
  it.effect('projects the pinned documents as a reference, a form and a time, never a name, link or byte', () =>
    Effect.gen(function* documents() {
      const item = yield* project(
        withMask,
        intentRecord({
          documents: [
            {
              document: Schema.decodeUnknownSync(CommunicationResourceRefSchema)({
                moduleId: 'fixture.invoicing',
                resourceId: 'invoice-1',
                resourceType: 'fixture.invoice',
              }),
              form: 'ATTACHMENT',
              pinnedAt: minute(2),
              position: 0,
            },
          ],
        }),
      );
      expect(item.documents).toMatchObject([
        { document: { moduleId: 'fixture.invoicing', resourceId: 'invoice-1' }, form: 'ATTACHMENT', position: 0 },
      ]);
      expect(Object.keys(item.documents[0] ?? {}).toSorted()).toEqual(['document', 'form', 'pinnedAt', 'position']);
      expect((yield* project()).documents).toEqual([]);
    }),
  );
});

const audit = () =>
  Schema.decodeUnknownSync(TemplateUseAuditSchema)({
    activations: [
      {
        activatedAt: '2026-11-18T09:00:00.000Z',
        activatedByPrincipalId: ACTIVATOR,
        activationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        activationReason: 'Approved wording for invoices',
        endedAt: '2026-11-19T10:00:00.000Z',
        endedByPrincipalId: ACTIVATOR,
        endedKind: 'replaced',
        endReason: 'A newer wording',
        scopeKey: 'tenant',
      },
      {
        activatedAt: '2026-11-19T11:00:00.000Z',
        activatedByPrincipalId: REACTIVATOR,
        activationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        activationReason: 'Reinstated',
        scopeKey: 'tenant',
      },
    ],
    activeAtDecisionTime: true,
    contentDigest: 'd'.repeat(64),
    decisionTime: '2026-11-19T12:00:00.000Z',
    identity: { channel: 'email', language: 'cs', messageType: 'fixture.single-message', scope: { kind: 'tenant' } },
    lifecycleState: 'active',
    optionalPlaceholders: [],
    requiredPlaceholders: ['invoice_number'],
    revisionId: TEMPLATE_REVISION_ID,
    revisionNumber: 3,
    source: 'TENANT_REVISION',
    templateTypeId: TEMPLATE_TYPE_ID,
  });

describe('The history answers which revision, who activated it, when, for which scope and why (#1398 AC-02, T-07)', () => {
  it.effect('[T-07] names the activation that was in force at the decision, with who, when, scope and reason', () =>
    Effect.gen(function* templateUse() {
      const item = yield* projectMessageHistoryItem(requestRecord([intentRecord()]), intentRecord(), {
        includeEndpointMask: true,
        templateUse: audit(),
      });
      // the first activation ended before the decision: only the one in force then explains the message
      expect(encodeItem(item).templateUse).toEqual({
        activation: {
          activatedAt: '2026-11-19T11:00:00.000Z',
          activatedByPrincipalId: REACTIVATOR,
          reason: 'Reinstated',
          scope: { kind: 'tenant' },
        },
        activeAtDecisionTime: true,
        contentDigest: 'd'.repeat(64),
        lifecycleState: 'active',
        revisionId: TEMPLATE_REVISION_ID,
        revisionNumber: 3,
        scope: { kind: 'tenant' },
        source: 'TENANT_REVISION',
      });
    }),
  );
});

const UNRESOLVED = 'EFFECT_UNKNOWN_RECONCILIATION_REQUIRED';
const reasonsAndCapability = (facts: ReturnType<typeof factsOf>) =>
  project(withMask, intentRecord({ facts })).pipe(
    Effect.map(({ headline }) => ({
      capability: headline.responsibleCapability ?? null,
      nextStep: headline.permittedNextStep ?? null,
      unresolved: headline.reasonCodes.includes(UNRESOLVED),
    })),
  );

describe('An unresolved external effect stays visible with the capability that has to find out (#1660)', () => {
  it.effect('names it for an unknown, an unanswered, a contradicted and a disputed effect', () =>
    Effect.gen(function* unresolved() {
      for (const facts of [
        factsOf({ attempts: [attempt('INDETERMINATE', { reason: 'timeout' })] }),
        factsOf({ attempts: [attempt('UNAVAILABLE', { reason: 'provider_unavailable' })] }),
        factsOf({ attempts: [attempt('PREPARED')] }),
        factsOf({
          attempts: [attempt('ACCEPTED')],
          observations: [observation('NON_ACCEPTANCE_PROVEN', { observed: 3 })],
        }),
        factsOf({
          attempts: [attempt('INDETERMINATE', { reason: 'timeout' })],
          conflicts: [conflict('NON_ACCEPTANCE_PROVEN', { observed: 4 })],
          observations: [observation('NON_ACCEPTANCE_PROVEN', { observed: 3 })],
        }),
      ]) {
        expect(yield* reasonsAndCapability(facts)).toEqual({
          capability: 'MESSAGING_ADAPTER',
          nextStep: 'RECORD_QUALIFIED_EVIDENCE',
          unresolved: true,
        });
      }
    }),
  );

  it.effect('claims no unresolved effect once it is known: accepted, refused, never submitted or reconciled', () =>
    Effect.gen(function* known() {
      for (const facts of [
        factsOf({}),
        factsOf({ attempts: [attempt('ACCEPTED')] }),
        factsOf({ attempts: [attempt('REJECTED', { reason: 'rate_limited' })] }),
        factsOf({ attempts: [attempt('NOT_ATTEMPTED')] }),
        factsOf({ attempts: [attempt('UNAVAILABLE', { reason: 'configuration' })] }),
        factsOf({
          attempts: [attempt('INDETERMINATE', { reason: 'timeout' })],
          observations: [observation('ACCEPTANCE_PROVEN', { observed: 3 })],
        }),
        factsOf({
          attempts: [attempt('INDETERMINATE', { reason: 'timeout' })],
          observations: [observation('NON_ACCEPTANCE_PROVEN', { observed: 3 })],
        }),
        factsOf({
          attempts: [attempt('ACCEPTED')],
          conflicts: [conflict('DELIVERY_PROVEN', { observed: 4 })],
          observations: [observation('DELIVERY_PROVEN', { observed: 3 })],
        }),
      ]) {
        expect((yield* reasonsAndCapability(facts)).unresolved).toBe(false);
      }
    }),
  );

  it.effect('[AC2] the permitted next step is a closed value: no send, resend or manual outcome can be named', () =>
    Effect.gen(function* closedStep() {
      const shown = encodeItem(
        yield* project(
          withMask,
          intentRecord({ facts: factsOf({ attempts: [attempt('INDETERMINATE', { reason: 'timeout' })] }) }),
        ),
      );
      expect(shown.headline.permittedNextStep).toBe('RECORD_QUALIFIED_EVIDENCE');
      for (const permittedNextStep of ['RESEND', 'RETRY_SEND', 'MARK_NOT_ACCEPTED']) {
        expect(() => decodeItem({ ...shown, headline: { ...shown.headline, permittedNextStep } })).toThrow();
      }
    }),
  );

  it.effect('never calls a message failed while a disputed non-acceptance leaves its effect unknown', () =>
    Effect.gen(function* disputedNonAcceptance() {
      for (const answer of [
        attempt('INDETERMINATE', { reason: 'timeout' }),
        attempt('REJECTED', { reason: 'rate_limited' }),
      ]) {
        const proof = observation('NON_ACCEPTANCE_PROVEN', { observed: 3 });
        const disputed = { observationId: proof.observationId, observed: 4 };
        const open = factsOf({
          attempts: [answer],
          conflicts: [conflict('NON_ACCEPTANCE_PROVEN', disputed)],
          observations: [proof],
        });
        const { headline } = yield* project(withMask, intentRecord({ facts: open }));
        expect(headline).toMatchObject({
          attention: 'NEEDS_RECONCILIATION',
          needsReconciliation: true,
          permittedNextStep: 'RECORD_QUALIFIED_EVIDENCE',
          status: 'INDETERMINATE',
        });
        // once a reconciliation settled the dispute, the proven non-acceptance is a failure again
        const settled = factsOf({
          attempts: [answer],
          conflicts: [conflict('NON_ACCEPTANCE_PROVEN', { ...disputed, resolved: 6 })],
          observations: [proof],
        });
        expect((yield* project(withMask, intentRecord({ facts: settled }))).headline).toMatchObject({
          attention: 'FAILURE',
          status: 'FAILED',
        });
      }
    }),
  );
});

describe('Provider correlation is its own field group of the detail (#1672)', () => {
  const facts = factsOf({
    attempts: [
      attempt('INDETERMINATE', { reason: 'timeout' }),
      attempt('NOT_ATTEMPTED', { id: ATTEMPT_2, number: 2, prepared: 6 }),
    ],
    observations: [
      observation('DELIVERY_FAILED', { failureClass: 'BOUNCED_TRANSIENT', observed: 2, recorded: 3 }),
      observation('DELIVERY_PROVEN', { observed: 4, recorded: 5 }),
    ],
  });
  const providerAttempts = [
    {
      accountRef: 'fixture-account',
      attemptId: ATTEMPT_1,
      environment: 'fixture',
      providerKey: 'fixture-provider',
      providerRef: 'ref-1',
    },
  ];
  const record = intentRecord({ facts, providerAttempts });

  it.effect('shows each attempt with its original provider, account, reference and last observation', () =>
    Effect.gen(function* correlated() {
      const item = yield* projectMessageHistoryItem(requestRecord([record]), record, {
        includeEndpointMask: false,
        includeProviderCorrelation: true,
      });
      expect(item.providerCorrelation).toEqual([
        {
          accountRef: 'fixture-account',
          attemptNumber: 1,
          environment: 'fixture',
          lastObservation: { kind: 'DELIVERY_PROVEN', observedAt: minute(4), recordedAt: minute(5) },
          providerKey: 'fixture-provider',
          providerRef: 'ref-1',
        },
        { attemptNumber: 2 },
      ]);
    }),
  );

  it.effect('says per attempt why it is unresolved and who has to find out', () =>
    Effect.gen(function* unresolvedAttempt() {
      const unknown = intentRecord({
        facts: factsOf({ attempts: [attempt('INDETERMINATE', { reason: 'timeout' })] }),
        providerAttempts,
      });
      const item = yield* projectMessageHistoryItem(requestRecord([unknown]), unknown, {
        includeEndpointMask: false,
        includeProviderCorrelation: true,
      });
      expect(item.providerCorrelation).toMatchObject([
        { responsibleCapability: 'MESSAGING_ADAPTER', unresolvedReason: UNRESOLVED },
      ]);
    }),
  );

  it.effect('has no provider identity anywhere without the field permission, and no field for anything protected', () =>
    Effect.gen(function* withheld() {
      const hidden = yield* projectMessageHistoryItem(requestRecord([record]), record, withoutMask);
      expect(hidden).not.toHaveProperty('providerCorrelation');
      expect(JSON.stringify(hidden)).not.toMatch(/fixture-provider|fixture-account|ref-1/u);
      const shown = encodeItem(
        yield* projectMessageHistoryItem(requestRecord([record]), record, {
          includeEndpointMask: false,
          includeProviderCorrelation: true,
        }),
      );
      for (const extra of ['idempotencyKey', 'contentDigest', 'configurationRef', 'to', 'payload', 'error']) {
        expect(() => decodeItem({ ...shown, providerCorrelation: [{ attemptNumber: 1, [extra]: 'value' }] })).toThrow();
      }
    }),
  );
});

interface Diagnosed {
  readonly capability?: string;
  readonly nextStep?: string;
  readonly reasons: readonly string[];
}
const diagnosisShown = (intent: ReturnType<typeof intentRecord>) =>
  project(withMask, intent).pipe(
    Effect.map(({ headline }) => ({
      capability: headline.responsibleCapability,
      nextStep: headline.permittedNextStep,
      reasons: headline.reasonCodes,
    })),
  );
const unfinished: readonly (readonly [string, ReturnType<typeof intentRecord>, Diagnosed])[] = [
  [
    'waiting for its first evaluation, which a dead relay delivery also looks like',
    intentRecord(),
    { capability: 'CORE_DELIVERY', nextStep: 'INSPECT_CORE_DELIVERY', reasons: ['HANDOFF_NOT_EVALUATED'] },
  ],
  [
    'a broken provider configuration',
    intentRecord({ facts: factsOf({ attempts: [attempt('UNAVAILABLE', { reason: 'configuration' })] }) }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'REPAIR_PROVIDER_CONFIGURATION', reasons: ['configuration'] },
  ],
  [
    'no adapter composed',
    intentRecord({ facts: factsOf({ attempts: [attempt('NOT_ATTEMPTED', { reason: 'NO_ADAPTER_CONFIGURED' })] }) }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'COMPOSE_MESSAGING_ADAPTER', reasons: ['NO_ADAPTER_CONFIGURED'] },
  ],
  [
    'a refused call permit',
    intentRecord({ facts: factsOf({ attempts: [attempt('NOT_ATTEMPTED', { reason: 'CALL_NOT_AUTHORIZED' })] }) }),
    { capability: 'COMMUNICATIONS', nextStep: 'CURRENT_RECOVERY_ELIGIBILITY', reasons: ['CALL_NOT_AUTHORIZED'] },
  ],
  [
    'a proven provider refusal',
    intentRecord({ facts: factsOf({ attempts: [attempt('REJECTED', { reason: 'rate_limited' })] }) }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'CURRENT_RECOVERY_ELIGIBILITY', reasons: ['rate_limited'] },
  ],
  [
    'a reconciled non-acceptance',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('INDETERMINATE', { reason: 'timeout' })],
        observations: [observation('NON_ACCEPTANCE_PROVEN', { observed: 3 })],
      }),
    }),
    {
      capability: 'MESSAGING_ADAPTER',
      nextStep: 'CURRENT_RECOVERY_ELIGIBILITY',
      reasons: ['NON_ACCEPTANCE_PROVEN'],
    },
  ],
  [
    'a message proven malformed',
    intentRecord({ facts: factsOf({ attempts: [attempt('MESSAGE_INVALID', { reason: 'invalid_format' })] }) }),
    { capability: 'COMMUNICATIONS', nextStep: 'SOURCE_OWNER_DECIDES', reasons: ['invalid_format'] },
  ],
  [
    'a halted recovery',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('REJECTED', { reason: 'rate_limited' })],
        recoveries: [recovery({ code: 'RECOVERY_LIMIT_REACHED' })],
      }),
    }),
    { capability: 'COMMUNICATIONS', nextStep: 'SOURCE_OWNER_DECIDES', reasons: ['RECOVERY_LIMIT_REACHED'] },
  ],
  [
    'a recovery held by an owner that could not answer',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('REJECTED', { reason: 'rate_limited' })],
        recoveries: [recovery({ code: 'PRIVACY_AUTHORITY_UNAVAILABLE', outcome: 'STOPPED' })],
      }),
    }),
    { capability: 'PRIVACY', nextStep: 'CURRENT_GATES_REEVALUATION', reasons: ['PRIVACY_AUTHORITY_UNAVAILABLE'] },
  ],
  [
    'a bounce after acceptance',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('ACCEPTED')],
        observations: [observation('DELIVERY_FAILED', { failureClass: 'BOUNCED_PERMANENT', observed: 3 })],
      }),
    }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'SOURCE_OWNER_DECIDES', reasons: ['BOUNCED_PERMANENT'] },
  ],
  [
    'a provider drop, its suppression list among them',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('ACCEPTED')],
        observations: [observation('DELIVERY_FAILED', { failureClass: 'DROPPED_BY_PROVIDER', observed: 3 })],
      }),
    }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'SOURCE_OWNER_DECIDES', reasons: ['DROPPED_BY_PROVIDER'] },
  ],
  [
    // HR-35: the same drop, but the provider said its own suppression list held the address
    "a drop by the provider's suppression list after the send",
    intentRecord({
      facts: factsOf({
        attempts: [attempt('ACCEPTED')],
        observations: [
          observation('DELIVERY_FAILED', {
            dropCause: 'PROVIDER_SUPPRESSION_LIST',
            failureClass: 'DROPPED_BY_PROVIDER',
            observed: 3,
          }),
        ],
      }),
    }),
    {
      capability: 'MESSAGING_ADAPTER',
      nextStep: 'SOURCE_OWNER_DECIDES',
      reasons: ['DROPPED_BY_PROVIDER', 'PROVIDER_SUPPRESSION_LIST'],
    },
  ],
  [
    'a soft bounce the provider may still deliver',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('ACCEPTED')],
        observations: [observation('DELIVERY_FAILED', { failureClass: 'BOUNCED_TRANSIENT', observed: 3 })],
      }),
    }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'RECORD_QUALIFIED_EVIDENCE', reasons: ['BOUNCED_TRANSIENT'] },
  ],
  [
    'disputed evidence of an accepted message',
    intentRecord({
      facts: factsOf({
        attempts: [attempt('ACCEPTED')],
        conflicts: [conflict('DELIVERY_PROVEN', { observed: 4 })],
        observations: [observation('DELIVERY_PROVEN', { observed: 3 })],
      }),
    }),
    { capability: 'MESSAGING_ADAPTER', nextStep: 'RECORD_QUALIFIED_EVIDENCE', reasons: [] },
  ],
  [
    'a message the decision never made sendable',
    intentRecord({
      decisionReason: 'CZECH_REVISION_UNAVAILABLE',
      facts: factsOf({ intentStatus: 'NOT_SENT', reason: 'CZECH_REVISION_UNAVAILABLE' }),
    }),
    { capability: 'COMMUNICATIONS', nextStep: 'SOURCE_OWNER_DECIDES', reasons: ['CZECH_REVISION_UNAVAILABLE'] },
  ],
];
const stoppedBy: readonly (readonly [string, boolean, string])[] = [
  ['PRIVACY_NOT_ALLOWED', true, 'PRIVACY'],
  ['SOURCE_PROTECTED', true, 'PRIVACY'],
  ['PRIVACY_INDETERMINATE', false, 'PRIVACY'],
  ['SOURCE_EXPIRED', true, 'SOURCE_OWNER'],
  ['PROTECTED_RELEASE_UNAVAILABLE', false, 'SOURCE_OWNER'],
  ['RECIPIENT_AUTHORITY_UNAVAILABLE', false, 'RECIPIENT_OWNER'],
  ['RECIPIENT_INVALID', true, 'RECIPIENT_OWNER'],
  ['DOCUMENT_OWNER_UNAVAILABLE', false, 'DOCUMENT_OWNER'],
  ['DOCUMENT_NOT_APPROVED_FOR_TYPE', true, 'COMMUNICATIONS'],
  // the document owner approved it for another recipient: its own answer (T3-37)
  ['DOCUMENT_RECIPIENT_MISMATCH', true, 'DOCUMENT_OWNER'],
  // the source owner's release left the value out that carried the link paragraph (T3-37)
  ['DOCUMENT_LINK_SLOT_OMITTED', false, 'SOURCE_OWNER'],
  ['PROTECTED_RELEASE_INCOMPLETE', false, 'SOURCE_OWNER'],
  ['PROVIDER_SUPPRESSED', true, 'MESSAGING_ADAPTER'],
  ['TYPE_RULE_CHANGED', true, 'COMMUNICATIONS'],
];

describe('Every unfinished message names why, who owns that and the one permitted next step (#1672, #1660)', () => {
  it.effect.each(unfinished)('names them for %s', ([, intent, expected]) =>
    Effect.gen(function* named() {
      expect(yield* diagnosisShown(intent)).toEqual(expected);
    }),
  );

  it.effect.each(stoppedBy)('names the owner of the stop %s', ([code, proven, capability]) =>
    Effect.gen(function* stoppedOwner() {
      const intent = intentRecord({ facts: factsOf({ stops: [stop({ proven, reasonCodes: [code] })] }) });
      expect(yield* diagnosisShown(intent)).toEqual({
        capability,
        nextStep: proven ? 'SOURCE_OWNER_DECIDES' : 'CURRENT_GATES_REEVALUATION',
        reasons: [code],
      });
    }),
  );

  it.effect('names nothing for a message the provider accepted or delivered', () =>
    Effect.gen(function* settled() {
      for (const facts of [
        factsOf({ attempts: [attempt('ACCEPTED')] }),
        factsOf({ attempts: [attempt('ACCEPTED')], observations: [observation('DELIVERY_PROVEN', { observed: 3 })] }),
      ]) {
        const shown = encodeItem(yield* project(withMask, intentRecord({ facts })));
        expect(shown.headline).not.toHaveProperty('responsibleCapability');
        expect(shown.headline).not.toHaveProperty('permittedNextStep');
        expect(shown.headline.reasonCodes).toEqual([]);
      }
    }),
  );

  it.effect('tells a provider drop apart from a permanent bounce in the last observation of the attempt', () =>
    Effect.gen(function* failureClass() {
      const dropped = intentRecord({
        facts: factsOf({
          attempts: [attempt('ACCEPTED')],
          observations: [observation('DELIVERY_FAILED', { failureClass: 'DROPPED_BY_PROVIDER', observed: 3 })],
        }),
      });
      const item = yield* projectMessageHistoryItem(requestRecord([dropped]), dropped, {
        includeEndpointMask: false,
        includeProviderCorrelation: true,
      });
      expect(item.providerCorrelation?.[0]?.lastObservation?.failureClass).toBe('DROPPED_BY_PROVIDER');
      expect(item.providerCorrelation?.[0]?.lastObservation).not.toHaveProperty('dropCause');
    }),
  );

  it.effect("tells a drop by the provider's suppression list apart from any other drop (HR-35, #1672)", () =>
    Effect.gen(function* suppressionList() {
      const dropped = intentRecord({
        facts: factsOf({
          attempts: [attempt('ACCEPTED')],
          observations: [
            observation('DELIVERY_FAILED', {
              dropCause: 'PROVIDER_SUPPRESSION_LIST',
              failureClass: 'DROPPED_BY_PROVIDER',
              observed: 3,
            }),
          ],
        }),
      });
      const item = yield* projectMessageHistoryItem(requestRecord([dropped]), dropped, {
        includeEndpointMask: false,
        includeProviderCorrelation: true,
      });
      expect(item.providerCorrelation?.[0]?.lastObservation).toMatchObject({
        dropCause: 'PROVIDER_SUPPRESSION_LIST',
        failureClass: 'DROPPED_BY_PROVIDER',
      });
      const timeline = yield* projectTimeline(dropped);
      expect(timeline.find(({ kind }) => kind === 'PROVIDER_OBSERVED')?.reasonCodes).toEqual([
        'DROPPED_BY_PROVIDER',
        'PROVIDER_SUPPRESSION_LIST',
      ]);
    }),
  );

  it('takes the backlog filter as the published attention values only', () => {
    const decodeRequest = Schema.decodeUnknownSync(Schema.toEncoded(MessageHistoryListRequestFieldsSchema), strict);
    expect(decodeRequest({ attention: ['IN_PROGRESS', 'UNKNOWN'] })).toEqual({
      attention: ['IN_PROGRESS', 'UNKNOWN'],
    });
    expect(() => decodeRequest({ attention: [] })).toThrow();
    expect(() => decodeRequest({ attention: ['DEAD'] })).toThrow();
  });
});
