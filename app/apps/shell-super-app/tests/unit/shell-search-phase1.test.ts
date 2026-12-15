import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ResourceRefSchema,
  ShellResourceDetailResponseSchema,
  ShellResourceResponseSchema,
  ShellSearchPayloadSchema,
  ShellSearchRelevanceSchema,
  ShellSearchResponseSchema,
  SHELL_SEARCH_MAX_RESOURCE_TYPES,
} from '../../shared/browser-api.ts';

const alphaModule = 'alpha.registry';
const alphaType = 'alpha.registry.record';
const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const compositionRevision = 'a'.repeat(64);

const resourceHit = (moduleId: string, resourceType: string, resourceId: string, title: string) => ({
  ref: { moduleId, resourceId, resourceType, tenantId },
  selectedLegalEntityId: legalEntityId,
  title,
});

const decodeRelevance = (input: { readonly score?: number; readonly version?: string }) =>
  Schema.decodeUnknownResult(ShellSearchRelevanceSchema)(input);

it('accepts at most 64 requested resource types in the governed search payload', () => {
  const payload = (count: number) => ({
    compositionRevision,
    query: 'record',
    resourceTypes: Array.from({ length: count }, (_, index) => `owner.record-${index}`),
  });
  expect(SHELL_SEARCH_MAX_RESOURCE_TYPES).toBe(64);
  expect(Result.isSuccess(Schema.decodeUnknownResult(ShellSearchPayloadSchema)(payload(64)))).toBe(true);
  expect(Result.isFailure(Schema.decodeUnknownResult(ShellSearchPayloadSchema)(payload(65)))).toBe(true);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ShellSearchPayloadSchema)({ compositionRevision, query: 'record', resourceTypes: [] }),
    ),
  ).toBe(true);
});

it('keeps wire relevance versioned and bounded to an integer score between 0 and 1000', () => {
  expect(Result.isSuccess(decodeRelevance({ score: 0, version: '1' }))).toBe(true);
  expect(Result.isSuccess(decodeRelevance({ score: 1000, version: '1' }))).toBe(true);
  expect(Result.isFailure(decodeRelevance({ score: 1001, version: '1' }))).toBe(true);
  expect(Result.isFailure(decodeRelevance({ score: 5.5, version: '1' }))).toBe(true);
  expect(Result.isFailure(decodeRelevance({ score: 5, version: '2' }))).toBe(true);
  expect(Result.isFailure(decodeRelevance({ score: 5 }))).toBe(true);
});

it('preserves the existing resource detail wire union, including detail_not_supported', () => {
  const ref = Schema.decodeUnknownSync(ResourceRefSchema)({
    moduleId: alphaModule,
    resourceId: 'alpha-1',
    resourceType: alphaType,
    tenantId,
  });
  const unsupported = Schema.decodeUnknownResult(ShellResourceResponseSchema)({
    outcome: 'detail_not_supported',
    ref,
  });
  expect(Result.isSuccess(unsupported)).toBe(true);
  const rawDetail = {
    detail: { fields: [{ label: 'Stav', value: 'Aktivní' }], title: 'Alfa 1' },
    media: { enabled: false, reason: 'absent' },
    projectionLagging: false,
    ref,
    timeline: [{ occurredAt: '2026-11-03T00:00:00.000Z', summary: 'Vznik', timelineEntryId: 'entry-1' }],
  };
  expect(Result.isSuccess(Schema.decodeUnknownResult(ShellResourceDetailResponseSchema)(rawDetail))).toBe(true);
  expect(Result.isSuccess(Schema.decodeUnknownResult(ShellResourceResponseSchema)(rawDetail))).toBe(true);
  // A search response still carries the same hit variants, now with optional relevance.
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ShellSearchResponseSchema)({
        partial: false,
        results: [
          {
            ...resourceHit(alphaModule, alphaType, 'alpha-1', 'Alfa'),
            kind: 'resource',
            relevance: { score: 1, version: '1' },
          },
        ],
      }),
    ),
  ).toBe(true);
});
