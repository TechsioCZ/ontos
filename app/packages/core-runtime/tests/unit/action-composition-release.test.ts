import { makeActiveApplicationCompositionService } from '../../src/modules/active-application-composition.ts';
import { Effect, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ActionTransactionError } from '../../src/actions/errors.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionCompositionRevisionResolver } from '../../src/actions/runtime.ts';
import { defineAction } from '../../src/actions/definition.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { mutateAgentProposalsAction } from '../../src/modules/actions/mutate-agent-proposals.action.ts';
import { loadModuleOperationAdmission } from '../../src/modules/module-operation-execution.ts';
import { ModuleOperationRequirementError } from '../../src/modules/module-operation-requirement-error.ts';
import { makeApplicationCompositionSnapshotFixture } from '../../src/testing/module-contract.ts';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000004',
  authContextRef: 'better-auth-session:release-test',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
});

it.effect('never relabels an admitted gateway request after membership changes with the same receiving owner', () =>
  Effect.gen(function* rejectRelabelledRequest() {
    yield* TestClock.setTime(Date.parse('2026-10-02T16:00:00.000Z'));
    const first = yield* makeApplicationCompositionSnapshotFixture(['party-registry']);
    const replacement = yield* makeApplicationCompositionSnapshotFixture(['party-registry', 'inventory']);
    expect(first.composition.shell.deployment).toEqual(replacement.composition.shell.deployment);
    const active = yield* Ref.make(first);
    const resolve = makeActionCompositionRevisionResolver(
      active.pipe(Ref.get, makeActiveApplicationCompositionService),
      first.composition.shell.deployment,
    );
    const admitted = trustVerifiedGatewayPrincipalContext(principal, first.composition.revision);
    expect(yield* resolve(admitted)).toBe(first.composition.revision);

    yield* Ref.set(active, replacement);
    const failure = yield* resolve(admitted).pipe(Effect.flip);
    expect(Schema.is(ActionTransactionError)(failure)).toBe(true);
    expect(yield* resolve(principal)).toBe(replacement.composition.revision);
  }),
);

it.effect('rejects an old owner artifact even when a cold process observes the new approved release', () =>
  Effect.gen(function* rejectOldOwnerArtifact() {
    yield* TestClock.setTime(Date.parse('2026-10-02T16:00:00.000Z'));
    const snapshot = yield* makeApplicationCompositionSnapshotFixture(['party-registry'], 'approved-build');
    const resolve = makeActionCompositionRevisionResolver(
      makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      { appId: 'party-registry', buildMarker: 'old-build' },
    );
    const failure = yield* resolve(principal).pipe(Effect.flip);
    expect(Schema.is(ActionTransactionError)(failure)).toBe(true);
  }),
);

it.effect('admits the genuine native proposal Action through the selected Shell, never a recreated descriptor', () =>
  Effect.gen(function* admitNativeProposalAction() {
    yield* TestClock.setTime(Date.parse('2026-10-02T16:00:00.000Z'));
    const snapshot = yield* makeApplicationCompositionSnapshotFixture(['party-registry']);
    const authority = makeActiveApplicationCompositionService(Effect.succeed(snapshot));
    const admission = yield* loadModuleOperationAdmission(
      authority,
      snapshot.composition.shell.deployment,
      mutateAgentProposalsAction,
      principal,
    );
    expect(admission.revision).toBe(snapshot.composition.revision);
    const recreated = defineAction({ ...mutateAgentProposalsAction.descriptor }, () =>
      Effect.die('A recreated proposal Action must never execute'),
    );
    const failure = yield* loadModuleOperationAdmission(
      authority,
      snapshot.composition.shell.deployment,
      recreated,
      principal,
    ).pipe(Effect.flip);
    expect(Schema.is(ModuleOperationRequirementError)(failure)).toBe(true);
  }),
);
