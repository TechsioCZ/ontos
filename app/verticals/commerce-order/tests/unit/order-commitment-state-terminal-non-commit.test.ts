import { Match, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  OrderCommitmentStateRequestSchema,
  OrderCommitmentStateResponseSchema,
  OrderTerminalNonCommitQuerySchema,
  OrderTerminalNonCommitSchema,
} from '../../shared/apis/order-commitment-state.ts';
import type { OrderTerminalNonCommit } from '../../shared/apis/order-commitment-state.ts';
import { classifyTerminalNonCommit } from '../../src/api/order-commitment-state-terminal-non-commit.ts';
import type { TerminalNonCommitFacts } from '../../src/api/order-commitment-state-terminal-non-commit.ts';

const query = Schema.decodeUnknownSync(OrderTerminalNonCommitQuerySchema)({
  attemptId: 'attempt-2202',
  purchaseCorrelationId: 'submission-2202',
});
const closing = { at: new Date('2026-12-26T10:00:00.000Z'), kind: 'CANCELLED', operationId: 'op-close', revision: 2 };
/** #2202 Guest purchase whose Attempt Order cancelled at revision 2 without an Order. */
const closedFacts: TerminalNonCommitFacts = {
  attempt: {
    attemptId: 'attempt-2202',
    orderId: null,
    revision: 2,
    status: 'CANCELLED',
    submissionId: 'submission-2202',
  },
  bundleVerified: true,
  closing: { ...closing, kind: 'CANCELLED' },
  orderOfAttempt: false,
  purchaseOrdered: false,
  purchaseSuccessor: 'NONE',
};
/** The closure reference, or the reason Order withholds closure. */
const answerOf = (answer: OrderTerminalNonCommit) =>
  Match.valueTags(answer, {
    ORDER_NOT_COMMITTED_CLOSED: ({ terminalNonCommitEvidenceRef }) => terminalNonCommitEvidenceRef,
    ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED: ({ reason }) => reason,
  });
const reasonOf = (facts: TerminalNonCommitFacts) => {
  const decision = classifyTerminalNonCommit(query, facts);
  return 'outcome' in decision ? answerOf(decision.outcome) : 'CLOSED';
};

describe('#2188 Order terminal non-commit for Payment compensation', () => {
  it('closes only a cancelled Attempt without an Order and keeps its closing record', () => {
    expect(classifyTerminalNonCommit(query, closedFacts)).toStrictEqual({ closed: closedFacts.closing });
  });

  it('never closes an Attempt that committed, is open or may still commit', () => {
    const { attempt } = closedFacts;
    expect(
      reasonOf({
        ...closedFacts,
        attempt: { ...attempt, orderId: 'order:1', status: 'COMMITTED' },
        orderOfAttempt: true,
      }),
    ).toBe('ORDER_COMMITTED');
    expect(reasonOf({ ...closedFacts, attempt: { ...attempt, status: 'READY' } })).toBe('ATTEMPT_OPEN');
    expect(reasonOf({ ...closedFacts, attempt: { ...attempt, status: 'PRECOMMIT_FAILED' } })).toBe(
      'NOT_CLOSED_AGAINST_LATE_COMMIT',
    );
  });

  it('refuses compensation while the same purchase has an Order or another open Attempt', () => {
    expect(reasonOf({ ...closedFacts, orderOfAttempt: true })).toBe('ORDER_COMMITTED');
    expect(reasonOf({ ...closedFacts, purchaseOrdered: true })).toBe('ORDER_COMMITTED');
    expect(reasonOf({ ...closedFacts, purchaseSuccessor: 'COMMITTED' })).toBe('ORDER_COMMITTED');
    expect(reasonOf({ ...closedFacts, purchaseSuccessor: 'OPEN' })).toBe('ATTEMPT_OPEN');
  });

  it('answers a foreign purchase as not found and inconsistent records as unknown, never closed', () => {
    const { attempt } = closedFacts;
    expect(reasonOf({ ...closedFacts, attempt: { ...attempt, submissionId: 'submission-other' } })).toBe(
      'ATTEMPT_NOT_FOUND',
    );
    expect(reasonOf({ ...closedFacts, attempt: { ...attempt, submissionId: null } })).toBe('ATTEMPT_NOT_FOUND');
    expect(reasonOf({ ...closedFacts, attempt: { ...attempt, attemptId: 'another-attempt' } })).toBe(
      'ATTEMPT_NOT_FOUND',
    );
    expect(reasonOf({ ...closedFacts, bundleVerified: false })).toBe('OUTCOME_UNKNOWN');
    expect(reasonOf({ ...closedFacts, attempt: { ...attempt, orderId: 'order:1' } })).toBe('OUTCOME_UNKNOWN');
    expect(reasonOf({ ...closedFacts, closing: null })).toBe('OUTCOME_UNKNOWN');
    expect(reasonOf({ ...closedFacts, closing: { ...closing, kind: 'PRECOMMIT_FAILED' } })).toBe('OUTCOME_UNKNOWN');
    expect(reasonOf({ ...closedFacts, closing: { ...closing, kind: 'CANCELLED', revision: 1 } })).toBe(
      'OUTCOME_UNKNOWN',
    );
  });

  it('round-trips the terminal question and answer through the governed Read contract', () => {
    const request = { terminalNonCommit: { attemptId: 'attempt-2202', purchaseCorrelationId: 'submission-2202' } };
    expect(Schema.decodeUnknownSync(OrderCommitmentStateRequestSchema)(request)).toStrictEqual(request);
    const closed = {
      _tag: 'ORDER_NOT_COMMITTED_CLOSED',
      attemptId: 'attempt-2202',
      closedRevision: 2,
      terminalNonCommitEvidenceRef: `order-closure:${'a'.repeat(64)}`,
    };
    const open = {
      _tag: 'ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED',
      attemptId: 'attempt-2202',
      reason: 'ATTEMPT_OPEN',
    };
    const decodeAnswer = Schema.decodeUnknownSync(Schema.toType(OrderCommitmentStateResponseSchema));
    const decodedClosed = decodeAnswer(closed);
    const decodedOpen = decodeAnswer(open);
    expect(Schema.is(OrderTerminalNonCommitSchema)(decodedClosed)).toBe(true);
    expect(Schema.is(OrderTerminalNonCommitSchema)(decodedOpen)).toBe(true);
    expect(Schema.is(OrderTerminalNonCommitSchema)(decodedClosed) && answerOf(decodedClosed)).toBe(
      closed.terminalNonCommitEvidenceRef,
    );
    expect(Schema.is(OrderTerminalNonCommitSchema)(decodedOpen) && answerOf(decodedOpen)).toBe('ATTEMPT_OPEN');
  });
});
