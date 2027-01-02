"use client";
import { StorefrontOrderStatusSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import type { StorefrontOrderStatus } from "@app/merchandise-storefront-contracts/storefront-records";
import { Schema } from "effect";
import { useState, useSyncExternalStore } from "react";
import { useDictionary, useMoney } from "@/ontos/market-context";
import { OrderErpDocumentKindSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { staffSessionHeaders } from "@/lib/staff-session";
import { useBrand } from "@/brand/brand-context";
import { isOnlinePaymentDue, orderDocumentHref, showPaymentStatus } from "@/ontos/order-model";
import type { CustomerOrderDocument } from "@/ontos/order-model";
import { methodName } from "./method-name";
import { OnlinePaymentDue } from "./online-payment";
import { toptransPrice } from "./receipt-freight";

/** Polling interval of the live OntOS order status on the confirmation page. */
const LIVE_ORDER_STATUS_POLL_MS = 10_000;

interface StatusPayment {
  label: string;
  method: string;
  status: "UNPAID" | "PENDING" | "PAID" | "FAILED" | "CANCELLED";
}

/** A document of the order with a PDF to download. */
type StatusDocument = Required<Pick<CustomerOrderDocument, "file" | "kind" | "number">>;

type State =
  | { kind: "loading" }
  | {
      documents: readonly StatusDocument[];
      kind: "ready";
      payment?: StatusPayment;
      status: string | undefined;
      statusLabel: string;
      toptrans?: StorefrontOrderStatus["toptrans"];
      updatedAt: string;
    }
  | { kind: "missing" }
  | { kind: "error" };

const loadingState: State = { kind: "loading" };
const isStatusText = Schema.is(Schema.String);
const statusPaymentSchema = Schema.Struct({
  label: Schema.String,
  method: Schema.String,
  status: Schema.Literals(["UNPAID", "PENDING", "PAID", "FAILED", "CANCELLED"]),
});
const isStatusEnvelope = Schema.is(
  Schema.Struct({
    documents: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          file: Schema.Struct({ byteSize: Schema.Int, filename: Schema.String }),
          kind: OrderErpDocumentKindSchema,
          number: Schema.String,
        }),
      ),
    ),
    final: Schema.optionalKey(Schema.Unknown),
    payment: Schema.optionalKey(statusPaymentSchema),
    status: Schema.optionalKey(Schema.Unknown),
    statusLabel: Schema.String,
    toptrans: StorefrontOrderStatusSchema.fields.toptrans,
    updatedAt: Schema.String.check(
      Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
    ),
  }),
);

interface OrderStatusIdentity {
  clientRequestId: string;
  orderId: string;
}

interface OrderStatusSubscription extends OrderStatusIdentity {
  setState: (state: State) => void;
}

/** Owns one serialized polling session and its focus listener until unsubscribed. */
const subscribeOrderStatus = ({ clientRequestId, orderId, setState }: OrderStatusSubscription) => {
  let stopped = false;
  let timer: number | undefined;
  // One request at a time; a focus during an in-flight read or after a final status is a no-op.
  let busy = false;
  let final = false;
  const load = async () => {
    if (busy || final) {
      return;
    }
    busy = true;
    window.clearTimeout(timer);
    try {
      const response = await fetch("/api/ontos/order-status", {
        body: JSON.stringify({ clientRequestId, orderId }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...staffSessionHeaders() },
        method: "POST",
      });
      if (stopped) {
        return;
      }
      if (response.status === 404) {
        setState({ kind: "missing" });
      } else if (response.ok) {
        const body: unknown = await response.json();
        if (stopped) {
          return;
        }
        if (isStatusEnvelope(body)) {
          const ready: Extract<State, { kind: "ready" }> = {
            documents: (body.documents ?? []).map(({ file, kind, number }) => ({
              file: { byteSize: file.byteSize, filename: file.filename },
              kind,
              number,
            })),
            kind: "ready",
            status: isStatusText(body.status) ? body.status : undefined,
            statusLabel: body.statusLabel,
            toptrans: body.toptrans,
            updatedAt: body.updatedAt,
          };
          if (body.payment !== undefined) {
            ready.payment = {
              label: body.payment.label,
              method: body.payment.method,
              status: body.payment.status,
            };
          }
          setState(ready);
          final = body.final === true;
        } else {
          setState({ kind: "error" });
        }
      } else {
        setState({ kind: "error" });
      }
    } catch {
      if (!stopped) {
        setState({ kind: "error" });
      }
    }
    busy = false;
    if (!stopped && !final) {
      timer = window.setTimeout(() => {
        void load();
      }, LIVE_ORDER_STATUS_POLL_MS);
    }
  };
  const onFocus = () => {
    void load();
  };
  void load();
  window.addEventListener("focus", onFocus);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener("focus", onFocus);
  };
};

const createOrderStatusStore = (identity: OrderStatusIdentity) => {
  let snapshot: State = loadingState;
  return {
    ...identity,
    getServerSnapshot: (): State => loadingState,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) =>
      subscribeOrderStatus({
        ...identity,
        setState: (next) => {
          snapshot = next;
          listener();
        },
      }),
  };
};

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const formatTime = (iso: string, locale: string) => {
  let formatter = dateFormatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Europe/Prague",
    });
    dateFormatters.set(locale, formatter);
  }
  return formatter.format(new Date(iso));
};

const GuestFreight = ({ freight }: { freight: StorefrontOrderStatus["toptrans"] }) => {
  const t = useDictionary();
  const brand = useBrand();
  if (brand.id !== "akros" || freight === undefined) {
    return null;
  }
  return (
    <span className="block text-sm">
      TOPTRANS: {toptransPrice(freight, t)}
      {freight.pending &&
        ` · Zatím je započtena jen cena zboží. ${t.checkout.delivery.estimateNote}`}
    </span>
  );
};

const orderStatusLabel = (
  state: Extract<State, { kind: "ready" }>,
  labels: Readonly<Record<string, string>>,
) => {
  const localized = state.status === undefined ? undefined : labels[state.status];
  return localized === undefined || localized === "" ? state.statusLabel : localized;
};

const guestPaymentDue = (state: State) =>
  state.kind === "ready" && isOnlinePaymentDue({ payment: state.payment, status: state.status });

export const LiveOrderStatus = ({
  cardGateway,
  clientRequestId,
  orderId,
  paymentGateway = "mock",
}: {
  /** An online card gateway is offered here (Comgate or the demo gateway); without it no card payment can be made. */
  cardGateway: boolean;
  clientRequestId: string;
  orderId: string;
  /** Which online gateway the payment button opens. */
  paymentGateway?: "comgate" | "mock";
}) => {
  const [store, setStore] = useState(() => createOrderStatusStore({ clientRequestId, orderId }));
  if (store.clientRequestId !== clientRequestId || store.orderId !== orderId) {
    setStore(createOrderStatusStore({ clientRequestId, orderId }));
  }
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  const { account, checkout } = useDictionary();
  const brand = useBrand();
  const copy = checkout.liveStatus;
  const { locale } = useMoney();
  const statusLabels: Readonly<Record<string, string>> = account.orderStatus;
  const currentPayment = state.kind === "ready" ? state.payment : undefined;
  const paymentDue = cardGateway && guestPaymentDue(state);

  return (
    <>
      <output aria-live="polite" className="block text-sm" data-sf-live-order-status="">
        {state.kind === "loading" && copy.loading}
        {state.kind === "missing" && copy.missing}
        {state.kind === "error" && copy.error}
        {state.kind === "ready" && (
          <>
            {copy.current} <strong>{orderStatusLabel(state, statusLabels)}</strong>
            {state.payment !== undefined && (
              <span className="block text-sm">
                {copy.payment}{" "}
                {methodName(checkout.methods, "payment", state.payment.method, state.payment.label)}
                {showPaymentStatus(brand.id, state.payment.method, state.payment.status)
                  ? ` · ${account.paymentStatus[state.payment.status]}`
                  : null}
              </span>
            )}
            <GuestFreight freight={state.toptrans} />
            <span className="block text-xs text-(--color-fg-secondary)">
              {copy.updated} {formatTime(state.updatedAt, locale)}
            </span>
          </>
        )}
      </output>
      {state.kind === "ready" && state.documents.length > 0 && (
        <section aria-labelledby="guest-order-documents-title" className="grid gap-2">
          <h2 className="font-bold" id="guest-order-documents-title">
            {account.orderDetail.erpDocuments}
          </h2>
          <ul className="grid gap-1" data-order-documents>
            {state.documents.map((document) => (
              <li key={`${document.kind}|${document.number}`}>
                <a
                  className="underline"
                  download={document.file.filename}
                  href={`${orderDocumentHref(orderId, document)}?proof=${encodeURIComponent(clientRequestId)}`}
                >
                  {account.orderDetail.erpDocumentKinds[document.kind]} {document.number} (
                  {account.orderDetail.erpDocumentDownload})
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {paymentDue && (
        <OnlinePaymentDue
          clientRequestId={clientRequestId}
          gateway={paymentGateway}
          key={`${orderId}:${currentPayment?.status}`}
          onChanged={() => setStore(createOrderStatusStore({ clientRequestId, orderId }))}
          orderId={orderId}
          paymentStatus={currentPayment?.status}
        />
      )}
    </>
  );
};
