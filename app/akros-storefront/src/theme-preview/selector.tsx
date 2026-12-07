"use client";

import { useSearchParams } from "next/navigation";
import { previewThemes, THEME_QUERY } from "./config";

/** A document navigation deliberately re-renders <html> on the server; no client color overlay. */
export const ThemePreviewSelector = ({ theme }: { theme: string }) => {
  const searchParams = useSearchParams();
  const fields = [];
  const occurrences = new Map<string, number>();
  for (const [name, value] of searchParams.entries()) {
    if (name === THEME_QUERY) {
      continue;
    }
    const identity = JSON.stringify([name, value]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    fields.push(
      <input key={`${identity}:${occurrence}`} name={name} type="hidden" value={value} />,
    );
  }
  return (
    <form aria-label="DEV theme preview" className="sf-theme-preview" method="get">
      <label htmlFor="sf-preview-theme">DEV theme preview</label>
      <select defaultValue={theme} id="sf-preview-theme" name={THEME_QUERY}>
        {previewThemes.map(({ key, label }) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </select>
      {fields}
      <button type="submit">Apply theme</button>
      <small>
        Appearance only · same shop, account and cart. N1 is a token theme, not the N1 layout.
      </small>
    </form>
  );
};
