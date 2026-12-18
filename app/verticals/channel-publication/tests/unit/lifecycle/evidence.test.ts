import { DateTime } from 'effect';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import { databaseSchema } from '../../../src/database/schema.ts';

import {
  RECORD_CATEGORIES,
  RECORD_CLASSIFICATION,
  assessRetention,
  contentScopeOfCategory,
  evaluateRetention,
  isRecordCategory,
  receiptOf,
} from '../../../src/lifecycle/evidence.ts';
import { expectTagged } from '../../support/tagged.ts';

const schemaTables = Object.values(databaseSchema).map((table) => getTableConfig(table).name);
const categories = Object.keys(RECORD_CLASSIFICATION).filter(isRecordCategory);

it('classifies every record category with a purpose and the tables that hold it', () => {
  expect(categories.length).toBeGreaterThan(0);
  for (const category of categories) {
    const classification = RECORD_CLASSIFICATION[category];
    expect(classification.purpose.length, category).toBeGreaterThan(0);
    expect(classification.stored.length, category).toBeGreaterThan(0);
  }
});

const approvedRule = {
  dispositionOutcome: 'RETAIN',
  effectiveFrom: DateTime.makeUnsafe('2026-01-01T00:00:00Z'),
  ruleRef: 'rule:test',
  ruleVersion: 2,
} as const;
const handoff = ['issue-586', 'issue-587', 'issue-595'];

/** A test rule for the digests only; every other category has none or two. */
const answer = {
  _tag: 'Answered',
  scopes: RECORD_CATEGORIES.map((category) => {
    const contentScopeRef = contentScopeOfCategory(category);
    if (category === 'ARTIFACT_DIGEST') {
      return { contentScopeRef, rule: approvedRule, status: 'RULE_APPROVED' } as const;
    }
    return {
      contentScopeRef,
      status: category === 'TARGET' ? 'CONFLICTING_RULES' : 'NO_APPROVED_RULE',
    } as const;
  }),
} as const;

it('asks every classified category and no other', () => {
  expect(RECORD_CATEGORIES.toSorted()).toEqual(categories.toSorted());
});

it('names the approved rule of a category and states no period, date or deletion', () => {
  const evaluation = evaluateRetention('ARTIFACT_DIGEST', answer);
  expectTagged(evaluation, 'RetentionCovered', { category: 'ARTIFACT_DIGEST' });
  expect(evaluation).toMatchObject(approvedRule);
});

it('keeps every other answer an unresolved obligation handed to the rule owners', () => {
  const unavailable = { _tag: 'Unverifiable', reason: 'NOT_ADMITTED' } as const;
  for (const [category, source, obligation] of [
    ['REVISION', answer, 'APPLICABLE_RULE_NOT_APPROVED'],
    ['TARGET', answer, 'APPLICABLE_RULES_CONFLICT'],
    ['REVISION', unavailable, 'RULE_SOURCE_UNAVAILABLE'],
    ['REVISION', { _tag: 'Answered', scopes: [] }, 'RULE_SOURCE_UNAVAILABLE'],
    ['REVISION', { _tag: 'ControllerNotDetermined' }, 'CONTROLLER_NOT_DETERMINED'],
  ] as const) {
    expectTagged(evaluateRetention(category, source), 'RetentionUnresolved', { category, handoff, obligation });
  }
});

it('assesses every category exactly once, covered or owed', () => {
  const { covered, unresolved } = assessRetention(answer);
  expect(covered).toEqual([{ category: 'ARTIFACT_DIGEST', ...approvedRule }]);
  expect([...covered, ...unresolved].map(({ category }) => category).toSorted()).toEqual(categories.toSorted());
});

it('knows a receipt only from an acknowledgement of exactly that revision', () => {
  expect(receiptOf([], 'rev-1')).toBe('RECEIPT_UNKNOWN');
  expect(receiptOf(['rev-2'], 'rev-1')).toBe('RECEIPT_UNKNOWN');
  expect(receiptOf(['rev-2', 'rev-1'], 'rev-1')).toBe('RECEIPT_CONFIRMED');
});

it('classifies every table of the schema under exactly one category and names no table that does not exist', () => {
  const stored: readonly string[] = categories.flatMap((category) => RECORD_CLASSIFICATION[category].stored);
  expect(schemaTables).toHaveLength(26);
  expect(schemaTables.filter((table) => !stored.includes(table))).toEqual([]);
  expect(stored.filter((table) => !schemaTables.includes(table))).toEqual([]);
  expect(new Set(stored).size).toBe(stored.length);
});

it('classifies the tables most likely to hold identifiers as possibly referring to a person or an account', () => {
  const possible: readonly string[] = categories
    .filter((category) => RECORD_CLASSIFICATION[category].personalData === 'POSSIBLE_REFERENCE')
    .flatMap((category) => RECORD_CLASSIFICATION[category].stored);
  expect(possible).toEqual(
    expect.arrayContaining([
      'publication_target',
      'publication_item',
      'recipient_offer_key',
      'recipient_registration_claim',
    ]),
  );
});
