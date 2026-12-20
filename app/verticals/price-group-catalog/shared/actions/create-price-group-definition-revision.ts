import { Schema } from 'effect';
import { PriceGroupBusinessOriginalInvocationIdSchema } from '../domain/source-operation.ts';
import { PriceGroupSourceCorrelationSchema } from '../apis/price-group-source-associations.ts';

import {
  PriceGroupDefinitionRevisionSchema,
  ExpectedPriceGroupCurrentEvidenceSchema,
  PriceGroupCompatibilityContractSchema,
  PriceGroupDescriptionSchema,
  PriceGroupDefinitionRevisionIdSchema,
  PriceGroupEffectivePeriodSchema,
  PriceGroupInstantSchema,
  PriceGroupCodeSchema,
  PriceGroupNameSchema,
  PriceGroupPurposeSchema,
  PriceGroupReasonSchema,
} from '../domain/price-group.ts';

const compatibilityContractsSchema = Schema.Array(PriceGroupCompatibilityContractSchema).check(
  Schema.isMinLength(1),
  Schema.makeFilter((contracts) => {
    const hasDuplicate = contracts.some((candidate, index) =>
      contracts
        .slice(0, index)
        .some(({ contractId, version }) => contractId === candidate.contractId && version === candidate.version),
    );
    return hasDuplicate
      ? 'Compatibility Contract support must not contain duplicate identity/version pairs'
      : undefined;
  }),
);
const isEffectivePeriod = Schema.is(PriceGroupEffectivePeriodSchema);

export const CreatePriceGroupDefinitionRevisionPayloadSchema = Schema.Struct({
  /** Only with `SOURCE_CORRECTION`: the business code the source states now. Absent keeps the current one. */
  businessCode: Schema.optionalKey(PriceGroupCodeSchema),
  classificationPurpose: PriceGroupPurposeSchema,
  compatibilityContracts: compatibilityContractsSchema,
  description: PriceGroupDescriptionSchema,
  displayName: PriceGroupNameSchema,
  effectiveFrom: PriceGroupInstantSchema,
  // oxlint-disable-next-line effect-native/no-nullable-schema-field -- null is the stable wire sentinel for an open-ended definition period; expires: 2027-03-31.
  effectiveTo: Schema.NullOr(PriceGroupInstantSchema),
  expectedCurrent: ExpectedPriceGroupCurrentEvidenceSchema,
  reason: PriceGroupReasonSchema,
  semanticDecision: Schema.Union([
    Schema.Struct({
      comparedDefinitionRevisionId: PriceGroupDefinitionRevisionIdSchema,
      decision: Schema.Literal('SAME_MEANING'),
    }),
    Schema.Struct({ decision: Schema.Literal('MATERIAL_CHANGE') }),
    Schema.Struct({
      comparedDefinitionRevisionId: PriceGroupDefinitionRevisionIdSchema,
      decision: Schema.Literal('SOURCE_CORRECTION'),
    }),
  ]),
  sourceCorrelation: Schema.optionalKey(PriceGroupSourceCorrelationSchema),
}).check(
  Schema.makeFilter((payload) => {
    if (!isEffectivePeriod({ effectiveFrom: payload.effectiveFrom, effectiveTo: payload.effectiveTo })) {
      return 'Price Group effective period must be a non-empty half-open interval';
    }
    const { semanticDecision } = payload;
    if (semanticDecision.decision === 'SOURCE_CORRECTION') {
      if (payload.sourceCorrelation === undefined) {
        return 'A SOURCE_CORRECTION decision must carry the source correlation of the Price Group';
      }
    } else if (payload.businessCode !== undefined) {
      return 'Only a SOURCE_CORRECTION may state a business code';
    }
    return semanticDecision.decision !== 'MATERIAL_CHANGE' &&
      semanticDecision.comparedDefinitionRevisionId !== payload.expectedCurrent.definitionRevisionId
      ? 'A continuity decision must compare the exact expected Current definition'
      : undefined;
  }),
);
export type CreatePriceGroupDefinitionRevisionPayload = typeof CreatePriceGroupDefinitionRevisionPayloadSchema.Type;

export const CreatePriceGroupDefinitionRevisionResultSchema = Schema.Struct({
  ...PriceGroupDefinitionRevisionSchema.fields,
  businessOriginalInvocationId: Schema.optionalKey(PriceGroupBusinessOriginalInvocationIdSchema),
}).check(
  Schema.makeFilter((result) =>
    Schema.is(PriceGroupDefinitionRevisionSchema)(result)
      ? undefined
      : 'The original Price Group result must retain its native invariants',
  ),
);
