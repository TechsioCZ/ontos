import { defineRead, defineSystemModuleEntrypoint, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { Effect } from 'effect';

import {
  ONTOS_SEARCH_EVIDENCE_POLICY,
  OntosSearchReadInputSchema,
  OntosSearchRequestRejected,
  OntosSearchResponseSchema,
  ontosSearchReadResult,
} from './contracts.ts';
import type { OntosSearch } from './service.ts';

/*
 * The manifest of OntOS Search, the staff consumer module of the one Core Search engine (F-4): the
 * one governed discovery read the Shell host registers and runs in-process. It binds the module's
 * identity, its discovery contract (`contracts.ts`), its configuration (`configuration.ts`) and its
 * evidence policy. The host supplies only the transaction-bound services; it declares nothing of
 * its own for this read.
 *
 * Opening a hit, a complete owner read and a relationship traversal are not part of it: each is an
 * explicit governed owner operation (`governed-search/`).
 */

/** The services of one governed discovery: the module and the read's post-wait trusted operation time. */
export interface OntosSearchReadServices {
  /** The trusted time the governed read decided at; every access decision of the discovery uses it. */
  readonly now: Date;
  readonly search: OntosSearch;
}

/** The Shell entrypoint the discovery read is served under. */
export const ontosSearchEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.search',
  moduleKey: 'core.shell',
  role: 'search',
});

type OntosSearchReadArguments = readonly [serviceFactory: ReadServiceFactory<OntosSearchReadServices>];

/**
 * The governed discovery read of OntOS Search, for a host's transaction-bound service factory. A
 * refused request crosses the read boundary as itself; an answer the module cannot give is a
 * retryable unavailable read, never an empty success.
 */
export const defineOntosSearchRead = (...[serviceFactory]: OntosSearchReadArguments) =>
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
      inputSchema: OntosSearchReadInputSchema,
      legalEntityScope: 'optional',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.search',
      resultSchema: OntosSearchResponseSchema,
      schemaVersion: '2',
    },
    ({ compositionRevision: _compositionRevision, ...request }, context) =>
      context.services.search.search({ now: context.services.now, scope: context.scope }, request).pipe(
        Effect.map(ontosSearchReadResult),
        Effect.catchTag('ShellProviderUnavailableError', () =>
          Effect.fail(
            new ReadHandlerUnavailable({
              code: 'read_handler_unavailable',
              reason: 'OntOS Search is temporarily unavailable',
            }),
          ),
        ),
      ),
    serviceFactory,
  );
