import { withBrowserTelemetry } from '@app/shared-contracts/browser-telemetry';
import { Effect, Option } from 'effect';
import { useRef, useState } from 'react';

import { createAccessAdministrationIdempotencyKey } from '../../../api/auth-client.ts';
import { browserRuntime } from '../../../runtime/browser-effect-runtime.ts';
import { useHydrated } from '../../use-hydrated.ts';
import { ChangesClientFailure, changesFailureNotice } from './changes-client.ts';
import type { ChangesClient, ChangesListView } from './changes-client.ts';
import { canConfirmPreview, canPreviewDecision, previewMatchesSelection } from './changes-model.ts';
import type {
  ChangeDecision,
  ChangePreviewView,
  ChangeReceiptView,
  ChangeRoleChoice,
  ChangesNotice,
  UnconfirmedDecisionView,
} from './changes-model.ts';
import { forgetUnconfirmed, keepUnconfirmed, readUnconfirmed } from './changes-unconfirmed-store.ts';
import type { ChangesScope, KeptDecision } from './changes-unconfirmed-store.ts';
import { ChangesView } from './changes-view.tsx';

type SentDecision = KeptDecision & UnconfirmedDecisionView;

const refusesAccess = (notice: ChangesNotice) => notice === 'unauthenticated' || notice === 'forbidden';

export const ChangesFeature = ({
  client,
  initial,
  initialNotice,
  scope,
}: {
  readonly client: ChangesClient;
  readonly initial: ChangesListView;
  readonly initialNotice: ChangesNotice | null;
  /** Who is deciding; a kept decision is restored only for this exact scope. */
  readonly scope: ChangesScope;
}) => {
  const [list, setList] = useState(initial);
  const [selectionKey, setSelectionKey] = useState(0);
  const [preview, setPreview] = useState<ChangePreviewView>();
  const [notice, setNotice] = useState(initialNotice);
  const [receipt, setReceipt] = useState<ChangeReceiptView>();
  const [requiresRefresh, setRequiresRefresh] = useState(initialNotice === 'stalePreview');
  const [busy, setBusy] = useState(false);
  /** A sent decision whose outcome is unknown. Only its receipt or an explicit discard ends it. */
  const [unconfirmed, setUnconfirmed] = useState<SentDecision>();
  /** No authorized read backs what is on screen, so facts stay hidden until one succeeds. */
  const [withheld, setWithheld] = useState(initialNotice !== null);
  // Storage exists only in the browser, so it is read after the server's markup has hydrated.
  const hydrated = useHydrated();
  const scopeKey = `${scope.tenantId}:${scope.principalId}`;
  const [restoredScope, setRestoredScope] = useState<string>();
  if (hydrated && restoredScope !== scopeKey) {
    setRestoredScope(scopeKey);
    setUnconfirmed(
      readUnconfirmed(scope).pipe(
        Option.map((decision) => ({ ...decision, kept: true })),
        Option.getOrUndefined,
      ),
    );
  }
  const pending = useRef(false);
  const commandKey = useRef<string | null>(null);

  const clearPreview = () => {
    setPreview(undefined);
    commandKey.current = null;
  };
  const clearSelection = () => setSelectionKey((current) => current + 1);
  const showList = (result: ChangesListView) => {
    setList(result);
    setWithheld(false);
  };
  const run = <A,>(
    operation: Effect.Effect<A, ChangesClientFailure>,
    onSuccess: (value: A) => void,
    onFailed?: (notice: ChangesNotice) => void,
  ) => {
    if (pending.current) {
      return;
    }
    pending.current = true;
    setBusy(true);
    setNotice(null);
    setReceipt(undefined);
    void browserRuntime.runPromise(
      operation.pipe(
        Effect.timeout('30 seconds'),
        withBrowserTelemetry,
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.sync(() => {
              clearPreview();
              const failureNotice = changesFailureNotice(error);
              if (failureNotice !== 'unavailable') {
                clearSelection();
              }
              setNotice(failureNotice);
              setRequiresRefresh(true);
              onFailed?.(failureNotice);
              if (refusesAccess(failureNotice)) {
                setList({ items: [], nextCursor: null });
                setWithheld(true);
              }
            }),
          onSuccess: (value) => Effect.sync(() => onSuccess(value)),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            pending.current = false;
            setBusy(false);
          }),
        ),
      ),
    );
  };
  const refresh = () => {
    if (pending.current) {
      return;
    }
    clearPreview();
    clearSelection();
    run(client.list(), (result) => {
      showList(result);
      // Again now that the items are here: the form takes its default roles only when it mounts.
      clearSelection();
      setRequiresRefresh(false);
    });
  };
  const requestPreview = (
    ids: readonly string[],
    decision: ChangeDecision,
    roleChoices: readonly ChangeRoleChoice[] = [],
  ) => {
    if (pending.current || requiresRefresh || unconfirmed !== undefined) {
      return;
    }
    const selection = new Set(ids);
    const selected = list.items.filter((item) => selection.has(item.id));
    clearPreview();
    if (selected.length !== ids.length || !canPreviewDecision(selected, decision)) {
      return;
    }
    run(
      client.preview(selected, decision, roleChoices).pipe(
        Effect.flatMap((result) =>
          createAccessAdministrationIdempotencyKey().pipe(
            Effect.map((key) => ({ key, result })),
            Effect.mapError((cause) => new ChangesClientFailure({ cause, reason: 'unavailable' })),
          ),
        ),
      ),
      ({ key, result }) => {
        if (!previewMatchesSelection(result, selected, decision)) {
          setNotice('stalePreview');
          return;
        }
        commandKey.current = key;
        setPreview(result);
      },
    );
  };
  const send = (sent: KeptDecision & Pick<SentDecision, 'facts'>) => {
    const resending = unconfirmed !== undefined;
    let kept = false;
    let recorded = false;
    run(
      // Kept before it is sent: leaving the page while it is in flight must not lose it either.
      Effect.sync(() => {
        kept = keepUnconfirmed(scope, sent);
      }).pipe(
        Effect.andThen(client.decide(sent.request, sent.idempotencyKey)),
        Effect.tap((result) =>
          Effect.sync(() => {
            recorded = true;
            forgetUnconfirmed(scope, sent.idempotencyKey);
            setUnconfirmed(undefined);
            setReceipt(result);
          }),
        ),
        Effect.andThen(() => client.list()),
      ),
      (result) => {
        showList(result);
        clearSelection();
        setRequiresRefresh(false);
        setNotice('saved');
      },
      (failureNotice) => {
        if (recorded) {
          setNotice('savedNotReloaded');
          return;
        }
        // A refusal proves nothing was written; a lost or unavailable reply proves neither outcome.
        if (failureNotice === 'unavailable') {
          setUnconfirmed({ ...sent, kept });
        } else if (!resending) {
          forgetUnconfirmed(scope, sent.idempotencyKey);
        }
      },
    );
  };
  const resend = () => {
    if (list.writeAvailability?.available === true && unconfirmed !== undefined) {
      send(unconfirmed);
    }
  };
  const confirm = (confirmedItemIds: readonly string[]) => {
    if (
      pending.current ||
      requiresRefresh ||
      list.writeAvailability?.available !== true ||
      preview === undefined ||
      commandKey.current === null ||
      !canConfirmPreview(preview, confirmedItemIds)
    ) {
      return;
    }
    const sent = { facts: preview, idempotencyKey: commandKey.current, request: preview };
    clearPreview();
    send(sent);
  };
  return (
    <ChangesView
      busy={busy}
      hasMore={list.nextCursor !== null}
      items={list.items}
      notice={notice}
      onCancel={clearPreview}
      onConfirm={confirm}
      onDiscard={() => {
        if (unconfirmed !== undefined) {
          forgetUnconfirmed(scope, unconfirmed.idempotencyKey);
          setUnconfirmed(undefined);
        }
      }}
      onLoadMore={() => {
        if (pending.current || list.nextCursor === null) {
          return;
        }
        clearPreview();
        clearSelection();
        const loaded = new Set(list.items.map((item) => item.id));
        run(client.list(list.nextCursor), (result) => {
          const additional = result.items.filter((item) => !loaded.has(item.id));
          showList({ ...result, items: [...list.items, ...additional] });
          clearSelection();
        });
      }}
      onPreview={requestPreview}
      onRefresh={refresh}
      onResend={resend}
      onSelectionChange={clearPreview}
      preview={preview}
      receipt={receipt}
      requiresRefresh={requiresRefresh}
      selection={selectionKey}
      unconfirmed={unconfirmed}
      withheld={withheld}
      writesAvailable={list.writeAvailability?.available === true}
    />
  );
};
