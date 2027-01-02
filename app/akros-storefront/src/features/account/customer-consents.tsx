"use client";

import { useState } from "react";
import { Option, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { useDictionary } from "@/ontos/market-context";
import { RetailConsentSchema } from "@/ontos/retail-consent-model";
import type { RetailConsent } from "@/ontos/retail-consent-model";
import { NewsletterConsentContent } from "./customer-newsletter-consent";

export type CustomerConsentsInitial =
  | { readonly consents: readonly RetailConsent[]; readonly state: "ready" }
  | { readonly state: "newsletter" }
  | { readonly state: "unavailable" };

type LoadResult =
  | { readonly consents: readonly RetailConsent[]; readonly kind: "ready" }
  | { readonly kind: "newsletter" }
  | { readonly kind: "error"; readonly message: string | null };

type ChangeResult =
  | { readonly ok: true }
  | { readonly message: string | null; readonly ok: false; readonly status: number };

const decodeConsents = Schema.decodeUnknownOption(
  Schema.Struct({
    consents: Schema.Array(RetailConsentSchema),
    message: Schema.optionalKey(Schema.String),
  }),
);
const decodeMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const fetchConsents = async (): Promise<LoadResult> => {
  try {
    const response = await fetch("/api/ontos/account/consents", {
      cache: "no-store",
      headers: marketRequestHeaders(),
    });
    if (response.status === 403) {
      await response.body?.cancel();
      return { kind: "newsletter" };
    }
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      return { kind: "error", message: Option.getOrNull(decodeMessage(body))?.message ?? null };
    }
    const raw: unknown = await response.json().catch(() => null);
    const decoded = Option.getOrNull(decodeConsents(raw));
    if (decoded === null) {
      return { kind: "error", message: null };
    }
    return { consents: decoded.consents, kind: "ready" };
  } catch {
    return { kind: "error", message: null };
  }
};

const postConsentChange = async (input: {
  readonly consentId: string;
  readonly expectedRevision: number;
  readonly noticeId?: string;
  readonly requestId: string;
  readonly state: "GIVEN" | "WITHDRAWN";
}): Promise<ChangeResult> => {
  try {
    const response = await fetch("/api/ontos/account/consents", {
      body: JSON.stringify(input),
      cache: "no-store",
      headers: { "content-type": "application/json", ...marketRequestHeaders() },
      method: "POST",
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      return {
        message: Option.getOrNull(decodeMessage(body))?.message ?? null,
        ok: false,
        status: response.status,
      };
    }
    await response.body?.cancel();
    return { ok: true };
  } catch {
    return { message: null, ok: false, status: 503 };
  }
};

const ConsentItem = ({
  consent,
  disabled,
  onChange,
}: {
  readonly consent: RetailConsent;
  readonly disabled: boolean;
  readonly onChange: (
    consent: RetailConsent,
    state: "GIVEN" | "WITHDRAWN",
    noticeId?: string,
  ) => void;
}) => {
  const copy = useDictionary().account.consents;
  const isGiven = consent.state === "GIVEN";
  const canWithdraw = consent.state === "GIVEN" || consent.state === "UNRESOLVED";
  const canGive =
    consent.channel !== undefined &&
    (consent.state === "NOT_GIVEN" || consent.state === "WITHDRAWN") &&
    consent.notice !== undefined;
  const showWithdrawButton =
    consent.channel === undefined ? canWithdraw : consent.state === "UNRESOLVED";
  const title =
    consent.channel === undefined ? consent.purposeMeaning : copy.channel[consent.channel];
  return (
    <li
      className="grid gap-(--dimension-12) rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-16)"
      data-account-consent={consent.consentId}
      data-account-consent-state={consent.state}
    >
      <div>
        <h3 className="font-bold">{title}</h3>
        {consent.channel !== undefined && (
          <p className="mt-(--dimension-8) text-(--sf-account-muted)">{consent.purposeMeaning}</p>
        )}
      </div>
      {consent.notice !== undefined && (
        <div>
          <p className="mb-(--dimension-8) font-bold">{copy.noticeLabel}</p>
          <p className="whitespace-pre-wrap" lang={consent.notice.language}>
            {consent.notice.wording}
          </p>
        </div>
      )}
      <p>{copy.state[consent.state]}</p>
      <div className="flex flex-wrap items-center gap-(--dimension-12)">
        {consent.channel !== undefined && (isGiven || canGive) && (
          <FormCheckbox
            checked={isGiven}
            disabled={disabled}
            id={`account-consent-${consent.consentId}`}
            label={copy.agreement(consent.channel)}
            onCheckedChange={(checked) => {
              if (checked) {
                if (consent.notice !== undefined) {
                  onChange(consent, "GIVEN", consent.notice.noticeId);
                }
              } else if (isGiven) {
                onChange(consent, "WITHDRAWN");
              }
            }}
            size="sm"
          />
        )}
        {showWithdrawButton && (
          <Button
            appearance="outline"
            disabled={disabled}
            onClick={() => onChange(consent, "WITHDRAWN")}
            severity="secondary"
            size="sm"
            type="button"
          >
            {copy.withdraw}
          </Button>
        )}
      </div>
    </li>
  );
};

export const CustomerConsents = ({ initial }: { readonly initial: CustomerConsentsInitial }) => {
  const copy = useDictionary().account.consents;
  const [consents, setConsents] = useState<readonly RetailConsent[] | null>(
    initial.state === "ready" ? initial.consents : null,
  );
  const [newsletter, setNewsletter] = useState(initial.state === "newsletter");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(initial.state === "unavailable" ? copy.loadFailed : "");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<string | null>(null);

  const load = async (keepError?: string) => {
    setLoading(true);
    const result = await fetchConsents();
    setLoading(false);
    if (result.kind === "ready") {
      setConsents(result.consents);
      setNewsletter(false);
      setError(keepError ?? "");
    } else if (result.kind === "newsletter") {
      setNewsletter(true);
      setError("");
    } else {
      setError(result.message ?? copy.loadFailed);
    }
  };

  const change = async (
    consent: RetailConsent,
    state: "GIVEN" | "WITHDRAWN",
    noticeId?: string,
  ) => {
    if (pending !== null) {
      return;
    }
    setPending(`${consent.consentId}:${state}`);
    setMessage("");
    setError("");
    const requestId = crypto.randomUUID();
    const input =
      noticeId === undefined
        ? {
            consentId: consent.consentId,
            expectedRevision: consent.revision,
            requestId,
            state,
          }
        : {
            consentId: consent.consentId,
            expectedRevision: consent.revision,
            noticeId,
            requestId,
            state,
          };
    const result = await postConsentChange(input);
    if (result.ok) {
      await load();
      setMessage(state === "GIVEN" ? copy.saved : copy.withdrawn);
    } else {
      const changed =
        result.status === 404 ||
        result.status === 409 ||
        result.status === 412 ||
        result.status === 422;
      if (changed) {
        await load(result.message ?? copy.changed);
      } else {
        setError(result.message ?? copy.failure);
      }
    }
    setPending(null);
  };

  const disabled = pending !== null;
  return (
    <section
      aria-labelledby="account-consents-heading"
      className="mt-(--dimension-40) max-w-(--sf-account-field-width)"
      data-account-consents
    >
      <h2 id="account-consents-heading">{copy.title}</h2>
      <p className="mt-(--dimension-8) mb-(--dimension-24) text-(--sf-account-muted)">
        {copy.description}
      </p>
      {newsletter ? (
        <NewsletterConsentContent />
      ) : (
        <>
          {message !== "" && (
            <output className="mb-(--dimension-16) block" data-account-consents-message>
              {message}
            </output>
          )}
          {error !== "" && (
            <p className="mb-(--dimension-16)" role="alert">
              {error}
            </p>
          )}
          {loading && <p>{copy.loading}</p>}
          {!loading && consents === null && (
            <Button
              appearance="outline"
              onClick={() => {
                void load();
              }}
              severity="secondary"
              size="sm"
              type="button"
            >
              {copy.retry}
            </Button>
          )}
          {!loading && consents !== null && consents.length === 0 && <p>{copy.empty}</p>}
          {!loading && consents !== null && consents.length > 0 && (
            <ul className="grid gap-(--dimension-16)" data-account-consents-list>
              {consents.map((consent) => (
                <ConsentItem
                  consent={consent}
                  disabled={disabled}
                  key={consent.consentId}
                  onChange={(item, state, noticeId) => {
                    void change(item, state, noticeId);
                  }}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
};
