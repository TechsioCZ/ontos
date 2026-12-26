import { defineScopedRoutine, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ReadServiceFactory, ScopedRoutineInvocationError } from '@app/core-runtime';
import { PricingQuotationIssuedSchema } from '@app/pricing-contracts/domain/quotation';
import type { PricingQuotationIssued } from '@app/pricing-contracts/domain/quotation';
import { Effect, Option, Schema } from 'effect';

const MODULE_KEY = 'commerce.pricing' as const;

export const findValidPricingQuotationsRoutine = defineScopedRoutine({
  name: 'find_valid_pricing_quotations_v1',
  ownerModuleKey: MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'timestamptz' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'pricing.find-valid-pricing-quotations-v1',
  schema: 'pricing',
});

const foundSchema = Schema.Struct({
  outcome: Schema.Literal('FOUND'),
  quotations: Schema.Array(PricingQuotationIssuedSchema.pipe(Schema.toCodecJson)),
});

/** The purchase subject a Quotation lookup is asked for: the one the owner of the context verified, never a claim. */
export type PurchasePurposeQuotationSubject =
  | { readonly guestSessionRef: string; readonly kind: 'GUEST' }
  | { readonly kind: 'AUTHENTICATED'; readonly subjectResourceId: string };

/** The Pricing Quotations of one verified subject that are inside their validity interval at `at`. */
export type FindValidPricingQuotations = (
  subject: PurchasePurposeQuotationSubject,
  at: Date,
) => Effect.Effect<readonly PricingQuotationIssued[], ReadHandlerUnavailable>;

type ScopedTransaction = Pick<Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0], 'invoke'>;

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The valid Pricing Quotations of the purchase subject cannot be read safely',
    }),
    'cause',
    { value: cause },
  );

/** Reads only through the owner's routine, which takes the Tenant and company of the operation's own verified scope. */
export const findValidPricingQuotationsFor =
  (transaction: ScopedTransaction): FindValidPricingQuotations =>
  (subject, at) =>
    transaction
      .invoke(findValidPricingQuotationsRoutine, [
        subject.kind,
        subject.kind === 'GUEST' ? subject.guestSessionRef : subject.subjectResourceId,
        at,
      ])
      .pipe(
        Effect.mapError((cause: ScopedRoutineInvocationError) => unavailable(cause)),
        Effect.flatMap(([row, ...rest]) => {
          const decoded =
            row !== undefined && rest.length === 0
              ? Schema.decodeUnknownOption(foundSchema)(row.payload)
              : Option.none();
          return Option.isSome(decoded) ? Effect.succeed(decoded.value.quotations) : Effect.fail(unavailable());
        }),
      );
