import { isCoreSearchPostgresText } from '@app/core-runtime/search/structured/contracts';
import { Schema } from 'effect';

import { ConfigurationScopeSchema } from '../../../shared/configuration/policy.ts';
import { ValidationProblemCodeSchema } from '../../../shared/configuration/validation-codes.ts';
import type { ValidationWarningCodeSchema } from '../../../shared/configuration/validation-codes.ts';

const stamp = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.makeFilter(isCoreSearchPostgresText));
export const DRAFT = 'DRAFT';
export const VALIDATED = 'VALIDATED';
export const READY = 'READY';
export const BLOCKED = 'BLOCKED';
export const ACTIVE = 'ACTIVE';
export const HISTORY = 'HISTORY';
export const BUILDING = 'BUILDING';
export const PLANNED = 'PLANNED';
export const PROFILE_GENERATION_REQUIRED = 'PROFILE_GENERATION_REQUIRED';
/** A storefront and language lacks a serving Category or Content unit of the candidate's group profile. */
export const GROUP_GENERATION_REQUIRED = 'GROUP_GENERATION_REQUIRED';

export const ReadinessAnalyzerSchema = Schema.Struct({
  id: Schema.Literals(['core.cs-conservative', 'core.fold-only']),
  version: stamp,
});
export const ReadinessLaneIdSchema = stamp.pipe(Schema.brand('ReadinessLaneId'));
export const ReadinessSliceIdSchema = stamp.pipe(Schema.brand('ReadinessSliceId'));
export const ReadinessGroupUnitIdSchema = stamp.pipe(Schema.brand('ReadinessGroupUnitId'));
export const ReadinessSliceStateSchema = Schema.Literals([ACTIVE, BUILDING, PLANNED]);
export const ReadinessBasisSchema = Schema.Struct({
  capabilitiesRevision: stamp,
  retirementRevision: stamp,
  scopes: Schema.Array(
    Schema.Struct({
      analyzer: ReadinessAnalyzerSchema,
      catalogRevision: Schema.optionalKey(stamp),
      languageTag: ConfigurationScopeSchema.fields.languageTag,
      slices: Schema.Array(
        Schema.Struct({
          /** The serving Category unit the slice points at once the candidate is active; none without the group. */
          categoryUnitId: Schema.optionalKey(ReadinessGroupUnitIdSchema),
          /** The serving Content unit the slice points at once the candidate is active; none without the group. */
          contentUnitId: Schema.optionalKey(ReadinessGroupUnitIdSchema),
          lane: Schema.optionalKey(
            Schema.Struct({
              laneId: ReadinessLaneIdSchema,
            }),
          ),
          priceMetric: Schema.optionalKey(stamp),
          profileFingerprint: Schema.optionalKey(stamp),
          sliceId: ReadinessSliceIdSchema,
          state: ReadinessSliceStateSchema,
        }),
      ),
      storefrontAppId: ConfigurationScopeSchema.fields.storefrontAppId,
    }),
  ),
});
export type ReadinessBasis = typeof ReadinessBasisSchema.Type;

export const ReadinessProblemCodeSchema = ValidationProblemCodeSchema;
export type ReadinessProblemCode = typeof ReadinessProblemCodeSchema.Type;
export type ReadinessWarningCode = typeof ValidationWarningCodeSchema.Type;
