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

it.effect('the receipt produces paired full and prefix checks and an exact-only id without caller secrets', () =>
  Effect.gen(function* checkProof() {
    const fixture = Option.getOrThrow(taskProof(scope, task, query, decisions));
    expect(JSON.stringify(fixture)).not.toContain('never-export');
    const proof = yield* decodeStaffProof(fixture);
    const accounts = decisions.map(({ email, key }) => ({
      email,
      key,
      legalEntityId: proof.legalEntityId,
      purpose: key,
    }));
    const { questions } = yield* staffOracle(proof, accounts, 1599, 1);
    expect(questions.length).toBe(12);
    expect(proof.records[0].visibility).toEqual({
      'finance@example.test': 'deny',
      'owner@example.test': 'allow',
      'sales@example.test': 'deny',
      'warehouse@example.test': 'deny',
    });
  }),
);

it.effect('creates a private file and never replaces an existing proof', () =>
  Effect.gen(function* privateFile() {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped()}/proof.json`;
    const fixture = Option.getOrThrow(taskProof(scope, task, query, decisions));
    yield* writeTaskProof(path, fixture);
    expect((yield* fs.stat(path)).mode % 0o1000).toBe(0o600);
    expect(yield* Effect.isFailure(writeTaskProof(path, fixture))).toBe(true);
    expect(yield* fs.readFileString(path)).toBe(JSON.stringify(fixture));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it('no proof for missing, uncertain, cross-company or all-positive access', () => {
  for (const answers of [
    decisions.slice(1),
    decisions.map((answer) => ({ ...answer, legalEntityId: scope.tenantId })),
    decisions.map((answer) => ({ ...answer, reasonCodes: ['unavailable.engine'] })),
    decisions.map((answer) => ({ ...answer, outcome: 'ALLOWED', reasonCodes: ['allow.granted'] })),
  ]) {
    expect(Option.isNone(taskProof(scope, task, query, answers))).toBe(true);
  }
  expect(Option.isNone(taskProof(scope, task, 'different', decisions))).toBe(true);
});
