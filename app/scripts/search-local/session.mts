import { Effect, Redacted, Ref, Schema } from 'effect';
import type { Cookies } from 'effect/http';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import {
  OntosSearchReadInputSchema,
  ShellAuthenticationApi,
  SwitchLegalEntityPayloadSchema,
  shellAuthenticationApiContract,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import type { OntosSearchResponse } from '../../apps/shell-super-app/shared/browser-api.ts';
import { GatewayContextRequestSchema } from '../../packages/shared-contracts/src/gateway-context.ts';
import { describeFailure, ownerRefused, payloadRefused, stepFailed } from './outcomes.mts';
import type { HarnessPhase, HarnessStepError } from './outcomes.mts';

/*
 * One signed-in staff person, exactly as the browser is: the Shell's own sign-in, the session cookie, the current
 * composition revision, and a fresh gateway context per owner audience for every owner call. The harness never mints
 * an assertion itself and never reuses one across owners.
 */

const SHELL = 'shell-super-app';

export interface StaffCredentials {
  readonly email: string;
  /** Selects this company after sign-in when the account lists records per company. */
  readonly legalEntityId?: string | undefined;
  readonly password: Redacted.Redacted;
}

export const openShellClient = (shellOrigin: string) =>
  Effect.gen(function* openClient() {
    const cookies = yield* Ref.make<readonly Cookies.Cookie[]>([]);
    return yield* HttpApiClient.make(ShellAuthenticationApi, {
      baseUrl: `${shellOrigin}${shellAuthenticationApiContract.apiPrefix}`,
      transformClient: (http) =>
        http.pipe(
          HttpClient.mapRequest(HttpClientRequest.setHeader('origin', shellOrigin)),
          HttpClient.withCookiesRef(cookies),
        ),
    });
  });

export type ShellClient = Effect.Success<ReturnType<typeof openShellClient>>;

export interface StaffSession {
  readonly client: ShellClient;
  readonly compositionRevision: string;
  readonly email: string;
  readonly principalId: string;
  readonly shellOrigin: string;
  readonly tenantId: string;
}

/** What an owner call needs: the owner's base URL, the assertion and the revision it was issued for. */
export interface OwnerCallContext {
  readonly baseUrl: string;
  readonly compositionRevision: string;
  readonly credential: Redacted.Redacted;
}

/** Decodes a harness candidate through the owner's own schema; a refused candidate is never sent. */
export const decodePayload = <T, RD, Candidate>(
  phase: HarnessPhase,
  step: string,
  owner: string,
  schema: Schema.Decoder<T, RD>,
  candidate: Candidate,
): Effect.Effect<T, HarnessStepError, RD> =>
  Schema.decodeUnknownEffect(schema)(candidate).pipe(
    Effect.mapError((issue) => payloadRefused(phase, step, owner, issue.message)),
  );

export const signInWithClient = (
  client: ShellClient,
  phase: HarnessPhase,
  shellOrigin: string,
  credentials: StaffCredentials,
) =>
  Effect.gen(function* signInStaff() {
    const step = `sign in ${credentials.email}`;
    const { identity } = yield* client.authentication
      .signIn({ payload: { email: credentials.email, password: credentials.password } })
      .pipe(Effect.mapError((error) => ownerRefused(phase, step, SHELL, describeFailure(error))));
    if (credentials.legalEntityId !== undefined) {
      const payload = yield* decodePayload(phase, step, SHELL, SwitchLegalEntityPayloadSchema, {
        legalEntityId: credentials.legalEntityId,
      });
      yield* client.legalEntities
        .switchLegalEntity({ payload })
        .pipe(Effect.mapError((error) => ownerRefused(phase, step, SHELL, describeFailure(error))));
    }
    const composition = yield* client.composition
      .shellComposition({ query: {} })
      .pipe(Effect.mapError((error) => ownerRefused(phase, step, SHELL, describeFailure(error))));
    if (composition.state !== 'available') {
      return yield* stepFailed(phase, step, 'an available Shell composition', composition.state);
    }
    return {
      client,
      compositionRevision: composition.compositionRevision,
      email: credentials.email,
      principalId: identity.principalId,
      shellOrigin,
      tenantId: identity.tenantId,
    } satisfies StaffSession;
  });

export const signIn = (phase: HarnessPhase, shellOrigin: string, credentials: StaffCredentials) =>
  openShellClient(shellOrigin).pipe(
    Effect.flatMap((client) => signInWithClient(client, phase, shellOrigin, credentials)),
  );

/** A fresh gateway context of this session for one owner audience (the owner's topology app id). */
export const ownerCallContext = (
  session: StaffSession,
  phase: HarnessPhase,
  step: string,
  audience: string,
  legalEntityId?: string,
): Effect.Effect<OwnerCallContext, HarnessStepError> =>
  Effect.gen(function* issueOwnerContext() {
    const scope = { audience, compositionRevision: session.compositionRevision };
    const payload = yield* decodePayload(
      phase,
      step,
      SHELL,
      GatewayContextRequestSchema,
      legalEntityId === undefined ? scope : { ...scope, legalEntityId },
    );
    const context = yield* session.client.gatewayContext
      .issueGatewayContext({ payload })
      .pipe(Effect.mapError((error) => ownerRefused(phase, step, SHELL, describeFailure(error))));
    return {
      baseUrl: new URL(context.apiBaseUrl, session.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      credential: Redacted.make(`Bearer ${context.token}`),
    };
  });

/** One OntOS staff search page as this session, through the Shell's governed discovery read. */
export const staffSearch = (
  session: StaffSession,
  phase: HarnessPhase,
  step: string,
  query: string,
): Effect.Effect<OntosSearchResponse, HarnessStepError> =>
  Effect.gen(function* searchAsStaff() {
    const payload = yield* decodePayload(phase, step, SHELL, OntosSearchReadInputSchema, {
      compositionRevision: session.compositionRevision,
      query,
    });
    return yield* session.client.resources
      .search({ payload })
      .pipe(Effect.mapError((error) => ownerRefused(phase, step, SHELL, describeFailure(error))));
  });
