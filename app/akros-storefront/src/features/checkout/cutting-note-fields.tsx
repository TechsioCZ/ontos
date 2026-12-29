"use client";

import { FormTextarea } from "@/components/form-controls";
import { cartLineKey } from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import { useDictionary } from "@/ontos/market-context";
import { ORDER_NOTE_MAX_LENGTH } from "./checkout-state";
import { acceptsCuttingNote } from "./cutting-note";
import type { CuttingNotes } from "./cutting-note";

export const CuttingNoteFields = ({
  helpText,
  lines,
  notes,
  onChange,
}: {
  helpText: string;
  lines: readonly CartLine[];
  notes: CuttingNotes;
  onChange: (lineKey: string, value: string) => void;
}) => {
  const { cutting } = useDictionary().product;
  return lines.map((line) => {
    if (!acceptsCuttingNote(line)) {
      return null;
    }
    const key = cartLineKey(line);
    return (
      <FormTextarea
        helpText={helpText}
        key={key}
        label={`${cutting.title} — ${line.name} (${line.sku})`}
        maxLength={ORDER_NOTE_MAX_LENGTH}
        onChange={(event) => onChange(key, event.currentTarget.value)}
        rows={2}
        size="sm"
        value={notes[key] ?? ""}
      />
    );
  });
};
