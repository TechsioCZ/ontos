"use client";
import { Schema } from "effect";
import { useEffect, useState } from "react";
import type { Dictionary } from "@/i18n";
import { useDictionary, useMoney } from "@/ontos/market-context";

const ReceiptSchema = Schema.Struct({
  event: Schema.String,
  eventLabel: Schema.optional(Schema.NullOr(Schema.String)),
  sentAt: Schema.NullOr(Schema.String),
  status: Schema.String,
});
type Receipt = typeof ReceiptSchema.Type;
const isReceiptEnvelope = Schema.is(
  Schema.Struct({ deliveries: Schema.Array(ReceiptSchema), enabled: Schema.Boolean }),
);
type State =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "notSent" }
  | { deliveries: readonly Receipt[]; kind: "ready" };
type EmailCopy = Dictionary["checkout"]["emails"];
const label = (labels: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(labels, key) ? labels[key] : undefined;
/** The dispatcher labels pickup orders „Připraveno k vyzvednutí“ instead of „Předáno dopravci“. */
const receiptLabel = (d: Receipt, copy: EmailCopy) =>
  d.event === "SHIPPED" && d.eventLabel === "Připraveno k vyzvednutí"
    ? copy.pickupReady
    : (label(copy.events, d.event) ?? d.event);
const formatTime = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Prague",
  }).format(new Date(iso));

export const OrderEmailStatus = ({
  email,
  orderNumber,
}: {
  email: string;
  orderNumber: string;
}) => {
  const [state, setState] = useState<State>({ kind: "loading" });
  const copy = useDictionary().checkout.emails;
  const { locale } = useMoney();
  useEffect(() => {
    let cancelled = false;
    let polls = 0;
    // A definite answer (this shop sends no order e-mails) ends polling: asking again cannot change it.
    let settled = false;
    const load = async () => {
      try {
        const response = await fetch(
          `/api/ontos/order-emails?${new URLSearchParams({ email, orderNumber }).toString()}`,
          { cache: "no-store" },
        );
        const body: unknown = response.ok ? await response.json() : null;
        if (cancelled) {
          return;
        }
        if (!isReceiptEnvelope(body)) {
          setState({ kind: "unavailable" });
        } else if (!body.enabled && body.deliveries.length === 0) {
          settled = true;
          setState({ kind: "notSent" });
        } else {
          setState({ deliveries: body.deliveries, kind: "ready" });
        }
      } catch {
        if (!cancelled) {
          setState({ kind: "unavailable" });
        }
      }
    };
    void load();
    const timer = window.setInterval(() => {
      polls += 1;
      if (settled || polls > 60) {
        window.clearInterval(timer);
        return;
      }
      void load();
    }, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [email, orderNumber]);
  return (
    <section
      aria-labelledby="order-emails-title"
      className="grid grid-cols-1 gap-2 rounded-sm border border-(--color-border-primary) p-4 text-sm"
    >
      <h2 className="font-bold" id="order-emails-title">
        {copy.title}
      </h2>
      <p className="wrap-anywhere text-(--color-fg-secondary)">{copy.recipient(email)}</p>
      {state.kind === "loading" && <p>{copy.loading}</p>}
      {state.kind === "unavailable" && <p>{copy.unavailable}</p>}
      {state.kind === "notSent" && <p>{copy.notSent}</p>}
      {state.kind === "ready" && state.deliveries.length === 0 && <p>{copy.noReceipt}</p>}
      {state.kind === "ready" && state.deliveries.length > 0 && (
        <ul className="grid gap-1">
          {state.deliveries.map((d) => (
            <li className="flex flex-wrap justify-between gap-2" key={d.event}>
              <span>{receiptLabel(d, copy)}</span>
              <strong>
                {d.status === "SENT" && d.sentAt !== null && d.sentAt !== ""
                  ? `${copy.statuses.SENT} · ${formatTime(d.sentAt, locale)}`
                  : (label(copy.statuses, d.status) ?? d.status)}
              </strong>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
