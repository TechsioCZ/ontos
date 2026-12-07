import { DateTime, Option, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { approvedMessageTypes, sourceVerdictStateKey } from '../../src/domain/catalog/approved-registry.ts';
import { decideCommunication } from '../../src/domain/catalog/decision.ts';
import { buildMessageTypeRegistry } from '../../src/domain/catalog/registry.ts';
import { sourceCurrentnessOf } from '../../src/handoff/process-intent-handoff.ts';
import { fixtureContext, fixtureRequest, recipient } from './support/catalog-fixtures.ts';
import { outcomeSummary } from './support/summaries.ts';

/**
 * #1406, #1633 against the PRODUCTION registry: only Portal Auth may request a Portal Auth purpose, and each verdict by which
 * Auth ends an issuance is its OWN closed reason in the history (not one generic "ineligible").
 */

const NOW = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
const registry = Result.getOrThrow(buildMessageTypeRegistry(approvedMessageTypes));
const AUTH = 'commerce.customer-context';
const TYPES = approvedMessageTypes.filter(({ purpose }) => purpose.includes('.portal-auth.'));
const STOPS = [
  'SOURCE_CONSUMED',
  'SOURCE_EXPIRED',
  'SOURCE_NOT_RESUMABLE',
  'SOURCE_REVOKED',
  'SOURCE_SUPERSEDED',
] as const;

describe('The three Portal Auth types in the production registry (#1406)', () => {
  it('are exactly three', () => {
    expect(TYPES).toHaveLength(3);
  });

  for (const type of TYPES) {
    const { purpose } = type;
    it(`[${purpose}] a FOREIGN source module is refused with SOURCE_NOT_AUTHORIZED_FOR_TYPE`, () => {
      const decision = Result.getOrThrow(
        decideCommunication(
          registry,
          fixtureRequest({ moduleKey: 'fixture.foreign-source', purpose }),
          fixtureContext([recipient('account-holder', 'contact-1')], { state: sourceVerdictStateKey('CURRENT') }),
        ),
      );
      expect(outcomeSummary(decision)).toMatchObject({ kind: 'NoMessage', reason: 'SOURCE_NOT_AUTHORIZED_FOR_TYPE' });
    });

    for (const reason of STOPS) {
      it(`[${purpose}] Auth's ${reason} verdict stops with that closed reason, at the decision and at the handoff`, () => {
        const decision = Result.getOrThrow(
          decideCommunication(
            registry,
            fixtureRequest({ moduleKey: AUTH, purpose }),
            fixtureContext([recipient('account-holder', 'contact-1')], { state: sourceVerdictStateKey(reason) }),
          ),
        );
        expect(outcomeSummary(decision)).toMatchObject({ kind: 'NoMessage', reason });
        expect(
          sourceCurrentnessOf(type, 1, { latestRevision: 1, state: sourceVerdictStateKey(reason) }, Option.none(), NOW),
        ).toMatchObject({ reason });
      });
    }

    it(`[${purpose}] an issuance of another account stays the generic SOURCE_STATE_INELIGIBLE`, () => {
      const decision = Result.getOrThrow(
        decideCommunication(
          registry,
          fixtureRequest({ moduleKey: AUTH, purpose }),
          fixtureContext([recipient('account-holder', 'contact-1')], {
            state: sourceVerdictStateKey('FOREIGN_RECIPIENT'),
          }),
        ),
      );
      expect(outcomeSummary(decision)).toMatchObject({ kind: 'NoMessage', reason: 'SOURCE_STATE_INELIGIBLE' });
    });
  }
});
