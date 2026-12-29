"use client";

import { useId, useState } from "react";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import type { BadgeSeverity } from "@techsio/ui-kit/atoms/badge";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import type { Dictionary } from "@/i18n";
import type { CartImportStatus } from "@/ontos/cart-import";
import { useBackorders, useDictionary, useMoney } from "@/ontos/market-context";
import {
  CART_FILE_MAX_ROWS,
  XLSX_MAX_ROWS,
  decodeCartFile,
  parseCartRecords,
  parseCsv,
} from "./cart-file";
import type { CartFileParse } from "./cart-file";
import type { CartXlsxRefusal } from "./cart-xlsx";
import { useCart } from "./cart-provider";
import { addCartItems } from "./cart-state";
import { resolveCartFile } from "./cart-import-resolution";
import type { CartImportPreview } from "./cart-import-resolution";

const severityOf = {
  adjusted: "warning",
  "availability-unknown": "danger",
  invalid: "danger",
  ok: "success",
  "out-of-stock": "danger",
  "price-unavailable": "danger",
  unknown: "danger",
} as const satisfies Record<CartImportStatus | "invalid", Exclude<BadgeSeverity, "custom">>;

/** Out of stock and a missing price read as everywhere else in the shop. */
const statusLabel = (cs: Dictionary, status: CartImportStatus | "invalid") => {
  if (status === "out-of-stock") {
    return cs.filters.availabilityOutOfStock;
  }
  if (status === "price-unavailable") {
    return cs.cart.issue.PRICE_UNAVAILABLE;
  }
  return cs.cart.file.status[status];
};

type ImportState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "failed"; message: string }
  | { file: CartFileParse; kind: "preview"; resolution: CartImportPreview };

/**
 * Reads the chosen file as records: CSV from its text, XLSX through its own reader (loaded only for an XLSX, so the
 * bundle of the shop does not carry it). Both then share the same header detection and preview.
 */
type Upload =
  | { file: CartFileParse; kind: "parsed" }
  | { kind: "refused"; reason: CartXlsxRefusal };

const readUpload = async (selected: File): Promise<Upload> => {
  const bytes = await selected.arrayBuffer();
  if (!/\.xlsx$/iu.test(selected.name)) {
    return { file: parseCsv(decodeCartFile(bytes)), kind: "parsed" };
  }
  const { readCartXlsx } = await import("./cart-xlsx");
  const result = readCartXlsx(new Uint8Array(bytes));
  return result.kind === "read"
    ? { file: parseCartRecords(result.records), kind: "parsed" }
    : { kind: "refused", reason: result.reason };
};

/**
 * „Import ze souboru“: reads a CSV or XLSX order list (code + quantity) in the browser, lets the storefront resolve it
 * against the current catalogue and shows a preview (unknown codes, corrected quantities, out of stock) before the
 * valid rows are added to the active cart. Existing lines are merged, never replaced; the cart quote re-checks everything.
 */
export const CartImportDialog = () => {
  const cs = useDictionary();
  const backorders = useBackorders();
  const copy = cs.cart.file;
  const { locale } = useMoney();
  const { cart, dispatch, ready } = useCart();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ImportState>({ kind: "idle" });
  const inputId = useId();
  const quantity = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 6 });

  const read = async (selected: File) => {
    setState({ kind: "checking" });
    const upload = await readUpload(selected);
    if (upload.kind === "refused") {
      const refusals = {
        "too-large": copy.xlsx.tooLarge,
        "too-many-rows": copy.xlsx.tooManyRows(XLSX_MAX_ROWS),
        unreadable: copy.xlsx.unreadable,
      } as const satisfies Record<CartXlsxRefusal, string>;
      setState({ kind: "failed", message: refusals[upload.reason] });
      return;
    }
    const { file } = upload;
    if (!file.rows.length) {
      setState({ kind: "failed", message: copy.emptyFile });
      return;
    }
    try {
      setState({ file, kind: "preview", resolution: await resolveCartFile(file) });
    } catch {
      setState({ kind: "failed", message: copy.failed });
    }
  };
  const close = () => {
    setOpen(false);
    setState({ kind: "idle" });
  };
  const valid = state.kind === "preview" ? [...state.resolution.items] : [];
  const add = () => {
    const { addedLines } = addCartItems(cart, valid, backorders);
    dispatch({ items: valid, type: "reorder" });
    toaster.create({
      duration: 6000,
      title: copy.added(addedLines),
      type: addedLines > 0 ? "success" : "warning",
    });
    close();
  };

  return (
    <>
      <Button
        appearance="outline"
        disabled={!ready}
        onClick={() => setOpen(true)}
        severity="secondary"
        size="sm"
        type="button"
      >
        {copy.importAction}
      </Button>
      <Dialog
        actions={
          <>
            <Button appearance="outline" onClick={close} severity="secondary" type="button">
              {copy.cancel}
            </Button>
            <Button disabled={valid.length === 0} onClick={add} severity="primary" type="button">
              {copy.addValid(valid.length)}
            </Button>
          </>
        }
        customTrigger
        description={copy.importHint(CART_FILE_MAX_ROWS)}
        onOpenChange={({ open: next }) => {
          if (!next) {
            close();
          }
        }}
        open={open}
        size="lg"
        title={copy.importTitle}
      >
        <div className="grid gap-(--dimension-12)" data-sf-cart-import>
          <label className="grid gap-(--dimension-4) text-sm" htmlFor={inputId}>
            {copy.chooseFile}
            <input
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              id={inputId}
              onChange={(event) => {
                const selected = event.target.files?.[0];
                if (selected) {
                  void read(selected);
                }
              }}
              type="file"
            />
          </label>
          {state.kind === "checking" && <output>{copy.checking}</output>}
          {state.kind === "failed" && (
            <p className="text-sm text-(--color-fg-danger)" role="alert">
              {state.message}
            </p>
          )}
          {state.kind === "preview" && (
            <>
              {state.file.truncated && (
                <p className="text-sm">{copy.truncated(CART_FILE_MAX_ROWS)}</p>
              )}
              <div className="max-h-[50vh] overflow-auto">
                <table className="w-full text-left text-sm" data-sf-cart-import-preview>
                  <thead>
                    <tr>
                      <th scope="col">{copy.columns.row}</th>
                      <th scope="col">{copy.columns.code}</th>
                      <th scope="col">{copy.columns.item}</th>
                      <th scope="col">{copy.columns.requested}</th>
                      <th scope="col">{copy.columns.quantity}</th>
                      <th scope="col">{copy.columns.status}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.resolution.rows.map((row) => (
                      <tr data-status={row.status} key={row.rows.join(",")}>
                        <td>{row.rows.join(", ")}</td>
                        <td>{row.code}</td>
                        <td>{row.name ?? "—"}</td>
                        <td>{quantity(row.requested)}</td>
                        <td>
                          {row.quantity > 0 ? `${quantity(row.quantity)} ${row.unit ?? ""}` : "—"}
                        </td>
                        <td>
                          <div className="grid gap-(--dimension-4) justify-items-start">
                            <Badge severity={severityOf[row.status]} size="sm">
                              {statusLabel(cs, row.status)}
                            </Badge>
                            {row.reason !== undefined && row.limit !== undefined && (
                              <span className="text-xs text-(--color-fg-secondary)">
                                {copy.adjustment[row.reason](quantity(row.limit), row.unit ?? "")}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {state.file.invalid.map((row) => (
                      <tr data-status="invalid" key={`invalid-${row.row}`}>
                        <td>{row.row}</td>
                        <td>{row.code || "—"}</td>
                        <td>—</td>
                        <td>—</td>
                        <td>—</td>
                        <td>
                          <Badge severity={severityOf.invalid} size="sm">
                            {statusLabel(cs, "invalid")}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </Dialog>
    </>
  );
};
