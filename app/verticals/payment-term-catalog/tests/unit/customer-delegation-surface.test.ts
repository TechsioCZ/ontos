import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { paymentTermHistoryRead } from '../../src/api/payment-term-history.read.ts';
import { paymentTermSourceRecordHistoryRead } from '../../src/api/payment-term-source-record-history.read.ts';
import { paymentTermSourceStatementRead } from '../../src/api/payment-term-source-statement.read.ts';
import { paymentTermCatalogRegistration } from '../../vertical.registration.ts';

/*
 * The Shell can delegate a signed-in shop customer from Customer Context to this module (ADR-0035, amendment of
 * 8 December 2026), for the customer's own payment term preference. A delegated context
 * is addressed to the module, not to one operation, so every operation admitting `commerce-customer-context` can be
 * asked with it. An operation without `accessActor` admits no delegated call at all. `identity` asks no Permission of
 * the customer, so the one admitted read must answer nothing that belongs to a customer: it answers the Tenant's
 * Payment Term definitions. A change to this list changes what a customer can reach, and needs the security review of
 * that delegation.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({ callers: Schema.Array(Schema.String), subject: Schema.String }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits delegated Customer Context calls to the Current catalog read alone', () => {
  // The history and source Reads are served but not registered; they are named here so that none escapes the list.
  const admitted = [
    ...[
      ...getVerticalRuntimeActions(paymentTermCatalogRegistration),
      ...getVerticalRuntimeReads(paymentTermCatalogRegistration),
    ].map(({ descriptor }) => descriptor),
    paymentTermHistoryRead.descriptor,
    paymentTermSourceRecordHistoryRead.descriptor,
    paymentTermSourceStatementRead.descriptor,
  ].flatMap((descriptor) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('commerce-customer-context')
          ? [`${accessActor.subject} ${entrypoint.entrypointKey}`]
          : [],
    }),
  );
  expect(admitted).toStrictEqual(['identity payment.term-catalog.api.current-payment-terms']);
});
