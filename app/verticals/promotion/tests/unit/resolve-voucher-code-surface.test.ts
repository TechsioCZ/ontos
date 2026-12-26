import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

import { promotionRegistration } from '../../vertical.registration.ts';

/*
 * The Voucher Code resolution admits private data to one new caller (ADR-0041, #1957, #894). It answers only the Commerce
 * Storefront API edge acting for the storefront client, and only after the purchase-purpose context it is given
 * verifies with Customer Context. No other caller may reach it, and the Pricing to Promotion display pair is not
 * widened: Pricing is still admitted to exactly the reviewed operations (pricing-delegation-surface.test.ts). A change to
 * this list changes who can learn whether a code is valid and needs the Promotion owner's security review.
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

it('resolves a Voucher Code only for the Storefront API edge acting for the storefront client', () => {
  const admission = getVerticalRuntimeReads(promotionRegistration).flatMap(({ descriptor }) =>
    descriptor.readKey === 'commerce.promotion.api.resolve-voucher-code'
      ? Option.match(decodeOperation(descriptor), { onNone: () => [], onSome: ({ accessActor }) => [accessActor] })
      : [],
  );
  expect(admission).toStrictEqual([
    { callers: ['commerce-storefront-api'], subject: 'identity', subjectWorkloads: ['commerce.storefront-client'] },
  ]);
});

it('admits the Storefront API edge to no other Promotion read than the Voucher code and choice confirmation', () => {
  const admitted = getVerticalRuntimeReads(promotionRegistration).flatMap(({ descriptor }) =>
    Option.match(decodeOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('commerce-storefront-api') ? [entrypoint.entrypointKey] : [],
    }),
  );
  expect(admitted.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([
    'commerce.promotion.api.confirm-voucher-choices',
    'commerce.promotion.api.resolve-voucher-code',
  ]);
});
