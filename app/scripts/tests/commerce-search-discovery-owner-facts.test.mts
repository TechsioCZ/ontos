import { randomUUID } from 'node:crypto';

import { executeRequestSearchProjectionWorkWithAuthorization } from '@app/commerce-search/api/client';
import { Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { ActivatePackageDefinitionResultSchema } from '../../verticals/catalog/shared/actions/activate-package-definition.ts';
import { ConfirmGtinResultSchema } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { RequestSearchProjectionWorkResultSchema } from '../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import {
  decodeDiscoveryOwnerResponse,
  discoveryOwnerActionLayer,
  runDiscoveryOwnerAction,
} from '../integration/support/commerce-search-discovery-owner-facts.mts';

const problemType = 'about:blank';
const projectionAction = 'request-search-projection-work';
const projection = () =>
  executeRequestSearchProjectionWorkWithAuthorization(
    { kind: 'ENROLL', languageTag: 'cs-CZ', marketId: randomUUID(), storefrontAppId: 'native-shop-cz' },
    'Bearer fixture',
    randomUUID(),
    {
      baseUrl: 'https://fixture.invalid/commerce-search-api',
      compositionRevision: '0'.repeat(64),
      idempotencyKey: randomUUID(),
    },
  );
const observe = (effect = projection()) =>
  runDiscoveryOwnerAction(projectionAction, RequestSearchProjectionWorkResultSchema, effect);

describe('Discovery fixture governed Action receipts', () => {
  it.effect('recognizes owner conflicts without exposing owner details', () =>
    Effect.gen(function* conflicts() {
      for (const [action, tag] of [
        ['add-product-category-assignment', 'AddProductCategoryAssignmentActionConflictProblem'],
        ['create-rule-revision', 'CreateRuleRevisionActionConflictProblem'],
        ['replace-applicability-binding', 'ReplaceApplicabilityBindingActionConflictProblem'],
        ['change-selection', 'ChangeSelectionActionConflictProblem'],
        ['create-content', 'CreateContentActionConflictProblem'],
        ['create-variant', 'CreateVariantActionConflictProblem'],
        ['publish-revision', 'PublishRevisionActionConflictProblem'],
        ['save-revision', 'SaveRevisionActionConflictProblem'],
        ['activate-storefront-search-configuration', 'ActivateStorefrontSearchConfigurationActionConflictProblem'],
        ['save-search-configuration-draft', 'SaveSearchConfigurationDraftActionConflictProblem'],
        ['validate-search-configuration', 'ValidateSearchConfigurationActionConflictProblem'],
      ] as const) {
        const refusal = yield* decodeDiscoveryOwnerResponse(
          action,
          Response.json(
            {
              _tag: tag,
              code: 'action_request_hash_conflict',
              detail: 'private owner details',
              status: 409,
              title: 'Conflict',
              type: problemType,
            },
            { status: 409 },
          ),
          Schema.Never,
        ).pipe(Effect.flip);
        expect(refusal.message).toBe(`Discovery fixture ${action}: HTTP 409 (${tag}/action_request_hash_conflict)`);
      }
    }),
  );
  it.effect('isolates concurrent invocations of the same Action and requires an actual reply', () =>
    Effect.gen(function* isolate() {
      const receipts = [{ requestId: randomUUID() }, { requestId: randomUUID() }];
      const actual = yield* Effect.forEach(
        receipts,
        (receipt) => observe().pipe(Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(receipt))),
        { concurrency: 'unbounded' },
      );
      expect(actual).toEqual(receipts);
      const noWire = yield* runDiscoveryOwnerAction(
        projectionAction,
        RequestSearchProjectionWorkResultSchema,
        Effect.succeed(receipts[0]),
      ).pipe(Effect.flip);
      expect(noWire.message).toMatch(/transport or contract failure/u);
    }).pipe(Effect.provide(discoveryOwnerActionLayer)),
  );
  it.effect('refuses duplicate receipts, successful HTTP with excess fields, and failed generated calls', () =>
    Effect.gen(function* reject() {
      const reply = { requestId: randomUUID() };
      const duplicate = yield* observe(projection().pipe(Effect.andThen(projection()))).pipe(Effect.flip);
      expect(duplicate.message).toMatch(/transport or contract failure/u);
      const extra = yield* observe().pipe(
        Effect.provideService(FetchHttpClient.Fetch, async () => Response.json({ ...reply, secret: 'private value' })),
        Effect.flip,
      );
      expect(extra.message).toBe('Discovery fixture request-search-projection-work: HTTP 200 (invalid success body)');
      const failed = yield* runDiscoveryOwnerAction(
        projectionAction,
        RequestSearchProjectionWorkResultSchema,
        projection().pipe(Effect.andThen(Effect.fail(new Error('private cause')))),
      ).pipe(Effect.flip);
      expect(failed.message).toBe('Discovery fixture request-search-projection-work: unexpected owner receipt');
    }).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provideService(FetchHttpClient.Fetch, async () => Response.json({ requestId: randomUUID() })),
    ),
  );
  it.effect('redacts GTIN receipts and recognizes refusals only for their declaring Action', () =>
    Effect.gen(function* rejectGtin() {
      const refusal = Response.json(
        {
          _tag: 'ConfirmGtinActionConflictProblem',
          code: 'gtin_action_stale',
          detail: 'private attribution evidence',
          status: 409,
          title: 'Conflict',
          type: problemType,
        },
        { status: 409 },
      );
      const declared = yield* decodeDiscoveryOwnerResponse(
        'confirm-gtin',
        refusal.clone(),
        ConfirmGtinResultSchema,
      ).pipe(Effect.flip);
      expect(declared.message).toBe(
        'Discovery fixture confirm-gtin: HTTP 409 (ConfirmGtinActionConflictProblem/gtin_action_stale)',
      );
      const wrongOwner = yield* decodeDiscoveryOwnerResponse(
        'activate-package-definition',
        refusal,
        ActivatePackageDefinitionResultSchema,
      ).pipe(Effect.flip);
      expect(wrongOwner.message).toBe('Discovery fixture activate-package-definition: HTTP 409 (unknown problem)');
      const extra = yield* decodeDiscoveryOwnerResponse(
        'confirm-gtin',
        Response.json({ evidence: 'private', revision: 1 }),
        ConfirmGtinResultSchema,
      ).pipe(Effect.flip);
      expect(extra.message).toBe('Discovery fixture confirm-gtin: HTTP 200 (invalid success body)');
    }),
  );
  it.effect('only reveals a declared projection refusal, without private body fields', () =>
    Effect.gen(function* rejectWorkload() {
      const refusal = yield* observe().pipe(Effect.flip);
      expect(refusal.message).toBe(
        'Discovery fixture request-search-projection-work: HTTP 422 (RequestSearchProjectionWorkActionIneligibleProblem/search_projection_work_workload_required)',
      );
    }).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      Effect.provideService(FetchHttpClient.Fetch, async () =>
        Response.json(
          {
            _tag: 'RequestSearchProjectionWorkActionIneligibleProblem',
            code: 'search_projection_work_workload_required',
            detail: 'private workload information',
            status: 422,
            title: 'Ineligible',
            type: problemType,
          },
          { status: 422 },
        ),
      ),
    ),
  );
});
