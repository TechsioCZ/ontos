"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput, Combobox } from "@/components/form-controls";
import { getSuggestedAddress, isSmartAddressCountry, suggestAddresses } from "@/lib/smart-address";
import type { AddressSuggestion } from "@/lib/smart-address";
import { useDictionary } from "@/ontos/market-context";

export const AddressAutocomplete = ({
  country,
  error,
  id,
  label,
  onInput,
  onSelect,
  required = true,
  value,
}: {
  country: string;
  error?: string;
  id: string;
  label?: string;
  onInput: (street: string) => void;
  onSelect: (address: ReturnType<typeof getSuggestedAddress>) => void;
  required?: boolean;
  value: string;
}) => {
  const copy = useDictionary().addressAutocomplete;
  // Suggestions only for address countries the provider covers; others stay manual entry.
  const supported = isSmartAddressCountry(country);
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const resolvedQuery = useRef<{ attempt: number; query: string } | null>(null);
  const [state, setState] = useState<{
    failed: boolean;
    items: AddressSuggestion[];
    loading: boolean;
    query: string;
  }>({ failed: false, items: [], loading: false, query: "" });
  const query = value.trim();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (
      open &&
      query.length >= 3 &&
      supported &&
      (resolvedQuery.current?.query !== query || resolvedQuery.current.attempt !== attempt)
    ) {
      const loadSuggestions = async () => {
        resolvedQuery.current = null;
        setState({ failed: false, items: [], loading: true, query });
        try {
          const suggestions = await suggestAddresses(query, controller.signal, country);
          if (!controller.signal.aborted) {
            resolvedQuery.current = { attempt, query };
            setState({ failed: false, items: suggestions, loading: false, query });
          }
        } catch {
          if (!controller.signal.aborted) {
            setState({ failed: true, items: [], loading: false, query });
          }
        }
      };
      timer = setTimeout(() => {
        void loadSuggestions();
      }, 300);
    }
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, country, supported, open, attempt]);
  const current = state.query === query && supported;
  const items = current ? state.items : [];
  const failed = current && state.failed;
  const validateStatus = (error ?? "") === "" ? "default" : "error";
  const attributions = [
    ...new Map(
      items.flatMap((s) => (s.attribution ? [[s.attribution.label, s.attribution] as const] : [])),
    ).values(),
  ];
  let footer;
  if (failed) {
    footer = (
      <Button
        onClick={() => {
          setOpen(true);
          setAttempt((v) => v + 1);
        }}
        severity="secondary"
        size="sm"
        type="button"
      >
        {copy.retry}
      </Button>
    );
  } else if (attributions.length > 0) {
    footer = (
      <span>
        {attributions.map((a) =>
          /^[Hh][Tt][Tt][Pp][Ss]?:\/\//u.test(a.url ?? "") ? (
            <a href={a.url} key={a.label} rel="noreferrer" target="_blank">
              {a.label}
            </a>
          ) : (
            <span key={a.label}>{a.label}</span>
          ),
        )}
      </span>
    );
  }
  if (!supported) {
    return (
      <FormInput
        autoComplete="street-address"
        helpText={error}
        id={id}
        label={label ?? copy.label}
        onChange={(event) => onInput(event.target.value)}
        required={required}
        size="sm"
        validateStatus={validateStatus}
        value={value}
      />
    );
  }
  return (
    <div className="sf-address-autocomplete" data-address-autocomplete data-address-field={id}>
      <Combobox
        allowCustomValue
        clearable={false}
        closeOnSelect
        error={failed ? copy.unavailable : undefined}
        filterBehavior="external"
        footer={footer}
        helpText={error}
        id={id}
        inputBehavior="none"
        inputValue={value}
        items={items.map((s) => ({ label: s.displayLabel, value: s.id }))}
        label={label ?? copy.label}
        loading={open && query.length >= 3 && supported && (!current || state.loading)}
        loadingMessage={copy.loading}
        noResultsMessage={query.length < 3 ? copy.tooShort : copy.noResults}
        onChange={(selected) => {
          const item = items.find(
            (s) => s.id === (Array.isArray(selected) ? selected[0] : selected),
          );
          if (item) {
            setOpen(false);
            onSelect(getSuggestedAddress(item));
          }
        }}
        onInputValueChange={(text) => {
          onInput(text);
          setOpen(text.trim().length >= 3);
        }}
        onOpenChange={setOpen}
        open={open}
        placeholder={copy.placeholder}
        portalled={false}
        renderItem={(item) => <span className="sf-address-option-label">{item.label}</span>}
        required={required}
        selectionBehavior="preserve"
        showHelpTextIcon={false}
        size="sm"
        validateStatus={validateStatus}
        value={[]}
      />
      {failed && (
        <output aria-live="polite" className="sf-address-status">
          {copy.unavailable}
        </output>
      )}
    </div>
  );
};
