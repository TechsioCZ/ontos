import { defineRead, defineSystemModuleEntrypoint, ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { NoAccessQuestions, NoReadCalls, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Effect, Schema, Struct } from 'effect';

import {
  OntosSearchGovernedInputSchema,
  OntosSearchGovernedResultSchema,
  OntosSearchSuggestionsReadInputSchema,
} from '../../shared/browser-api.ts';
import type { OntosSearchGovernedInput } from '../../shared/browser-api.ts';
import {
  ONTOS_SEARCH_EVIDENCE_POLICY,
  OntosSearchRequestRejected,
  ontosSearchReadResult,
  ontosSearchSuggestionsReadResult,
} from './contracts.ts';
import { ontosSearchSuggestions } from './discovery.ts';
import type { OntosSearchCallerAdmission } from './discovery.ts';
import type { OntosSearchAdmissionService, OntosSearchPages } from './service.ts';

/*
 * The manifest of OntOS Search, the staff consumer module of the one Core Search engine (F-4): the
 * one governed discovery read the Shell host registers and runs in-process. It binds the module's
 * identity, its discovery contract (`contracts.ts`), its configuration (`configuration.ts`) and its
 * evidence policy. The host supplies only the transaction-bound services of the admission and the
 * module's pages; it declares nothing of its own for this read.
 *
 * The read is a `{ run }` read of two sequential phases (decision 3): the admission runs in one
 * governed transaction of the read and returns immutable admitted data; that transaction ends
 * before the one Core page runs in its own snapshot. Core then settles the read's evidence under
 * the admitted composition before it releases the answer.
 *
 * Opening a hit, a complete owner read and a relationship traversal are not part of it: each is a
 * separate governed owner operation, and `governed-search/` holds only their fail-closed
 * registries, not installed providers.
 */

/** The services of the read's governed admission transaction: the admission and its post-wait trusted time. */
export interface OntosSearchReadServices {
  readonly admission: OntosSearchAdmissionService;
  /** The trusted time the governed read decided at; every access decision of the discovery uses it. */
  readonly now: Date;
}

/**
 * Where a decided caller admission is reported, with the trusted scope it was decided in: the staff search fast path
 * keeps it for the caller's next searches while nothing it was decided from changes (`fast-path.ts`).
 */
export interface OntosSearchAdmissionSink {
  readonly admitted: (scope: OperationalScope, caller: OntosSearchCallerAdmission) => Effect.Effect<void>;
}

/** The Shell entrypoint the discovery read is served under. */
export const ontosSearchEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.search',
  moduleKey: 'core.shell',
  role: 'search',
});

const searchUnavailable = () =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'OntOS Search is temporarily unavailable',
  });

/** A typeahead request of the search bar; any other input of the read is a discovery request. */
const isTypeaheadInput = Schema.is(OntosSearchSuggestionsReadInputSchema);

type OntosSearchRunContext = Pick<
  ReadRunContext<OntosSearchReadServices, NoReadCalls, NoAccessQuestions>,
  'execution' | 'scope' | 'transaction'
>;

/**
 * One discovery or typeahead request: the admission in one governed transaction, then, after it
 * ended, at most one Core page. Both purposes take the same admission (the same module states, the
 * same batched access decision, the same authorized population); a typeahead request asks only its
 * query and answers the first suggestions without a total, a continuation or coverage reports. The
 * admission is bound to the request and the execution: the composition the caller asked under, the
 * one the admission classified the units under and the execution's own must be one revision. Any
 * other admission is unconfirmable and answers unavailable, never a short answer or a page.
 */
export const runOntosSearch = (pages: OntosSearchPages, sink: OntosSearchAdmissionSink) =>
  Effect.fn('OntosSearch.run')(
    function* run(input: OntosSearchGovernedInput, context: OntosSearchRunContext) {
      const typeahead = isTypeaheadInput(input);
      const { compositionRevision } = input;
      const request = typeahead ? { query: input.query } : Struct.omit(input, ['compositionRevision']);
      const admission = yield* context
        .transaction((services) => services.admission.prepare({ now: services.now, scope: context.scope }, request))
        .pipe(Effect.withSpan('OntosSearch.admissionTransaction'));
      if (
        admission.compositionRevision !== compositionRevision ||
        admission.compositionRevision !== context.execution.compositionRevision
      ) {
        return yield* searchUnavailable();
      }
      if (admission.caller !== undefined) {
        yield* sink.admitted(context.scope, admission.caller);
      }
      if (typeahead) {
        const suggestions =
          admission.kind === 'answered'
            ? yield* ontosSearchSuggestions(admission.response.results)
            : yield* pages.suggest(admission);
        return ontosSearchSuggestionsReadResult(suggestions);
      }
      const response = admission.kind === 'answered' ? admission.response : yield* pages.page(admission);
      return ontosSearchReadResult(response);
    },
    Effect.catchTag('ShellProviderUnavailableError', () => Effect.fail(searchUnavailable())),
  );

type OntosSearchReadArguments = readonly [
  serviceFactory: ReadServiceFactory<OntosSearchReadServices>,
  pages: OntosSearchPages,
  sink: OntosSearchAdmissionSink,
];

/**
 * The governed discovery read of OntOS Search, for a host's transaction-bound service factory and
 * the module's pages. A refused request crosses the read boundary as itself; an answer the module
 * cannot give is a retryable unavailable read, never an empty success.
 */
export const defineOntosSearchRead = (...[serviceFactory, pages, sink]: OntosSearchReadArguments) =>
  defineRead(
    {
      accessDeclaration: {
        key: 'core.shell.resources.search',
        kind: 'read',
        modes: ['run'],
        placement: { group: 'resources', level: 'extended' },
        risk: 'sensitive',
        selectors: [],
      },
      accessKind: 'search',
      domainErrorSchema: OntosSearchRequestRejected,
      entrypoint: ontosSearchEntrypoint,
      evidencePolicy: ONTOS_SEARCH_EVIDENCE_POLICY,
      inputSchema: OntosSearchGovernedInputSchema,
      legalEntityScope: 'optional',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.search',
      resultSchema: OntosSearchGovernedResultSchema,
      schemaVersion: '2',
    },
    { run: runOntosSearch(pages, sink) },
    serviceFactory,
  );
