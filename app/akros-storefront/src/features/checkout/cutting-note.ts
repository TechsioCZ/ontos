import { cartLineKey } from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";

export type CuttingNotes = Readonly<Record<string, string>>;

export const acceptsCuttingNote = (line: CartLine) =>
  line.unit === "m" && line.cut === undefined && line.cutQuote === undefined;

export const cuttingNotePrefix = (line: CartLine) => `Řezání [${line.sku}, ${line.quantity} m]: `;

/** Only live material lines contribute instructions. Never turn a request into a priced cut. */
export const serializeCuttingNotes = (
  note: string,
  lines: readonly CartLine[],
  notes: CuttingNotes,
) => {
  const parts = [note.trim()];
  for (const line of lines) {
    if (acceptsCuttingNote(line)) {
      const request = notes[cartLineKey(line)]?.trim();
      if (request) {
        parts.push(`${cuttingNotePrefix(line)}${request}`);
      }
    }
  }
  return parts.filter(Boolean).join("\n");
};
