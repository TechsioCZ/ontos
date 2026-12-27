import { withBrowserTelemetry } from '@app/shared-contracts/browser-telemetry';
import {
  pinDocumentCompositionRevision,
  pinDocumentDeniedApps,
  pinDocumentNavigationModules,
} from '@app/shared-contracts';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { Effect, Exit, Match, Schema } from 'effect';
import { useState } from 'react';

import { SwitchLegalEntityPayloadSchema, SwitchTenantPayloadSchema } from '../../shared/browser-api.ts';
import { signOut, switchLegalEntity, switchTenant, switchToTenantContext } from '../api/auth-client.ts';
import type { SwitchLegalEntityClientError, SwitchTenantClientError } from '../api/auth-client.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { endBrowserSession } from './session-scope.ts';
import { warmDocumentGatewayAssertions } from './document-gateway-assertions.ts';
import { primeBrowserReads } from './[lang]/home-page-model.ts';
import type { AuthenticatedHomePageModel } from './[lang]/home-page-model.ts';
import { useHydrated } from './use-hydrated.ts';

const authenticationRequired = 'authentication-required' as const;
const SwitchFailureStateSchema = Schema.Literals([authenticationRequired, 'failed']);
type SwitchFailureState = typeof SwitchFailureStateSchema.Type;

const tenantSwitchFailureState = (error: SwitchTenantClientError): SwitchFailureState =>
  Match.value(error).pipe(
    Match.tag('TenantAuthenticationRequiredProblem', () => authenticationRequired),
    Match.tag(
      'HttpClientError',
      'SchemaError',
      'TenantAccessForbiddenProblem',
      'TenantCapabilityUnavailableProblem',
      'TenantInternalProblem',
      () => 'failed' as const,
    ),
    Match.exhaustive,
  );

const legalEntitySwitchFailureState = (error: SwitchLegalEntityClientError): SwitchFailureState =>
  Match.value(error).pipe(
    Match.tag('TenantAuthenticationRequiredProblem', () => authenticationRequired),
    Match.tag(
      'HttpClientError',
      'LegalEntityAccessForbiddenProblem',
      'SchemaError',
      'TenantCapabilityUnavailableProblem',
      'TenantInternalProblem',
      () => 'failed' as const,
    ),
    Match.exhaustive,
  );

export const useShellControls = (model: AuthenticatedHomePageModel | undefined) => {
  const { language } = useModernI18n();
  const navigate = useNavigate();
  const compositionRevision = model?.compositionRevision;
  const hydrated = useHydrated();
  const browserDocument = hydrated && 'document' in globalThis ? globalThis.document : undefined;
  const reloadRequired =
    compositionRevision !== undefined &&
    browserDocument !== undefined &&
    Exit.isFailure(browserRuntime.runSyncExit(pinDocumentCompositionRevision(compositionRevision, browserDocument)));
  // Pinned during render, so routed module pages (children) see it before their first reads.
  if (browserDocument !== undefined && model?.navigation.state === 'available') {
    pinDocumentDeniedApps(model.navigation.deniedAppIds, browserDocument);
    // Remotes narrow optional cross-module reads with it instead of reading the composition again.
    if (compositionRevision !== undefined) {
      pinDocumentNavigationModules(model.navigation.moduleIds, browserDocument);
    }
  }
  // Before any browser loader runs: the server-rendered document's own Shell reads answer its first loaders.
  if (browserDocument !== undefined && model?.browserReads !== undefined) {
    browserRuntime.runSync(primeBrowserReads(model.identity, model.browserReads).pipe(Effect.ignore));
  }
  // Started during render too: every audience of the document gets its assertion in one batch that module pages join
  // (a no-op while all are fresh), before they mount and ask.
  if (browserDocument !== undefined && compositionRevision !== undefined && model?.gatewayAudiences !== undefined) {
    browserRuntime.runSync(warmDocumentGatewayAssertions(compositionRevision, model.gatewayAudiences));
  }
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const [tenantSwitchPending, setTenantSwitchPending] = useState(false);
  const [tenantSwitchFailed, setTenantSwitchFailed] = useState(false);
  const [legalEntitySwitchPending, setLegalEntitySwitchPending] = useState(false);
  const [legalEntitySwitchFailed, setLegalEntitySwitchFailed] = useState(false);

  const reload = () =>
    Effect.tryPromise(() => navigate({ reloadDocument: true, to: '.' })).pipe(Effect.timeout('10 seconds'));

  const handleLogout = () => {
    if (logoutPending) {
      return;
    }
    setLogoutPending(true);
    setLogoutFailed(false);
    void browserRuntime.runPromise(
      signOut({ locale: language }).pipe(
        withBrowserTelemetry,
        Effect.andThen(endBrowserSession),
        Effect.andThen(
          Effect.tryPromise(() => navigate({ reloadDocument: true, to: `/${language}/login` })).pipe(
            Effect.timeout('10 seconds'),
          ),
        ),
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.sync(() => {
              setLogoutFailed(true);
              return error;
            }),
          onSuccess: Effect.succeed,
        }),
        Effect.ensuring(Effect.sync(() => setLogoutPending(false))),
      ),
    );
  };

  const runSwitch = <E>(
    switching: Effect.Effect<unknown, E>,
    switchFailureState: (error: NoInfer<E>) => SwitchFailureState,
    setPending: (pending: boolean) => void,
    setFailed: (failed: boolean) => void,
  ) => {
    setPending(true);
    setFailed(false);
    void browserRuntime.runPromise(
      switching.pipe(
        withBrowserTelemetry,
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(switchFailureState(error)),
          onSuccess: () => Effect.succeed('switched' as const),
        }),
        Effect.flatMap((outcome) =>
          outcome === authenticationRequired || outcome === 'switched'
            ? endBrowserSession.pipe(Effect.andThen(reload()))
            : Effect.sync(() => setFailed(true)),
        ),
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.sync(() => {
              setFailed(true);
              return error;
            }),
          onSuccess: Effect.succeed,
        }),
        Effect.ensuring(Effect.sync(() => setPending(false))),
      ),
    );
  };

  const handleLegalEntityChange = (legalEntityId: string) => {
    if (model === undefined || legalEntitySwitchPending || legalEntityId === model.selectedLegalEntityId) {
      return;
    }
    runSwitch(
      Schema.decodeEffect(SwitchLegalEntityPayloadSchema)({
        legalEntityId,
      }).pipe(Effect.flatMap((payload) => switchLegalEntity(payload, { locale: language }))),
      legalEntitySwitchFailureState,
      setLegalEntitySwitchPending,
      setLegalEntitySwitchFailed,
    );
  };

  const handleTenantChange = (tenantId: string) => {
    if (model === undefined || tenantSwitchPending || tenantId.length === 0 || tenantId === model.identity.tenantId) {
      return;
    }
    runSwitch(
      Schema.decodeEffect(SwitchTenantPayloadSchema)({ tenantId }).pipe(
        Effect.flatMap((payload) => switchTenant(payload, { locale: language })),
      ),
      tenantSwitchFailureState,
      setTenantSwitchPending,
      setTenantSwitchFailed,
    );
  };

  return {
    handleLegalEntityChange,
    handleLogout,
    handleSearch: (query: string) => {
      void navigate({
        to: `/${language}/search?q=${encodeURIComponent(query)}`,
      });
    },
    handleTenantChange,
    handleTenantContextChange: () => {
      if (model === undefined || legalEntitySwitchPending || model.contextState === 'tenant_authenticated') {
        return;
      }
      runSwitch(
        switchToTenantContext({ locale: language }),
        tenantSwitchFailureState,
        setLegalEntitySwitchPending,
        setLegalEntitySwitchFailed,
      );
    },
    legalEntitySwitchFailed,
    legalEntitySwitchPending,
    logoutFailed,
    logoutPending,
    reloadRequired,
    tenantSwitchFailed,
    tenantSwitchPending,
  };
};
