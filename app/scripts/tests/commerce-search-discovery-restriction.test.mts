import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { exerciseRefusal } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import { isolationObservations } from './support/commerce-search-discovery-isolation.spec.mts';
import { runLexical } from './support/commerce-search-discovery-lexical.spec.mts';
import { runRestriction } from './support/commerce-search-discovery-restriction.spec.mts';
import { tenants } from './support/commerce-search-discovery-tenants.spec.mts';

it.effect('requires a refused ALLOW and one unchanged Current policy fence across both replacement lanes', () =>
  Effect.gen(function* checks() {
    const projectionRevision = `${randomUUID()}:3:6:0`;
    const composition = { revision: 'a'.repeat(64) };
    const refusal = exerciseRefusal(composition.revision, projectionRevision);
    const groups = yield* refusal.run;
    const controls = yield* isolationObservations(projectionRevision, groups.configurationProof);
    const before = { ...groupFixture, ...controls, ...groups, projectionRevision };
    const input = {
      ...before,
      composition,
      lexicalProof: yield* runLexical(before),
      tenants: { ...tenants, first: { ...tenants.first, tenantId: refusal.definitionRef.tenantId } },
    };
    yield* runRestriction(input);
    for (const fault of ['allow', 'changed', 'foreign', 'stale', 'malformed', 'drift'] as const) {
      expect(yield* Effect.isFailure(runRestriction(input, fault))).toBe(true);
    }
  }),
);
