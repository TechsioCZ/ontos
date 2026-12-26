import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { PURCHASE_CONTEXT_VERIFIER_APPS } from '../../src/services/purchase-purpose-context-production.ts';

import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * The Cart and the owners that answer about the same purchase candidate verify a
 * purchase-purpose context they were handed (E29 #1930, AD-1). That is a private-data admission: the answer states the
 * subject the context was issued to. A change to this list changes who can learn it, and needs its owner's security
 * review (ADR-0041).
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({
      callers: Schema.Array(Schema.String),
      subject: Schema.String,
      subjectWorkloads: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

const admittedFor = (caller: string) =>
  [
    ...getVerticalRuntimeActions(commerceCustomerContextRegistration),
    ...getVerticalRuntimeReads(commerceCustomerContextRegistration),
  ]
    .flatMap(({ descriptor }) =>
      Option.match(decodeActorOperation(descriptor), {
        onNone: () => [],
        onSome: ({ accessActor, entrypoint }) =>
          accessActor.callers.includes(caller)
            ? [[accessActor.subject, entrypoint.entrypointKey, ...(accessActor.subjectWorkloads ?? [])].join(' ')]
            : [],
      }),
    )
    .toSorted((left, right) => left.localeCompare(right));

const verifiesPurposeContext = (caller: string) =>
  admittedFor(caller).some((entry) =>
    entry.startsWith('identity commerce.customer-context.api.verify-purchase-purpose-context '),
  );

it('pins exactly the owners admitted to verify, in the Read and in the verifier set', () => {
  const owners = ['assortment', 'availability', 'commerce-cart', 'pricing', 'promotion', 'tax'];
  expect([...PURCHASE_CONTEXT_VERIFIER_APPS].toSorted()).toStrictEqual(owners);
  for (const caller of owners) {
    expect(verifiesPurposeContext(caller)).toBe(true);
  }
  for (const caller of ['symmy-integration', 'commerce-storefront-api', 'payment', 'commerce-order', 'privacy']) {
    expect(verifiesPurposeContext(caller)).toBe(false);
  }
});

it('admits the verifying owners to the purchase-purpose context verification and to no other operation of their own', () => {
  for (const caller of PURCHASE_CONTEXT_VERIFIER_APPS) {
    const admitted = admittedFor(caller).filter((entry) => entry.includes('purchase-purpose-context'));
    expect(admitted).toStrictEqual([
      expect.stringContaining('identity commerce.customer-context.api.verify-purchase-purpose-context '),
    ]);
    expect(admitted[0]).toBe(
      'identity commerce.customer-context.api.verify-purchase-purpose-context commerce.storefront-client',
    );
  }
});

it('never admits a verifying workload to the issuing Read', () => {
  for (const caller of PURCHASE_CONTEXT_VERIFIER_APPS) {
    expect(admittedFor(caller).some((entry) => entry.includes('issue-purchase-purpose-context'))).toBe(false);
  }
});
