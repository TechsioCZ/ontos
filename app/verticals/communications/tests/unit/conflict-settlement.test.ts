import { Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { settlingObservationOf } from '../../src/domain/recovery/conflict-settlement.ts';
import type { ObservationKind } from '../../src/domain/history/vocabulary.ts';
import { ATTEMPT_1, ATTEMPT_2, attempt, conflict, observation } from './support/history-fixtures.ts';

/** One recorded observation with how it is known. */
const fact = (
  kind: ObservationKind,
  observed: number,
  basis: 'PROVIDER_EVENT' | 'RECONCILIATION' = 'RECONCILIATION',
  attemptId = ATTEMPT_1,
) => ({ ...observation(kind, { attemptId, observed }), basis });

/**
 * Asks which stored observation settles the conflict over `disputed`; `later` are the facts recorded after that conflict.
 */
const settling = (
  disputed: ReturnType<typeof fact>,
  later: readonly ReturnType<typeof fact>[],
  options: {
    readonly answer?: Parameters<typeof attempt>[0];
    readonly disputedToo?: ReturnType<typeof fact>;
  } = {},
) => {
  const raised = conflict(disputed.kind, { observationId: disputed.observationId, observed: 5 });
  const others =
    options.disputedToo === undefined
      ? []
      : [conflict(options.disputedToo.kind, { observationId: options.disputedToo.observationId, observed: 9 })];
  return Option.getOrUndefined(
    settlingObservationOf(
      {
        attempts: [attempt(options.answer ?? 'INDETERMINATE')],
        conflicts: [raised, ...others],
        observations: [disputed, ...later],
      },
      raised,
    ),
  );
};

describe('Only a qualified reconciliation that decides the disputed fact settles a conflict (#1654)', () => {
  it('settles a disputed non-acceptance or acceptance with a later reconciliation of the same fact', () => {
    const absent = fact('NON_ACCEPTANCE_PROVEN', 3);
    const confirmedAbsent = fact('NON_ACCEPTANCE_PROVEN', 6);
    expect(settling(absent, [confirmedAbsent])).toEqual(confirmedAbsent);
    const accepted = fact('ACCEPTANCE_PROVEN', 3, 'PROVIDER_EVENT');
    const confirmedAccepted = fact('ACCEPTANCE_PROVEN', 6);
    expect(settling(accepted, [confirmedAccepted])).toEqual(confirmedAccepted);
  });

  it('settles no disputed delivery or bounce: no reconciliation can prove either', () => {
    for (const kind of ['DELIVERY_PROVEN', 'DELIVERY_FAILED'] as const) {
      expect(settling(fact(kind, 3, 'PROVIDER_EVENT'), [fact('ACCEPTANCE_PROVEN', 6)])).toBeUndefined();
    }
  });

  it('settles nothing with the opposite proof: the evidence then contradicts itself', () => {
    expect(settling(fact('NON_ACCEPTANCE_PROVEN', 3), [fact('ACCEPTANCE_PROVEN', 6)])).toBeUndefined();
    expect(settling(fact('ACCEPTANCE_PROVEN', 3), [fact('NON_ACCEPTANCE_PROVEN', 6)])).toBeUndefined();
    // the same proof again decides nothing while another recorded fact or the answer contradicts it
    expect(
      settling(fact('ACCEPTANCE_PROVEN', 3), [fact('NON_ACCEPTANCE_PROVEN', 6), fact('ACCEPTANCE_PROVEN', 7)]),
    ).toBeUndefined();
    expect(
      settling(fact('NON_ACCEPTANCE_PROVEN', 3), [fact('NON_ACCEPTANCE_PROVEN', 6)], { answer: 'ACCEPTED' }),
    ).toBeUndefined();
  });

  it('takes only a reconciliation of the same attempt that nothing disputes', () => {
    const disputed = fact('ACCEPTANCE_PROVEN', 3);
    expect(settling(disputed, [fact('ACCEPTANCE_PROVEN', 6, 'PROVIDER_EVENT')])).toBeUndefined();
    expect(settling(disputed, [fact('ACCEPTANCE_PROVEN', 6, 'RECONCILIATION', ATTEMPT_2)])).toBeUndefined();
    const doubted = fact('ACCEPTANCE_PROVEN', 6);
    expect(settling(disputed, [doubted], { disputedToo: doubted })).toBeUndefined();
    const sound = fact('ACCEPTANCE_PROVEN', 7);
    expect(settling(disputed, [sound, doubted], { disputedToo: doubted })).toEqual(sound);
  });
});
