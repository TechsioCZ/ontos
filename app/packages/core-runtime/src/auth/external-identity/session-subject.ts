import { readScopedAdmittedWorkload } from '../../access/enforcement/workload-admission.ts';
import { Context, Effect, Schema } from 'effect';
import type { TrustedPrincipalContext } from '../../actions/principal-context.ts';
import { defineSystemModuleEntrypoint } from '../../modules/module-entrypoint.ts';
import { defineRead } from '../../reads/definition.ts';
import {
  ExternalAuthenticationSubjectSchema,
  ExternalIdentityError,
  ResolveExternalSubjectResultSchema,
} from '../external-identity-contracts.ts';
import type { ExternalAuthenticationSubject } from '../external-identity-contracts.ts';
import { externalIdentityFailure } from './errors.ts';
import type { ExternalIdentityFailure } from './errors.ts';
import { resolveAdmittedSessionSubject } from './repository.ts';
import type { ExternalIdentityAdmissionContext } from './repository.ts';
import type { AuthenticationNamespaceRegistryService } from './verifier.ts';

export interface SessionSubjectVerification {
  readonly principal: TrustedPrincipalContext;
  readonly sessionRef: string;
  readonly subject: ExternalAuthenticationSubject;
  readonly tenantId: string;
}
export interface SessionSubjectVerifierService {
  readonly registry: AuthenticationNamespaceRegistryService;
  readonly verify: (
    input: SessionSubjectVerification,
  ) => Effect.Effect<ExternalIdentityAdmissionContext, ExternalIdentityFailure>;
}
export class SessionSubjectVerifier extends Context.Service<SessionSubjectVerifier, SessionSubjectVerifierService>()(
  '@app/core-runtime/auth/external-identity/session-subject/SessionSubjectVerifier',
) {}

const inputSchema = Schema.Struct({
  ...ExternalAuthenticationSubjectSchema.fields,
  sessionRef: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(500)),
});
const readKey = 'core.identity.resolve-session-subject';
interface Services {
  readonly resolve: (
    input: typeof inputSchema.Type,
  ) => Effect.Effect<typeof ResolveExternalSubjectResultSchema.Type, ExternalIdentityFailure>;
}

export interface SessionSubjectReceiver {
  readonly principal: TrustedPrincipalContext;
  readonly verifier: SessionSubjectVerifierService;
}

export const resolveSessionSubjectRead = defineRead<
  typeof inputSchema,
  typeof ResolveExternalSubjectResultSchema,
  'core.identity',
  Services,
  ExternalIdentityError,
  never,
  typeof ExternalIdentityError
>(
  {
    accessKind: 'detail',
    accessWorkload: {
      reason: 'Only the session resolver may resolve the exact external subject verified for this session.',
      workloads: ['core.identity-resolver'],
    },
    domainErrorSchema: ExternalIdentityError,
    entrypoint: defineSystemModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: readKey,
      moduleKey: 'core.identity',
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: 'core.identity.resolve-session-subject.access.v1' },
    inputSchema,
    legalEntityScope: 'forbidden',
    owningModuleKey: 'core.identity',
    policies: [],
    readKey,
    resultSchema: ResolveExternalSubjectResultSchema,
    schemaVersion: '1',
  },
  (input, context) =>
    context.services.resolve(input).pipe(
      Effect.mapError(({ code }) => new ExternalIdentityError({ code })),
      Effect.map((result) => ({ evidence: { resultCount: 1 }, result })),
    ),
  (transaction, scope, _revision, _list, _shell, receiver) =>
    Effect.succeed({
      resolve: Effect.fn('SessionSubject.resolve')(function* resolve({
        sessionRef,
        ...fields
      }: typeof inputSchema.Type) {
        if (receiver?.verifier === undefined) {
          return yield* externalIdentityFailure('identity_unavailable', 'Session verification is not installed');
        }
        const { principal, verifier } = receiver;
        const selected = yield* readScopedAdmittedWorkload(transaction, scope, 'core.identity-resolver').pipe(
          Effect.mapError((cause) =>
            externalIdentityFailure('identity_unavailable', 'Session workload admission unavailable', cause),
          ),
        );
        if (
          !selected ||
          principal.authMethod !== 'api_key' ||
          principal.authenticationNamespaceId === undefined ||
          principal.impersonatedByPrincipalId !== undefined ||
          principal.tenantId !== scope.tenantId ||
          principal.principalId !== scope.principalId
        ) {
          return yield* externalIdentityFailure('identity_forbidden', 'Session resolver scope mismatch');
        }
        const subject = Object.freeze(fields);
        const { tenantId } = scope;
        const admission = yield* verifier.verify({ principal, sessionRef, subject, tenantId });
        return yield* resolveAdmittedSessionSubject(transaction, verifier.registry, {
          admission,
          sessionRef,
          subject,
          tenantId,
        });
      }),
    }),
);
