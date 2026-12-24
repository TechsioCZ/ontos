import {
  CustomerGroupDefinitionSourceApi,
  CustomerGroupDefinitionSourceRequestSchema,
} from '@app/commerce-customer-context/api/customer-group-definition-source';
import type { CustomerGroupDefinitionFurtherResultSchema } from '@app/commerce-customer-context/api/customer-group-definition-source';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { SymmyCustomerGroupDefinitionFactsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import type {
  SymmyCustomerGroupDefinitionFacts,
  SymmyCustomerGroupRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import { Array as EffectArray, Effect, Match, Option, Predicate, Redacted, Result, Schema } from 'effect';

import { symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  requireRouteCompany,
  requireRouteRead,
} from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';
import type { SymmyRefusedRows, SymmyRowRefusal } from './unit-rows.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;

const customerContextModule = 'commerce.customer-context';
const customerContextAudience = 'commerce-customer-context';
const customerContextApiPrefix = '/commerce-customer-context-api';
const definitionSourceRead = 'commerce.customer-context.api.customer-group-definition-source';
const unavailable = () => Effect.fail(symmyUnavailableProblem);
/** How many codes one definition read carries: the first code and Commerce's `furtherRecordIds` beside it. */
const CODES_PER_READ = 128;
/** A code another route stored may be changed through that route alone. */
const groupOfAnotherRoute: SymmyRowRefusal = { reason: 'GROUP_OF_ANOTHER_ROUTE', status: 'denied' };
const isAbsent = Predicate.isTagged('ABSENT');
type GroupAnswer = typeof CustomerGroupDefinitionFurtherResultSchema.Type;

export interface SymmyCustomerGroupFactsInput {
  readonly admission: SymmyIngressAdmission;
  readonly groups: SymmyCustomerGroupRows;
  /** The scope of the customer groups route: the source and the route authority its definitions are bound under. */
  readonly routeScope: SymmySourceReadScope;
}

/** What Commerce holds for the groups of a unit, and the groups this route may not change, each with its reason. */
export interface SymmyCustomerGroupBatchFacts {
  readonly facts: SymmyCustomerGroupDefinitionFacts;
  readonly refused: SymmyRefusedRows;
}

/**
 * What the Commerce owner holds for each group code of the route's own source: the group the code is bound to, its
 * revision, business code and meaning, and the order of the binding's last assertion. A code the source never bound
 * has no fact and becomes a create. Reading needs the route to enroll the definition source read and to be enrolled for
 * a company, since Commerce holds every group under one and an assertion without one carries no route scope (403
 * without either, before any Commerce assertion is requested); an answer about another source or tenant is never taken
 * as a fact. A code another route stored is refused alone.
 */
export const readSymmyCustomerGroupDefinitionFacts = Effect.fn('SymmyCustomerGroupBatch.definitionFacts')(
  function* definitionFacts(
    input: SymmyCustomerGroupFactsInput,
    newRequestIdentifier: RequestIdentifier,
  ): Effect.fn.Return<SymmyCustomerGroupBatchFacts, SymmyIngressProblem> {
    const { admission, groups, routeScope } = input;
    yield* requireRouteRead(routeScope, customerContextModule, definitionSourceRead);
    const legalEntityId = yield* requireRouteCompany(routeScope);
    const authority = {
      issuer: routeScope.issuerId,
      mappingRevision: routeScope.sourceMappingVersion ?? routeScope.mappingVersion,
      namespace: routeScope.sourceNamespace,
      route: {
        id: routeScope.sourceRouteId ?? routeScope.routeId,
        revision: routeScope.sourceRouteRevision ?? routeScope.routeRevision,
      },
    };
    /** What Commerce answered for one code, judged exactly as a read of that code alone is. */
    const settleCode = (code: string, answer: GroupAnswer) =>
      Match.value(answer).pipe(
        Match.tag('ABSENT', () => Effect.succeed(Result.succeed(Option.none()))),
        Match.tag('CURRENT', ({ group, source }) =>
          source.issuer === authority.issuer &&
          source.namespace === authority.namespace &&
          source.recordId === code &&
          group.groupRef.tenantId === routeScope.tenantId
            ? Effect.succeed(
                Result.succeed(
                  Option.some({
                    businessCode: group.businessCode,
                    code,
                    groupRef: group.groupRef,
                    meaningKey: group.meaningKey,
                    revision: group.revision,
                    sourceOrder: source.order,
                  }),
                ),
              )
            : unavailable(),
        ),
        Match.tag('DENIED', () => Effect.succeed(Result.fail(groupOfAnotherRoute))),
        Match.exhaustive,
      );
    const readCodes = Effect.fn('SymmyCustomerGroupBatch.readCodes')(function* readCodes(
      codes: EffectArray.NonEmptyReadonlyArray<string>,
    ): Effect.fn.Return<EffectArray.NonEmptyReadonlyArray<GroupAnswer>, SymmyIngressProblem> {
      const [code, ...further] = codes;
      const payload = { ...authority, mode: 'CURRENT', recordId: code };
      if (further.length > 0) {
        Object.assign(payload, { furtherRecordIds: further });
      }
      const request = yield* Schema.decodeUnknownEffect(CustomerGroupDefinitionSourceRequestSchema)(payload).pipe(
        Effect.catchTag('SchemaError', unavailable),
      );
      const assertion = yield* acquireSymmyReadAssertion(admission, customerContextAudience, legalEntityId);
      // The governed client of the owner's published Read contract, as the generated client builds it.
      const current = yield* makeGovernedEffectBffClient(
        {
          api: CustomerGroupDefinitionSourceApi,
          credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
          defaultApiPrefix: customerContextApiPrefix,
          requestCorrelation: yield* newRequestIdentifier,
        },
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(
        Effect.flatMap((client) => client.customerGroupDefinitionSource.execute({ payload: request })),
        Effect.mapError(mapSymmyOwnerReadProblem),
      );
      const { furtherResults = [], ...own } = yield* Match.value(current).pipe(
        Match.tag('ABSENT', 'CURRENT', (answer) => Effect.succeed(answer)),
        Match.orElse(unavailable),
      );
      // A Commerce release that does not know `furtherRecordIds` answers the first code alone: never take that for all.
      return furtherResults.length === further.length ? [own, ...furtherResults] : yield* unavailable();
    });
    /**
     * Commerce answers a further code of another route as DENIED, but forbids the whole read when that code is the
     * first, just as it does when the route itself may not read. Led by an identifier no source uses, the same read
     * tells the two apart: only a route that may not read is forbidden again.
     */
    const readLedCodes = Effect.fn('SymmyCustomerGroupBatch.readLedCodes')(function* readLedCodes(
      codes: EffectArray.NonEmptyReadonlyArray<string>,
    ) {
      const answers = yield* Effect.forEach(
        EffectArray.chunksOf(codes, CODES_PER_READ - 1),
        Effect.fn('SymmyCustomerGroupBatch.readLedChunk')(function* readLedChunk(chunk) {
          const [lead, ...asked] = yield* readCodes([yield* newRequestIdentifier, ...chunk]);
          return isAbsent(lead) ? asked : yield* unavailable();
        }),
        { concurrency: 1 },
      );
      return answers.flat();
    });
    // Commerce reads a whole set of codes in the statement of one, so they travel together: one assertion and one
    // request for as many codes as one read takes, never one per code.
    const found = yield* Effect.forEach(
      EffectArray.chunksOf(groups, CODES_PER_READ),
      Effect.fn('SymmyCustomerGroupBatch.definitionFactSet')(function* readGroups(chunk) {
        const codes = EffectArray.map<typeof chunk, string>(({ code }) => code)(chunk);
        const answers = yield* readCodes(codes).pipe(
          Effect.catchTag('GatewayForbiddenProblem', () => readLedCodes(codes)),
        );
        return yield* Effect.forEach(EffectArray.zip(codes, answers), ([code, answer]) => settleCode(code, answer), {
          concurrency: 1,
        });
      }),
      { concurrency: 4 },
    );
    const settled = found.flat();
    const facts = yield* Schema.decodeUnknownEffect(SymmyCustomerGroupDefinitionFactsSchema)(
      settled.flatMap((answer) => (Result.isSuccess(answer) ? Option.toArray(answer.success) : [])),
    ).pipe(Effect.catchTag('SchemaError', unavailable));
    return {
      facts,
      refused: new Map(
        settled.flatMap((answer, index) => (Result.isFailure(answer) ? [[index, answer.failure] as const] : [])),
      ),
    };
  },
);
