import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { assortmentRegistration } from '../../vertical.registration.ts';

/*
 * The Assortment PURCHASE evidence of the Cart purchase composition admits private data to three new callers
 * (ADR-0041). The issuing Read answers only the Storefront API edge acting for a verified identity, and only after the
 * purchase-purpose context it is given verifies with Customer Context; the verifying Read answers only the Cart and
 * Availability workloads and states a decision for exactly one candidate. No other caller may reach either, and neither
 * relays the customer onward. A change to this list changes who can learn a customer's eligibility and needs the
 * Assortment owner's security review.
 */
const decodeOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({
      callers: Schema.Array(Schema.String),
      subject: Schema.String,
      subjectWorkloads: Schema.Array(Schema.String),
    }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

const admission = (readKey: string) =>
  getVerticalRuntimeReads(assortmentRegistration).flatMap(({ descriptor }) =>
    descriptor.readKey === readKey
      ? Option.match(decodeOperation(descriptor), { onNone: () => [], onSome: ({ accessActor }) => [accessActor] })
      : [],
  );

it('issues PURCHASE evidence only to the Storefront API edge for a verified identity', () => {
  expect(admission('commerce.assortment.api.issue-purchase-eligibility')).toStrictEqual([
    {
      callers: ['commerce-storefront-api'],
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
  ]);
});

it('verifies PURCHASE evidence only for the Cart and Availability acting for the storefront client', () => {
  expect(admission('commerce.assortment.api.verify-purchase-evidence')).toStrictEqual([
    {
      callers: ['commerce-cart', 'availability'],
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
  ]);
});

it('admits no other Assortment read to the Cart or Availability workloads', () => {
  const admitted = getVerticalRuntimeReads(assortmentRegistration).flatMap(({ descriptor }) =>
    Option.match(decodeOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.some((caller) => caller === 'commerce-cart') ? [entrypoint.entrypointKey] : [],
    }),
  );
  expect(admitted).toStrictEqual(['commerce.assortment.api.verify-purchase-evidence']);
});
