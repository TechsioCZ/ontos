import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TaskRefSchema } from '../../verticals/work-tasks/shared/resources/task.ts';
import { decodeStaffProof, staffOracle } from '../bench/search-foundation/live-manifest.mts';
import { taskProof, witnesses, writeTaskProof } from '../search-dev-proof/task-proof.mts';

const scope = {
  legalEntityId: 'c8a287b1-ef24-49e3-ab61-74218b51c313',
  tenantId: 'acd54218-5c45-4df7-8fd1-1b19625b5120',
};
const query = 'ukolabcdefgh';
const task = {
  ref: Schema.decodeUnknownSync(TaskRefSchema)({
    moduleId: 'work.tasks',
    resourceId: 'bc1a13a2-9192-4c8b-9a5c-922171c98a0a',
    resourceType: 'work.tasks.task',
    tenantId: scope.tenantId,
  }),
  title: `Proof ${query}`,
};
const decisions = witnesses.map((key) => ({
  email: `${key}@example.test`,
  key,
  legalEntityId: scope.legalEntityId,
  outcome: key === 'owner' ? 'ALLOWED' : 'DENIED',
  reasonCodes: [key === 'owner' ? 'structural.owner' : 'deny.insufficient_grant'],
  token: 'never-export',
}));

const allowed = decisions.map((answer) => ({ ...answer, outcome: 'ALLOWED', reasonCodes: ['allow.granted'] }));
const tag = { decisions, query: 'stitekabcdefgh', tagId: '191eca12-a5d4-4d60-817e-84b6822aba41' };

it.effect('the receipt produces paired full and prefix checks and an exact-only id without caller secrets', () =>
  Effect.gen(function* checkProof() {
    const fixture = Option.getOrThrow(taskProof(scope, task, query, allowed, tag));
    expect(JSON.stringify(fixture)).not.toContain('never-export');
    const proof = yield* decodeStaffProof(fixture);
    const accounts = decisions.map(({ email, key }) => ({
      email,
      key,
      legalEntityId: proof.legalEntityId,
      purpose: key,
    }));
    const { questions } = yield* staffOracle(proof, accounts, 1599, 1);
    expect(questions.length).toBe(24);
    expect(Object.values(proof.records[0].visibility)).toEqual(['allow', 'allow', 'allow', 'allow']);
    expect(proof.records[1]?.ref).toEqual({
      moduleId: 'demo.tagging',
      resourceId: tag.tagId,
      resourceType: 'demo.tagging.tag',
    });
    expect(proof.records[1]?.terms.map((term) => term.query)).toEqual([tag.query, tag.tagId]);
    expect(proof.records[1]?.visibility).toEqual({
      'finance@example.test': 'deny',
      'owner@example.test': 'allow',
      'sales@example.test': 'deny',
      'warehouse@example.test': 'deny',
    });
  }),
);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('creates a private file and never replaces an existing proof', () =>
    Effect.gen(function* privateFile() {
      const fs = yield* FileSystem.FileSystem;
      const path = `${yield* fs.makeTempDirectoryScoped()}/proof.json`;
      const fixture = Option.getOrThrow(taskProof(scope, task, query, allowed, tag));
      yield* writeTaskProof(path, fixture);
      expect((yield* fs.stat(path)).mode % 0o1000).toBe(0o600);
      expect(yield* Effect.isFailure(writeTaskProof(path, fixture))).toBe(true);
      expect(yield* fs.readFileString(path)).toBe(JSON.stringify(fixture));
    }),
  );
});

it('no proof for missing, uncertain, cross-company or all-positive access', () => {
  for (const answers of [
    decisions.slice(1),
    decisions.map((answer) => ({ ...answer, legalEntityId: scope.tenantId })),
    decisions.map((answer) => ({ ...answer, reasonCodes: ['unavailable.engine'] })),
    allowed,
  ]) {
    expect(Option.isNone(taskProof(scope, task, query, allowed, { ...tag, decisions: answers }))).toBe(true);
  }
  expect(Option.isNone(taskProof(scope, task, 'different', allowed, tag))).toBe(true);
});

it('keeps mixed decisions per record and rejects a changed witness even with a real denial', () => {
  const mixed = decisions.map((answer) =>
    answer.key === 'sales' ? { ...answer, outcome: 'ALLOWED', reasonCodes: ['allow.granted'] } : answer,
  );
  const fixture = Option.getOrThrow(taskProof(scope, task, query, mixed, { ...tag, decisions: allowed }));
  expect(fixture.records[0].visibility['sales@example.test']).toBe('allow');
  expect(fixture.records[0].visibility['finance@example.test']).toBe('deny');
  expect(fixture.records[1].visibility['finance@example.test']).toBe('allow');
  const changed = decisions.map((answer) =>
    answer.key === 'sales' ? { ...answer, email: 'other@example.test' } : answer,
  );
  expect(Option.isNone(taskProof(scope, task, query, mixed, { ...tag, decisions: changed }))).toBe(true);
  expect(Option.isNone(taskProof(scope, task, query, mixed.slice(1), tag))).toBe(true);
});
