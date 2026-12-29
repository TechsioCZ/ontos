import { Link } from "@techsio/ui-kit/atoms/link";
import type { orderDocumentCopy } from "./order-document-copy";
import { formatPrice } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import { orderDocumentHref } from "@/ontos/order-model";
import type {
  CustomerOrder,
  CustomerOrderDocument,
  CustomerOrderShipment,
} from "@/ontos/order-model";
import { AccountPanel } from "./account-content";

type Copy = ReturnType<typeof orderDocumentCopy>;
type ShipmentCopy = Pick<
  Copy,
  "shipmentNumber" | "shipmentShipped" | "shipments" | "shipmentTrack"
>;

const formatDate = (value: string, locale: string) =>
  new Date(value).toLocaleDateString(locale, { timeZone: "Europe/Prague" });

const documentFacts = (
  document: CustomerOrderDocument,
  copy: Copy,
  locale: string,
  money: MoneyFormat,
): string[] => [
  ...(document.issuedAt === undefined
    ? []
    : [copy.erpDocumentIssued(formatDate(document.issuedAt, locale))]),
  ...(document.dueAt === undefined
    ? []
    : [copy.erpDocumentDue(formatDate(document.dueAt, locale))]),
  ...(document.totalMinor === undefined ? [] : [formatPrice(document.totalMinor, money)]),
  ...(document.paidMinor === undefined
    ? []
    : [copy.erpDocumentPaid(formatPrice(document.paidMinor, money))]),
  ...(document.variableSymbol === undefined
    ? []
    : [copy.erpDocumentVariableSymbol(document.variableSymbol)]),
];

const shipmentFacts = (
  shipment: CustomerOrderShipment,
  copy: ShipmentCopy,
  locale: string,
): string[] => [
  ...(shipment.carrier === undefined ? [] : [shipment.carrier]),
  ...(shipment.packageState === undefined ? [] : [shipment.packageState]),
  ...(shipment.shippedAt === undefined
    ? []
    : [copy.shipmentShipped(formatDate(shipment.shippedAt, locale))]),
];

/** A parcel is told apart by its tracking number, carrier, state and hand-over time. */
const shipmentKey = (shipment: CustomerOrderShipment) =>
  [shipment.trackingNumber, shipment.carrier, shipment.packageState, shipment.shippedAt].join("|");

/** The order's parcels as the ERP reported them, each with the carrier's tracking link when the ERP gave one. */
export const OrderShipments = ({
  copy,
  locale,
  order,
}: {
  copy: ShipmentCopy;
  locale: string;
  order: Pick<CustomerOrder, "erpState">;
}) => {
  const shipments = order.erpState?.shipments ?? [];
  if (shipments.length === 0) {
    return null;
  }
  return (
    <AccountPanel title={copy.shipments}>
      <ul className="grid gap-(--dimension-16)" data-order-shipments>
        {shipments.map((shipment) => (
          <li className="wrap-anywhere" key={shipmentKey(shipment)}>
            {shipment.trackingNumber !== undefined && (
              <p className="font-bold">{copy.shipmentNumber(shipment.trackingNumber)}</p>
            )}
            {shipmentFacts(shipment, copy, locale).length > 0 && (
              <p>{shipmentFacts(shipment, copy, locale).join(" · ")}</p>
            )}
            {shipment.trackingUrl !== undefined && (
              <a
                className="underline"
                href={shipment.trackingUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                {copy.shipmentTrack}
              </a>
            )}
          </li>
        ))}
      </ul>
    </AccountPanel>
  );
};

export const OrderDocument = ({
  copy,
  document,
  locale,
  money,
  orderId,
}: {
  copy: Copy;
  document: CustomerOrderDocument;
  locale: string;
  money: MoneyFormat;
  orderId: string;
}) => {
  const facts = documentFacts(document, copy, locale, money);
  return (
    <>
      <p className="font-bold">
        {copy.erpDocumentKinds[document.kind]} {document.number}
      </p>
      {facts.length > 0 && <p>{facts.join(" · ")}</p>}
      {document.file !== undefined && (
        <div className="flex flex-wrap gap-(--dimension-16)">
          <Link
            href={orderDocumentHref(orderId, document, "inline")}
            rel="noopener noreferrer"
            target="_blank"
          >
            {copy.viewPdf}
          </Link>
          <Link download={document.file.filename} href={orderDocumentHref(orderId, document)}>
            {copy.erpDocumentDownload}
          </Link>
        </div>
      )}
    </>
  );
};

/**
 * The order's ERP documents (invoices, advance invoices, credit notes, delivery notes) by kind and number; a document
 * whose PDF the ERP delivered downloads from the order (the signed-in customer's own order only).
 */
export const OrderDocuments = ({
  copy,
  locale,
  money,
  order,
}: {
  copy: Copy;
  locale: string;
  money: MoneyFormat;
  order: Pick<CustomerOrder, "erpState" | "id">;
}) => {
  const documents = order.erpState?.documents ?? [];
  if (documents.length === 0) {
    return null;
  }
  return (
    <AccountPanel title={copy.erpDocuments}>
      <ul className="grid gap-(--dimension-16)" data-order-documents>
        {documents.map((document) => (
          <li className="wrap-anywhere" key={`${document.kind}|${document.number}`}>
            <OrderDocument
              copy={copy}
              document={document}
              locale={locale}
              money={money}
              orderId={order.id}
            />
          </li>
        ))}
      </ul>
    </AccountPanel>
  );
};

/** What the ERP reported back for the order, beside each other: its parcels and its documents. Nothing before. */
export const OrderErpFollowUp = ({
  copy,
  locale,
  money,
  order,
}: {
  copy: Copy;
  locale: string;
  money: MoneyFormat;
  order: Pick<CustomerOrder, "erpState" | "id">;
}) =>
  (order.erpState?.shipments?.length ?? 0) + (order.erpState?.documents?.length ?? 0) ===
  0 ? null : (
    <div className="mb-(--dimension-32) grid gap-(--dimension-24) md:grid-cols-2">
      <OrderShipments copy={copy} locale={locale} order={order} />
      <OrderDocuments copy={copy} locale={locale} money={money} order={order} />
    </div>
  );
