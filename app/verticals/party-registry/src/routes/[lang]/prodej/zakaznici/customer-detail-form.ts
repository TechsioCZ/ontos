import { EntryTextField, FormReact, TextField, fromPayload } from '@app/core-runtime/ui/form';
import type { PayloadFormFields } from '@app/core-runtime/ui/form';
import { Effect, Option, Schema, Struct } from 'effect';
import { Atom } from 'effect/reactivity';
import { EndContactPointPayloadSchema } from '../../../../../shared/actions/end-contact-point.ts';
import { UpdatePartyPayloadSchema } from '../../../../../shared/actions/update-party.ts';
import { browserAtomRuntime } from '../../../../runtime/browser-effect-runtime.ts';

const FactsSchema = Schema.Record(Schema.String, Schema.String);
type CustomerDetailFields = PayloadFormFields<{
  readonly evidence: typeof UpdatePartyPayloadSchema.fields.provenanceSource;
  readonly facts: typeof FactsSchema;
  readonly reason: typeof EndContactPointPayloadSchema.fields.reason;
}>;
interface CustomerDetailControls {
  readonly evidence: typeof TextField;
  readonly facts: typeof EntryTextField;
  readonly reason: typeof TextField;
}

/**
 * The editable customer detail: the change basis every save records (the reason and evidence the fact Actions take)
 * and the text of every editable fact, keyed like the detail's one draft. The detail's Uložit and its one-click
 * commands send them, so the form itself is never submitted.
 */
export const customerDetailForm: FormReact.BuiltForm<
  CustomerDetailFields,
  never,
  void,
  never,
  void,
  CustomerDetailControls
> = FormReact.make(
  fromPayload(EndContactPointPayloadSchema.mapFields(Struct.pick(['reason'])))
    .addField('evidence', UpdatePartyPayloadSchema.fields.provenanceSource)
    .addField('facts', FactsSchema),
  {
    fields: { evidence: TextField, facts: EntryTextField, reason: TextField },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

/** A detail opens with no change basis; its facts come from the record. */
export const emptyCustomerDetailValues = { evidence: '', facts: {}, reason: '' };

/** The change basis typed in the detail: the evidence and reason every save and one-click command records. */
export const customerDetailBasis: Atom.Atom<{ readonly evidence: string; readonly reason: string }> =
  customerDetailForm.values.pipe(
    Atom.map(
      Option.match({
        onNone: () => emptyCustomerDetailValues,
        onSome: ({ evidence, reason }) => ({ evidence, reason }),
      }),
    ),
  );
