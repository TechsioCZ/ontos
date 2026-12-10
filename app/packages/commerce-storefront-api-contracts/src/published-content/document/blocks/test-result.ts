import { Schema } from 'effect';

import { IsoDateSchema, boundedText } from '../../domain/text.ts';

/** The Tenant's own test or experience. Every part but the findings is present only when supplied. */
export const testResultFields = <Spans extends Schema.Constraint, Source extends Schema.Constraint>(
  spans: Spans,
  source: Source,
) =>
  ({
    conditions: Schema.optionalKey(boundedText(1000)),
    findings: spans,
    method: Schema.optionalKey(boundedText(1000)),
    source: Schema.optionalKey(source),
    testedOn: Schema.optionalKey(IsoDateSchema),
    type: Schema.Literal('testResult'),
  }) as const;
