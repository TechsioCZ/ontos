import { expect, it } from "@rstest/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { orderDocumentCopy } from "@/features/account/order-document-copy";
import { OrderDocument } from "@/features/account/order-erp-follow-up";
import { cs } from "@/i18n/cs";
import { customerOrderPage, readCustomerInvoices } from "@/ontos/customer-orders";
import { orderMoney } from "@/ontos/order-model";
import type { CustomerOrderDocument } from "@/ontos/order-model";

const account = {
  email: "customer@example.test",
  id: "customer",
  name: "Customer",
  partyId: "party",
  tenantId: "tenant",
};
const date = "2026-12-01T12:00:00Z";
const order = {
  createdAt: date,
  customerAccountId: account.id,
  erpState: {
    documents: [
      { kind: "DELIVERY_NOTE" as const, number: "DL" },
      ...Array.from({ length: 20 }, (_, index) => ({
        issuedAt: date,
        kind: "INVOICE" as const,
        number: `FV${index}`,
      })),
    ],
    observedAt: date,
  },
  id: "first",
  lines: [],
  number: "OBJ1",
  status: "SHIPPED" as const,
  totalMinor: 100,
  totalVatMinor: 20,
  updatedAt: date,
};

it("pages invoices by issue date across order pages, excluding delivery notes", async () => {
  const later = {
    issuedAt: "2026-12-02T09:00:00Z",
    kind: "DEPOSIT_INVOICE" as const,
    number: "Z1",
    paidMinor: 10,
    totalMinor: 100,
  };
  const read = async (_id?: string, offset = 0) =>
    customerOrderPage(account, {
      orders: [
        offset === 0
          ? order
          : {
              ...order,
              erpState: { documents: [later], observedAt: date },
              id: "second",
              number: "OBJ2",
            },
      ],
      totalOrders: 2,
    });
  const first = await readCustomerInvoices(1, read);
  expect(first.invoices[0]).toMatchObject({ document: later, order: { number: "OBJ2" } });
  const second = await readCustomerInvoices(2, read);
  expect(second.invoices).toHaveLength(1);
  expect(
    new Set([...first.invoices, ...second.invoices].map((row) => row.document.number)),
  ).toEqual(new Set([later.number, ...order.erpState.documents.slice(1).map((doc) => doc.number)]));
});

it("refuses the entire overview if a later page contains a foreign order", async () => {
  const offsets: number[] = [];
  const read = async (_id?: string, offset = 0) => {
    offsets.push(offset);
    // Each page is consistent on its own; only together do they name two customers.
    const customer = offset === 0 ? account.id : "foreign";
    return customerOrderPage(
      { id: customer },
      { orders: [{ ...order, customerAccountId: customer }], totalOrders: 2 },
    );
  };
  await expect(readCustomerInvoices(1, read)).rejects.toBeInstanceOf(Error);
  expect(offsets).toEqual([0, 1]);
});

it("reads the later order pages side by side, four at a time", async () => {
  let running = 0;
  let most = 0;
  const offsets: number[] = [];
  const read = async (_id?: string, offset = 0) => {
    offsets.push(offset);
    running += 1;
    most = Math.max(most, running);
    await Promise.resolve();
    running -= 1;
    return customerOrderPage(account, {
      orders: [{ ...order, id: `order-${offset}` }],
      totalOrders: 7,
    });
  };
  await readCustomerInvoices(1, read);
  expect(offsets).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(most).toBe(4);
});

const renderInvoice = (document: CustomerOrderDocument, orderId: string) =>
  renderToStaticMarkup(
    createElement(OrderDocument, {
      copy: orderDocumentCopy(cs),
      document,
      locale: "cs-CZ",
      money: orderMoney({}),
      orderId,
    }),
  );

it("shows a retransmitted partial invoice once and links each PDF to its own issue and due dates", async () => {
  const first = {
    dueAt: "2026-04-08T22:15:00Z",
    file: { byteSize: 200, filename: "partial-600.pdf" },
    issuedAt: "2026-03-28T23:15:00Z",
    kind: "INVOICE" as const,
    number: "FV/600",
  };
  const second = {
    file: { byteSize: 150, filename: "partial-400.pdf" },
    issuedAt: "2026-04-02T08:00:00Z",
    kind: "INVOICE" as const,
    number: "FV/400",
  };
  const page = customerOrderPage(account, {
    orders: [
      {
        ...order,
        clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
        createdAt: "2026-03-26T12:00:00Z",
        erpState: { documents: [first, second, { ...first }], observedAt: date },
        id: "order-0001",
      },
    ],
    totalOrders: 1,
  });
  const { invoices } = await readCustomerInvoices(1, async () => page);
  expect(invoices.map(({ document }) => document)).toEqual([second, first]);
  expect(page.orders[0].erpState?.documents).toEqual([first, second]);
  const [later, earlier] = invoices.map((row) => renderInvoice(row.document, row.order.id));
  for (const [html, quantity] of [
    [earlier, "600"],
    [later, "400"],
  ]) {
    const path = `/api/ontos/orders/order-0001/documents/INVOICE~FV%2F${quantity}`;
    expect(html).toContain(`href="${path}?view=inline"`);
    expect(html).toContain(`href="${path}"`);
    expect(html).toContain(`download="partial-${quantity}.pdf"`);
  }
  expect(earlier).toContain("vystaveno 29. 3. 2026");
  expect(earlier).toContain("splatnost 9. 4. 2026");
  expect(later).toContain("vystaveno 2. 4. 2026");
  expect(later).not.toContain("splatnost");
});

it("keeps distinct orders and kinds when order pages overlap, without borrowing an unrelated PDF", async () => {
  const invoice = { kind: "INVOICE" as const, number: "123" };
  const file = { byteSize: 100, filename: "other.pdf" };
  const cancelled = {
    ...order,
    erpState: {
      documents: [invoice, { file, kind: "CREDIT_NOTE" as const, number: "123" }],
      observedAt: date,
    },
    status: "CANCELLED" as const,
  };
  const other = {
    ...order,
    erpState: {
      documents: [invoice, { kind: "DEPOSIT_INVOICE" as const, number: "123" }],
      observedAt: date,
    },
    id: "second",
    number: "OBJ2",
  };
  const read = async (_id?: string, offset = 0) =>
    customerOrderPage(account, {
      orders: offset === 0 ? [cancelled] : [cancelled, other],
      totalOrders: offset === 0 ? 2 : 3,
    });
  const { invoices } = await readCustomerInvoices(1, read);
  expect(invoices.map((row) => [row.order.id, row.document.kind])).toEqual([
    ["first", "INVOICE"],
    ["second", "INVOICE"],
    ["second", "DEPOSIT_INVOICE"],
  ]);
  expect(renderInvoice(invoices[0].document, invoices[0].order.id)).not.toContain("href=");
});
