import { expect, it } from "@rstest/core";
import { customerOrderPage, readCustomerInvoices } from "@/ontos/customer-orders";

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
  const read = async (_customer: typeof account, _id?: string, offset = 0) =>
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
  const first = await readCustomerInvoices(account, 1, read);
  expect(first.invoices[0]).toMatchObject({ document: later, order: { number: "OBJ2" } });
  const second = await readCustomerInvoices(account, 2, read);
  expect(second.invoices).toHaveLength(1);
  expect(
    new Set([...first.invoices, ...second.invoices].map((row) => row.document.number)),
  ).toEqual(new Set([later.number, ...order.erpState.documents.slice(1).map((doc) => doc.number)]));
});

it("refuses the entire overview if a later page contains a foreign order", async () => {
  const offsets: number[] = [];
  const read = async (_customer: typeof account, _id?: string, offset = 0) => {
    offsets.push(offset);
    return customerOrderPage(account, {
      orders: [offset === 0 ? order : { ...order, customerAccountId: "foreign" }],
      totalOrders: 2,
    });
  };
  await expect(readCustomerInvoices(account, 1, read)).rejects.toBeInstanceOf(Error);
  expect(offsets).toEqual([0, 1]);
});
