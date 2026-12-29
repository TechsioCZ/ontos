"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import type { BadgeSeverity } from "@techsio/ui-kit/atoms/badge";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import type { Dictionary } from "@/i18n";
import type { CartImportStatus } from "@/ontos/cart-import";
import { useDictionary, useMarket, useMoney } from "@/ontos/market-context";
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
import type { CartState } from "./cart-state";
import { akrosImport } from "./cart-import-copy";
import { prepareAkrosCartImport, quoteCartImport, resolveCartFile } from "./cart-import-resolution";
import type { CartImportMode, CartImportPreview } from "./cart-import-resolution";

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

const PreviewTable = ({ state }: { state: Extract<ImportState, { kind: "preview" }> }) => {
  const cs = useDictionary();
  const copy = cs.cart.file;
  const { locale } = useMoney();
  const quantity = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 6 });
  return (
    <>
      {state.file.truncated && <p className="text-sm">{copy.truncated(CART_FILE_MAX_ROWS)}</p>}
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
                <td>{row.quantity > 0 ? `${quantity(row.quantity)} ${row.unit ?? ""}` : "—"}</td>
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
  );
};

/** Retire the entire read/quote as soon as its source or cart snapshot changes. */
const useImportRequest = (cart: CartState, ready: boolean) => {
  const [request, setRequest] = useState<{
    cart: CartState;
    controller: AbortController;
    state: ImportState;
  } | null>(null);
  const current = ready && request?.cart === cart ? request : null;
  const controller = current?.controller;
  useLayoutEffect(() => () => controller?.abort(), [controller]);
  const begin = () => {
    const next = new AbortController();
    const update = (state: ImportState) => {
      if (!next.signal.aborted) {
        setRequest({ cart, controller: next, state });
      }
    };
    update({ kind: "checking" });
    return { signal: next.signal, update };
  };
  const state: ImportState = current?.state ?? { kind: "idle" };
  return { begin, invalidate: () => setRequest(null), state };
};

const reviewImport = (
  state: ImportState,
  cart: CartState,
  mode: CartImportMode | null,
  confirmed: boolean,
) => {
  const preview = state.kind === "preview" ? state : null;
  const valid = preview?.resolution.items ?? [];
  const proposed =
    mode && preview ? prepareAkrosCartImport(cart, preview.file, preview.resolution, mode) : null;
  const canApply =
    mode === null ? valid.length > 0 : proposed !== null && (mode === "merge" || confirmed);
  return { canApply, proposed, valid };
};

const ImportDialog = ({ akros }: { akros: boolean }) => {
  const cs = useDictionary();
  const copy = cs.cart.file;
  const { activeCartId, cart, carts, dispatch, ready } = useCart();
  const name = carts.find((entry) => entry.id === activeCartId)?.name ?? "";
  const [open, setOpen] = useState(false);
  const { begin, invalidate, state } = useImportRequest(cart, ready);
  const [mode, setMode] = useState<CartImportMode>("merge");
  const [confirmed, setConfirmed] = useState(false);
  const [paste, setPaste] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();

  const read = async (source: { file: File } | { paste: string }) => {
    setConfirmed(false);
    const { signal, update } = begin();
    try {
      const upload: Upload =
        "paste" in source
          ? { file: parseCsv(source.paste), kind: "parsed" }
          : await readUpload(source.file);
      if (signal.aborted) {
        return;
      }
      if (upload.kind === "refused") {
        const refusals = {
          "too-large": copy.xlsx.tooLarge,
          "too-many-rows": copy.xlsx.tooManyRows(XLSX_MAX_ROWS),
          unreadable: copy.xlsx.unreadable,
        } as const satisfies Record<CartXlsxRefusal, string>;
        update({ kind: "failed", message: refusals[upload.reason] });
        return;
      }
      const { file } = upload;
      if (akros && file.truncated) {
        update({ kind: "failed", message: akrosImport.tooLong(CART_FILE_MAX_ROWS) });
        return;
      }
      if (!file.rows.length) {
        update({ kind: "failed", message: copy.emptyFile });
        return;
      }
      const resolution = await resolveCartFile(file, signal);
      update({ file, kind: "preview", resolution });
    } catch {
      update({ kind: "failed", message: copy.failed });
    }
  };
  const close = () => {
    invalidate();
    setConfirmed(false);
    setOpen(false);
    setPaste("");
    setMode("merge");
    if (input.current) {
      input.current.value = "";
    }
  };
  const replacing = mode === "replace";
  const { canApply, proposed, valid } = reviewImport(state, cart, akros ? mode : null, confirmed);
  const apply = async () => {
    if (!canApply) {
      return;
    }
    let addedLines = valid.length;
    if (proposed) {
      const { signal, update } = begin();
      try {
        const quoted = await quoteCartImport(proposed, signal);
        if (signal.aborted) {
          return;
        }
        if (!quoted) {
          update({ kind: "failed", message: akrosImport.verifyFailed });
          return;
        }
        dispatch({ activeCartId, cart: quoted, expectedCart: cart, type: "verified-import" });
      } catch {
        update({ kind: "failed", message: copy.failed });
        return;
      }
    } else {
      const items = [...valid];
      ({ addedLines } = addCartItems(cart, items));
      dispatch({ items, type: "reorder" });
    }
    toaster.create({
      duration: 6000,
      title: replacing ? akrosImport.replaced(name) : copy.added(addedLines),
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
        {akros ? akrosImport.action : copy.importAction}
      </Button>
      <Dialog
        actions={
          <>
            <Button appearance="outline" onClick={close} severity="secondary" type="button">
              {copy.cancel}
            </Button>
            <Button
              disabled={!canApply}
              onClick={() => {
                void apply();
              }}
              severity={replacing ? "danger" : "primary"}
              type="button"
            >
              {replacing ? akrosImport.replace : copy.addValid(valid.length)}
            </Button>
          </>
        }
        customTrigger
        description={
          akros ? akrosImport.hint(CART_FILE_MAX_ROWS) : copy.importHint(CART_FILE_MAX_ROWS)
        }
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
          {akros && (
            <fieldset className="grid gap-(--dimension-4) text-sm text-left">
              <legend className="font-bold">{akrosImport.mode(name)}</legend>
              {(["merge", "replace"] as const).map((value) => (
                <label className="flex items-center gap-(--dimension-8)" key={value}>
                  <input
                    checked={mode === value}
                    disabled={state.kind === "checking"}
                    name={`${inputId}-mode`}
                    onChange={() => {
                      setMode(value);
                      setConfirmed(false);
                    }}
                    type="radio"
                    value={value}
                  />
                  {akrosImport[value]}
                </label>
              ))}
            </fieldset>
          )}
          <label className="grid gap-(--dimension-4) text-sm" htmlFor={inputId}>
            {copy.chooseFile}
            <input
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              id={inputId}
              onChange={(event) => {
                setPaste("");
                const selected = event.target.files?.[0];
                if (selected) {
                  void read({ file: selected });
                } else {
                  invalidate();
                }
              }}
              ref={input}
              type="file"
            />
          </label>
          {akros && (
            <div className="grid gap-(--dimension-4) text-left text-sm">
              <label htmlFor={`${inputId}-paste`}>{akrosImport.paste}</label>
              <textarea
                className="rounded-sm border border-current p-2"
                id={`${inputId}-paste`}
                onChange={(event) => {
                  invalidate();
                  if (input.current) {
                    input.current.value = "";
                  }
                  setPaste(event.target.value);
                }}
                placeholder={"A;100\nB;450"}
                rows={3}
                value={paste}
              />
              <Button
                appearance="outline"
                className="justify-self-start"
                disabled={!paste.trim() || state.kind === "checking"}
                onClick={() => {
                  void read({ paste });
                }}
                severity="secondary"
                size="sm"
                type="button"
              >
                {akrosImport.check}
              </Button>
            </div>
          )}
          {state.kind === "checking" && <output>{copy.checking}</output>}
          {state.kind === "failed" && (
            <p className="text-sm text-(--color-fg-danger)" role="alert">
              {state.message}
            </p>
          )}
          {state.kind === "preview" && (
            <>
              <PreviewTable state={state} />
              {akros && !proposed && (
                <p className="text-sm text-(--color-fg-danger)" role="alert">
                  {replacing ? akrosImport.incomplete : akrosImport.verifyFailed}
                </p>
              )}
              {replacing && proposed && (
                <label className="flex items-center gap-(--dimension-8) text-left text-sm">
                  <input
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                    type="checkbox"
                  />
                  {akrosImport.confirm(name)}
                </label>
              )}
            </>
          )}
        </div>
      </Dialog>
    </>
  );
};

export const CartImportDialog = () => {
  const market = useMarket();
  const { accountBacked, activeCartId } = useCart();
  const akros = market?.brand === "akros";
  // The B2B proxy admits the page and each request. Never offer these actions on a retail or guest cart.
  if (akros && (market.business !== true || !accountBacked)) {
    return null;
  }
  return <ImportDialog akros={akros} key={activeCartId} />;
};
