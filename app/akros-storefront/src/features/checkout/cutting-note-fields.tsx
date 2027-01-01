"use client";

import { FormTextarea } from "@/components/form-controls";
import { cartLineKey } from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import { useDictionary } from "@/ontos/market-context";
import { clampCuttingNote, cuttingNoteInputMaxLength } from "./checkout-state";
import { acceptsCuttingNote } from "./cutting-note";
import type { CuttingNotes } from "./cutting-note";

export const CuttingNoteFields = ({
  helpText,
  lines,
  note,
  notes,
  onChange,
}: {
  helpText: string;
  lines: readonly CartLine[];
  note: string;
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
        maxLength={cuttingNoteInputMaxLength(key, lines, note, notes)}
        onChange={(event) =>
          onChange(key, clampCuttingNote(key, event.currentTarget.value, lines, note, notes))
        }
        rows={2}
        size="sm"
        value={notes[key] ?? ""}
      />
    );
  });
};
