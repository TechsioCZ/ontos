import { Suspense } from "react";
import { orderDocumentCopy } from "@/features/account/order-document-copy";
import { AccountShell } from "@/components/account-shell";
import StoreLink from "@/components/store-link";
import { AccountHeading } from "@/features/account/account-content";
import { OrderDocument } from "@/features/account/order-erp-follow-up";
import { requireCustomerAccount } from "@/ontos/account";
import { getActiveMarket, getDictionary } from "@/ontos/active-market";
import { readCustomerInvoices } from "@/ontos/customer-orders";
import { orderHref, orderMoney } from "@/ontos/order-model";

export const dynamic = "force-dynamic";
export const generateMetadata = async () => {
  const { account } = await getDictionary();
  return { title: account.shell.invoices };
};

const InvoicesPage = async ({ searchParams }: { searchParams: Promise<{ page?: string }> }) => {
  const [customer, params, dictionary, { formatLocale }] = await Promise.all([
    requireCustomerAccount(),
    searchParams,
    getDictionary(),
    getActiveMarket(),
  ]);
  const { account } = dictionary;
  const copy = orderDocumentCopy(dictionary);
  const title = account.shell.invoices;
  const renderInvoices = async () => {
    const { invoices, page, pages } = await readCustomerInvoices(customer, Number(params.page));
    return (
      <>
        {invoices.length === 0 ? (
          <p>{account.invoices.empty}</p>
        ) : (
          <ul className="divide-y divide-(--sf-account-divider)">
            {invoices.map(({ document, order }) => (
              <li
                className="flex flex-wrap justify-between gap-(--dimension-16) py-(--dimension-16) wrap-anywhere"
                key={`${order.id}|${document.kind}|${document.number}`}
              >
                <div>
                  <OrderDocument
                    copy={copy}
                    document={document}
                    locale={formatLocale}
                    money={orderMoney(order)}
                    orderId={order.id}
                  />
                </div>
                <StoreLink className="self-start underline" href={orderHref(order)}>
                  {account.orders.number} {order.number}
                </StoreLink>
              </li>
            ))}
          </ul>
        )}
        {pages > 1 && (
          <nav aria-label={title} className="mt-(--dimension-24) flex gap-(--dimension-24)">
            {page > 1 && (
              <StoreLink className="underline" href={`/muj-ucet/faktury?page=${page - 1}`}>
                {account.invoices.newer}
              </StoreLink>
            )}
            <span>
              {page} / {pages}
            </span>
            {page < pages && (
              <StoreLink className="underline" href={`/muj-ucet/faktury?page=${page + 1}`}>
                {account.invoices.older}
              </StoreLink>
            )}
          </nav>
        )}
      </>
    );
  };
  return (
    <AccountShell active="invoices">
      <AccountHeading title={title} />
      <Suspense fallback={<output className="block min-h-96">{account.loading}</output>}>
        {renderInvoices()}
      </Suspense>
    </AccountShell>
  );
};
export default InvoicesPage;
