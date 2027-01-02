import { FormReact, TextField, fromPayload, useAtomSet } from '@app/core-runtime/ui/form';
import type { PayloadFormFields } from '@app/core-runtime/ui/form';
import { Effect, Option, Struct } from 'effect';
import { Atom } from 'effect/reactivity';
import { DuplicateCaseResolutionPayloadSchema } from '../../../../../shared/domain/matching-contracts.ts';
import { browserAtomRuntime } from '../../../../runtime/browser-effect-runtime.ts';

type ReviewReasonFields = PayloadFormFields<Pick<typeof DuplicateCaseResolutionPayloadSchema.fields, 'reason'>>;

/**
 * The reviewer's reason for resolving a duplicate case, as the resolution Actions take it. Each resolution button
 * sends it, so the form itself is never submitted.
 */
export const reviewReasonForm: FormReact.BuiltForm<
  ReviewReasonFields,
  never,
  void,
  never,
  void,
  { readonly reason: typeof TextField }
> = FormReact.make(fromPayload(DuplicateCaseResolutionPayloadSchema.mapFields(Struct.pick(['reason']))), {
  fields: { reason: TextField },
  onSubmit: () => Effect.void,
  runtime: browserAtomRuntime,
});

/** A case opens with no reason. */
export const emptyReviewReason = { reason: '' };

/** The reason typed for the open case; none while no case is open. */
export const reviewReason: Atom.Atom<string> = reviewReasonForm.values.pipe(
  Atom.map(Option.match({ onNone: () => emptyReviewReason.reason, onSome: (values) => values.reason })),
);

/** Clears the reason typed for the open case, for the next case. */
export const useClearReviewReason = (): (() => void) => {
  const setValues = useAtomSet(reviewReasonForm.setValues);
  return () => setValues(emptyReviewReason);
};
