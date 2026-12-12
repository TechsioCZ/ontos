import { Effect } from 'effect';
import { useRef, useState } from 'react';

import { createAccessAdministrationIdempotencyKey } from '../../../api/auth-client.ts';
import { browserRuntime } from '../../../runtime/browser-effect-runtime.ts';
import { ChangesClientFailure, changesFailureNotice } from './changes-client.ts';
import type { ChangesClient, ChangesListView } from './changes-client.ts';
import { canConfirmPreview, canPreviewDecision, previewMatchesSelection } from './changes-model.ts';
import type {
  ChangeDecision,
  ChangePreviewView,
  ChangeReceiptView,
  ChangeRoleChoice,
  ChangesNotice,
} from './changes-model.ts';
import { ChangesView } from './changes-view.tsx';

export const ChangesFeature = ({
  client,
  initial,
  initialNotice,
}: {
  readonly client: ChangesClient;
  readonly initial: ChangesListView;
  readonly initialNotice: ChangesNotice | null;
}) => {
  const [list, setList] = useState(initial);
  const [selectionKey, setSelectionKey] = useState(0);
  const [preview, setPreview] = useState<ChangePreviewView>();
  const [notice, setNotice] = useState(initialNotice);
  const [receipt, setReceipt] = useState<ChangeReceiptView>();
  const [requiresRefresh, setRequiresRefresh] = useState(initialNotice === 'stalePreview');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const commandKey = useRef<string | null>(null);

  const clearPreview = () => {
    setPreview(undefined);
    commandKey.current = null;
  };
  const clearSelection = () => setSelectionKey((current) => current + 1);
  const run = <A,>(operation: Effect.Effect<A, ChangesClientFailure>, onSuccess: (value: A) => void) => {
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
              if (failureNotice === 'unauthenticated' || failureNotice === 'forbidden') {
                setList({ items: [], nextCursor: null });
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
      setList(result);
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
    if (pending.current || requiresRefresh) {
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
    const operation = client.decide(preview, commandKey.current);
    clearPreview();
    run(
      operation.pipe(
        Effect.tap((result) => Effect.sync(() => setReceipt(result))),
        Effect.andThen(() => client.list()),
      ),
      (result) => {
        setList(result);
        clearSelection();
        setNotice('saved');
      },
    );
  };
  return (
    <ChangesView
      busy={busy}
      hasMore={list.nextCursor !== null}
      items={list.items}
      notice={notice}
      onCancel={clearPreview}
      onConfirm={confirm}
      onLoadMore={() => {
        if (pending.current || list.nextCursor === null) {
          return;
        }
        clearPreview();
        clearSelection();
        const loaded = new Set(list.items.map((item) => item.id));
        run(client.list(list.nextCursor), (result) => {
          const additional = result.items.filter((item) => !loaded.has(item.id));
          setList({ ...result, items: [...list.items, ...additional] });
          clearSelection();
        });
      }}
      onPreview={requestPreview}
      onRefresh={refresh}
      onSelectionChange={clearPreview}
      preview={preview}
      receipt={receipt}
      requiresRefresh={requiresRefresh}
      selection={selectionKey}
      writesAvailable={list.writeAvailability?.available === true}
    />
  );
};
