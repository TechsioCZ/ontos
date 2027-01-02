"use client";

import { useReducer, useSyncExternalStore } from "react";
import { Option, Schema } from "effect";
import { identity } from "effect/Function";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { Popover } from "@techsio/ui-kit/molecules/popover";
import { confirmsNewsletterChoice, isCustomerNewsletterConsent } from "@/ontos/consent-model";
import type { CustomerNewsletterConsent } from "@/ontos/consent-model";
import { staffSessionHeaders } from "@/lib/staff-session";
import { useDictionary } from "@/ontos/market-context";

type NewsletterCopy = ReturnType<typeof useDictionary>["account"]["newsletter"];
interface ConsentState {
  consent: CustomerNewsletterConsent | null;
  error: string;
  pending: boolean;
  saved: boolean;
}
const responseSchema = Schema.Struct({
  consent: Schema.optional(Schema.Unknown),
  message: Schema.optional(Schema.String),
});
const readResponse = async (response: Response) => {
  const body: unknown = await response.json();
  const result = Option.getOrNull(Schema.decodeUnknownOption(responseSchema)(body));
  return {
    consent: isCustomerNewsletterConsent(result?.consent) ? result.consent : null,
    message: result?.message,
    ok: response.ok,
    status: response.status,
  };
};

// Each mounted form owns its authenticated data and cancellation; no preference is shared or persisted.
const createConsentStore = (copy: NewsletterCopy) => {
  let state: ConsentState = { consent: null, error: "", pending: true, saved: false };
  let request: { identity: string; requestId: string } | null = null;
  let controller: AbortController | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: ConsentState) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const load = async (signal: AbortSignal, conflict = "") => {
    try {
      const result = await readResponse(
        await fetch("/api/ontos/account/consent", { cache: "no-store", signal }),
      );
      if (signal.aborted) {
        return;
      }
      if (!result.ok || result.consent === null) {
        publish({
          ...state,
          consent: null,
          error: result.message ?? copy.unverifiable,
          pending: false,
        });
        return;
      }
      publish({ ...state, consent: result.consent, error: conflict, pending: false });
    } catch {
      if (!signal.aborted) {
        publish({
          ...state,
          consent: null,
          error: copy.unavailable,
          pending: false,
        });
      }
    }
  };
  const reload = async () => {
    if (controller === null || state.pending) {
      return;
    }
    publish({ ...state, error: "", pending: true });
    await load(controller.signal);
  };
  const choose = async (subscribed: boolean) => {
    if (state.consent === null || state.pending || controller === null) {
      return;
    }
    const { signal } = controller;
    const fields = {
      decision: subscribed ? "GRANTED" : "WITHDRAWN",
      expectedRevision: state.consent.revision,
      noticeAcknowledged: subscribed,
      noticeVersionId: state.consent.notice.noticeVersionId,
    } as const;
    const requestIdentity = JSON.stringify(fields);
    if (request?.identity !== requestIdentity) {
      request = { identity: requestIdentity, requestId: crypto.randomUUID() };
    }
    publish({ ...state, error: "", pending: true, saved: false });
    try {
      const result = await readResponse(
        await fetch("/api/ontos/account/consent", {
          body: JSON.stringify({ ...fields, requestId: request.requestId }),
          headers: { "content-type": "application/json", ...staffSessionHeaders() },
          method: "POST",
          signal,
        }),
      );
      if (signal.aborted) {
        return;
      }
      if (result.status === 409) {
        request = null;
        await load(signal, result.message ?? copy.changed);
        return;
      }
      if (
        !result.ok ||
        result.consent === null ||
        !confirmsNewsletterChoice(result.consent, fields)
      ) {
        publish({
          ...state,
          consent: null,
          error: result.message ?? copy.notConfirmed,
          pending: false,
        });
        return;
      }
      request = null;
      publish({ consent: result.consent, error: "", pending: false, saved: true });
    } catch {
      if (!signal.aborted) {
        publish({
          ...state,
          consent: null,
          error: copy.changeUnconfirmed,
          pending: false,
        });
      }
    }
  };
  return {
    choose,
    getSnapshot: () => state,
    reload,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (controller === null) {
        controller = new AbortController();
        publish({ ...state, pending: true });
        void load(controller.signal);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          controller?.abort();
          controller = null;
        }
      };
    },
  };
};

const useNewsletterConsent = (copy: NewsletterCopy) => {
  const [store] = useReducer(
    identity<ReturnType<typeof createConsentStore>>,
    copy,
    createConsentStore,
  );
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { ...snapshot, choose: store.choose, reload: store.reload };
};

/** Only an actual owner projection reveals the control; unavailable authorization never becomes a default choice. */
export const NewsletterConsentContent = () => {
  const copy = useDictionary().account.newsletter;
  const { choose, consent, error, pending, reload, saved } = useNewsletterConsent(copy);
  return (
    <>
      {consent ? (
        <>
          <FormCheckbox
            checked={consent.decision === "GRANTED"}
            disabled={pending}
            helpText={copy.helpText}
            id="account-newsletter"
            label={copy.label}
            name="newsletterConsent"
            onCheckedChange={(checked) => {
              void choose(checked);
            }}
            size="sm"
          />
          <Popover border placement="bottom-start" shadow size="md">
            <Popover.Trigger appearance="ghost" severity="secondary" size="sm">
              {copy.detailsAction}
            </Popover.Trigger>
            <Popover.Positioner>
              <Popover.Content>
                <Popover.Title>{copy.detailsTitle}</Popover.Title>
                <Popover.Description>
                  <span className="block whitespace-pre-wrap" lang={consent.notice.language}>
                    {consent.notice.wording}
                  </span>
                  <span className="mt-(--dimension-8) block text-(--sf-account-muted)">
                    {copy.acknowledgement}
                  </span>
                </Popover.Description>
                <Popover.CloseTrigger />
              </Popover.Content>
            </Popover.Positioner>
          </Popover>
          {saved && (
            <StatusText size="sm" status="success">
              {copy.saved}
            </StatusText>
          )}
        </>
      ) : (
        <p className="text-(--sf-account-muted)">{pending ? copy.loading : copy.locked}</p>
      )}
      {error && (
        <StatusText size="sm" status="error">
          {error}
        </StatusText>
      )}
      {!consent && !pending && (
        <div>
          <Button
            appearance="outline"
            onClick={() => {
              void reload();
            }}
            severity="secondary"
            size="sm"
            type="button"
          >
            {copy.reload}
          </Button>
        </div>
      )}
    </>
  );
};

export const CustomerNewsletterConsentForm = () => {
  const copy = useDictionary().account.newsletter;
  return (
    <section aria-labelledby="newsletter-consent-heading" className="sf-auth-form">
      <h2 id="newsletter-consent-heading">{copy.title}</h2>
      <NewsletterConsentContent />
    </section>
  );
};
