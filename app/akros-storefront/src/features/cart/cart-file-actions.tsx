"use client";

import { Button } from "@techsio/ui-kit/atoms/button";
import { useDictionary, useMarket, useMoney } from "@/ontos/market-context";
import { toCsv } from "./cart-file";
import type { CartFileTemplate } from "./cart-file";
import type { CartLine } from "./cart-state";
import { CartImportDialog } from "./cart-import-dialog";
import { useCart } from "./cart-provider";

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const download = (content: BlobPart, type: string, fileName: string) => {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
};

/** The XLSX writer loads only on this click, so the shop's bundle does not carry it. */
const downloadXlsx = async (
  lines: readonly CartLine[],
  template: CartFileTemplate,
  fileName: string,
) => {
  const { toXlsx } = await import("./cart-xlsx");
  download(toXlsx(lines, template), XLSX_TYPE, `${fileName}.xlsx`);
};

/** Cart as a file and back: CSV and XLSX export of the active cart and the import of an order list. */
export const CartFileActions = () => {
  const cs = useDictionary();
  const { locale } = useMoney();
  const market = useMarket();
  const { accountBacked, activeCartId, cart, ready } = useCart();
  const akros = market?.brand === "akros";
  // The import route checks on each preview that the session still buys for a company.
  if (!ready || !market?.brand || (akros && (market.business !== true || !accountBacked))) {
    return null;
  }
  const template = akros ? "akros" : cs.cart.file.header;
  return (
    <div className="flex flex-wrap gap-(--dimension-8)" data-sf-cart-file-actions>
      {cart.lines.length > 0 && (
        <>
          <Button
            appearance="outline"
            onClick={() =>
              download(
                toCsv(cart.lines, template, locale),
                "text/csv;charset=utf-8",
                `${cs.cart.file.fileName}.csv`,
              )
            }
            severity="secondary"
            size="sm"
            type="button"
          >
            {cs.cart.file.exportCsv}
          </Button>
          <Button
            appearance="outline"
            onClick={() => {
              void downloadXlsx(cart.lines, template, cs.cart.file.fileName);
            }}
            severity="secondary"
            size="sm"
            type="button"
          >
            {cs.cart.file.exportXlsx}
          </Button>
        </>
      )}
      <CartImportDialog akros={akros} key={activeCartId} />
    </div>
  );
};
