import { Schema } from 'effect';

import { IsoDateSchema, boundedText } from '../domain/text.ts';

/** Provenance exactly as supplied: publishing again neither changes a date nor invents a reviewer. */
export const attributionFields = <Source extends Schema.Constraint>(source: Source) =>
  ({
    author: Schema.optionalKey(boundedText(1000)),
    authorExperience: Schema.optionalKey(boundedText(1000)),
    factualUpdatedOn: Schema.optionalKey(IsoDateSchema),
    method: Schema.optionalKey(boundedText(1000)),
    reviewer: Schema.optionalKey(boundedText(1000)),
    sources: Schema.optionalKey(Schema.Array(source).check(Schema.isMinLength(1), Schema.isMaxLength(50))),
    testedOn: Schema.optionalKey(IsoDateSchema),
  }) as const;
