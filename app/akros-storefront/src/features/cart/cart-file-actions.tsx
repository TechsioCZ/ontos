"use client";

import { Button } from "@techsio/ui-kit/atoms/button";
import { useDictionary, useMoney } from "@/ontos/market-context";
import { toCsv } from "./cart-file";
import { CartImportDialog } from "./cart-import-dialog";
import { useCart } from "./cart-provider";

const download = (content: string, fileName: string) => {
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
};

/** Cart as a file and back: CSV export of the active cart and the import of an order list. */
export const CartFileActions = () => {
  const cs = useDictionary();
  const { locale } = useMoney();
  const { cart } = useCart();
  return (
    <div className="flex flex-wrap gap-(--dimension-8)" data-sf-cart-file-actions>
      {cart.lines.length > 0 && (
        <Button
          appearance="outline"
          onClick={() =>
            download(toCsv(cart.lines, cs.cart.file.header, locale), `${cs.cart.file.fileName}.csv`)
          }
          severity="secondary"
          size="sm"
          type="button"
        >
          {cs.cart.file.exportCsv}
        </Button>
      )}
      <CartImportDialog />
    </div>
  );
};
