"use client";

import { Option, Schema } from "effect";
import { useReducer, useRef, useState } from "react";
import type { SubmitEvent } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { FormInput } from "@/components/form-controls";
import { CheckoutSelect } from "@/features/checkout/checkout-select";
import { formatCountry } from "@/features/checkout/checkout-format";
import {
  AddressBookSchema,
  addressFormFromSaved,
  emptyAddressForm,
  postalAddressFromForm,
  purposesFromForm,
  validateAddressForm,
} from "@/ontos/address-book-model";
import type {
  AddressBook,
  AddressBookCommandDraft,
  AddressDefaults,
  AddressFormErrors,
  AddressFormIssue,
  AddressFormValues,
  SavedAddress,
} from "@/ontos/address-book-model";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { useDictionary, useMarket, useMarketCountries } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";

export type CustomerAddressBookInitial =
  | { readonly book: AddressBook; readonly state: "ready" }
  | { readonly state: "unavailable" };

type AddressCopy = Dictionary["account"]["addresses"];
type Editing = { readonly address: SavedAddress | null } | null;

const decodeBookResponse = Schema.decodeUnknownOption(Schema.Struct({ book: AddressBookSchema }));
const decodeMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const decodeJson = Schema.decodeUnknownOption(Schema.Json);

const readJson = async (response: Response): Promise<Schema.Json> =>
  Option.getOrElse(decodeJson(await response.json().catch(() => null)), () => null);

const addressMessage = (body: Schema.Json, fallback: string) =>
  Option.match(decodeMessage(body), {
    onNone: () => fallback,
    onSome: ({ message }) => message,
  });

const withContext = (endpoint: string, context: Readonly<Record<string, string>> | undefined) => {
  const query = new URLSearchParams(context ?? undefined).toString();
  if (query === "") {
    return endpoint;
  }
  return `${endpoint}${endpoint.includes("?") ? "&" : "?"}${query}`;
};

const fetchAddressBook = async (
  endpoint: string,
  context: Readonly<Record<string, string>> | undefined,
): Promise<AddressBook | null> => {
  try {
    const response = await fetch(withContext(endpoint, context), {
      cache: "no-store",
      headers: marketRequestHeaders(),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const result = Option.getOrNull(decodeBookResponse(await readJson(response)));
    return result === null ? null : result.book;
  } catch {
    return null;
  }
};

interface State {
  readonly actionError: string;
  readonly book: AddressBook | null;
  readonly confirmDeleteId: string | null;
  readonly editing: Editing;
  readonly loadFailed: boolean;
  readonly loading: boolean;
  readonly pending: string | null;
  readonly savedMessage: string;
}

type Action =
  | { readonly message: string; readonly type: "actionError" }
  | { readonly book: AddressBook; readonly type: "bookUpdated" }
  | { readonly id: string | null; readonly type: "deleteConfirm" }
  | { readonly editing: Editing; readonly type: "editStart" }
  | { readonly type: "editClose" }
  | { readonly type: "loadFailed" }
  | { readonly type: "loadStart" }
  | { readonly book: AddressBook; readonly type: "loadSuccess" }
  | { readonly message: string; readonly type: "saved" }
  | { readonly pending: string | null; readonly type: "pending" };

const reduce = (state: State, action: Action): State => {
  switch (action.type) {
    case "actionError": {
      return { ...state, actionError: action.message };
    }
    case "bookUpdated": {
      return { ...state, book: action.book };
    }
    case "deleteConfirm": {
      return { ...state, confirmDeleteId: action.id };
    }
    case "editStart": {
      return {
        ...state,
        actionError: "",
        confirmDeleteId: null,
        editing: action.editing,
        savedMessage: "",
      };
    }
    case "editClose": {
      return { ...state, actionError: "", editing: null };
    }
    case "loadFailed": {
      return { ...state, loadFailed: true, loading: false };
    }
    case "loadStart": {
      return { ...state, loadFailed: false, loading: true };
    }
    case "loadSuccess": {
      return { ...state, book: action.book, loadFailed: false, loading: false };
    }
    case "pending": {
      return { ...state, pending: action.pending };
    }
    case "saved": {
      return { ...state, savedMessage: action.message };
    }
    default: {
      return action satisfies never;
    }
  }
};

const initialState = (initial: CustomerAddressBookInitial): State => ({
  actionError: "",
  book: initial.state === "ready" ? initial.book : null,
  confirmDeleteId: null,
  editing: null,
  loadFailed: initial.state === "unavailable",
  loading: false,
  pending: null,
  savedMessage: "",
});

const issueText = (issue: AddressFormIssue, copy: AddressCopy): string => {
  if (issue === "required") {
    return copy.required;
  }
  if (issue === "tooLong") {
    return copy.tooLong;
  }
  if (issue === "invalidCountry") {
    return copy.countryInvalid;
  }
  return copy.purposeRequired;
};

const fieldError = (
  errors: AddressFormErrors,
  field: keyof AddressFormErrors,
  copy: AddressCopy,
): string | undefined => {
  const issue = errors[field];
  return issue === undefined ? undefined : issueText(issue, copy);
};

const clearFieldError = (
  current: AddressFormErrors,
  field: "addressLine1" | "addressLine2" | "city" | "countryCode" | "label" | "postalCode",
): AddressFormErrors => {
  switch (field) {
    case "addressLine1": {
      const { addressLine1: _removed, ...rest } = current;
      return rest;
    }
    case "addressLine2": {
      const { addressLine2: _removed, ...rest } = current;
      return rest;
    }
    case "city": {
      const { city: _removed, ...rest } = current;
      return rest;
    }
    case "countryCode": {
      const { countryCode: _removed, ...rest } = current;
      return rest;
    }
    case "label": {
      const { label: _removed, ...rest } = current;
      return rest;
    }
    case "postalCode": {
      const { postalCode: _removed, ...rest } = current;
      return rest;
    }
    default: {
      return current;
    }
  }
};

const AddressForm = ({
  address,
  copy,
  countries,
  disabled,
  initialCountry,
  locale,
  onCancel,
  onSubmit,
}: {
  readonly address: SavedAddress | null;
  readonly copy: AddressCopy;
  readonly countries: readonly string[];
  readonly disabled: boolean;
  readonly initialCountry: string;
  readonly locale: string;
  readonly onCancel: () => void;
  readonly onSubmit: (draft: AddressBookCommandDraft) => Promise<boolean>;
}) => {
  const [form, setForm] = useState<AddressFormValues>(() =>
    address === null ? emptyAddressForm(initialCountry) : addressFormFromSaved(address),
  );
  const [errors, setErrors] = useState<AddressFormErrors>({});

  const setText = (
    field: "addressLine1" | "addressLine2" | "city" | "countryCode" | "label" | "postalCode",
    value: string,
  ) => {
    setForm((current) => ({ ...current, [field]: value }));
    setErrors((current) => clearFieldError(current, field));
  };
  const setPurpose = (field: "billing" | "delivery", value: boolean) => {
    setForm((current) => ({ ...current, [field]: value }));
    setErrors((current) => {
      if (current.purposes === undefined) {
        return current;
      }
      const { purposes: _removed, ...rest } = current;
      return rest;
    });
  };

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    const nextErrors = validateAddressForm(form, countries);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      return;
    }
    const label = form.label.trim();
    const postalAddress = postalAddressFromForm(form);
    const purposes = [...purposesFromForm(form)];
    if (address === null) {
      await onSubmit(
        label === ""
          ? { operation: "add", postalAddress, purposes }
          : { label, operation: "add", postalAddress, purposes },
      );
      return;
    }
    const target = { addressId: address.addressId, revision: address.revision };
    await onSubmit(
      label === ""
        ? { ...target, operation: "update", postalAddress, purposes }
        : { ...target, label, operation: "update", postalAddress, purposes },
    );
  };

  const countryCodes =
    form.countryCode !== "" && !countries.includes(form.countryCode)
      ? [form.countryCode, ...countries]
      : countries;
  const countryItems = countryCodes.map((code) => ({
    label: formatCountry(code, locale),
    value: code,
  }));
  if (countryItems.length === 0) {
    countryItems.push({ label: copy.country, value: "" });
  }

  return (
    <form
      className="sf-auth-form mt-(--dimension-24)"
      data-account-address-form
      noValidate
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <h3>{address === null ? copy.addTitle : copy.editTitle}</h3>
      <FormInput
        autoComplete="off"
        disabled={disabled}
        helpText={fieldError(errors, "label", copy)}
        id="account-address-label"
        label={copy.label}
        maxLength={300}
        name="label"
        onChange={(event) => setText("label", event.target.value)}
        showHelpTextIcon={false}
        size="sm"
        validateStatus={errors.label === undefined ? "default" : "error"}
        value={form.label}
      />
      <FormInput
        autoComplete="address-line1"
        disabled={disabled}
        helpText={fieldError(errors, "addressLine1", copy)}
        id="account-address-line1"
        label={copy.addressLine1}
        maxLength={300}
        name="addressLine1"
        onChange={(event) => setText("addressLine1", event.target.value)}
        required
        showHelpTextIcon={false}
        size="sm"
        validateStatus={errors.addressLine1 === undefined ? "default" : "error"}
        value={form.addressLine1}
      />
      <FormInput
        autoComplete="address-line2"
        disabled={disabled}
        helpText={fieldError(errors, "addressLine2", copy)}
        id="account-address-line2"
        label={copy.addressLine2}
        maxLength={300}
        name="addressLine2"
        onChange={(event) => setText("addressLine2", event.target.value)}
        showHelpTextIcon={false}
        size="sm"
        validateStatus={errors.addressLine2 === undefined ? "default" : "error"}
        value={form.addressLine2}
      />
      <FormInput
        autoComplete="address-level2"
        disabled={disabled}
        helpText={fieldError(errors, "city", copy)}
        id="account-address-city"
        label={copy.city}
        maxLength={300}
        name="city"
        onChange={(event) => setText("city", event.target.value)}
        required
        showHelpTextIcon={false}
        size="sm"
        validateStatus={errors.city === undefined ? "default" : "error"}
        value={form.city}
      />
      <FormInput
        autoComplete="postal-code"
        disabled={disabled}
        helpText={fieldError(errors, "postalCode", copy)}
        id="account-address-postal-code"
        label={copy.postalCode}
        maxLength={300}
        name="postalCode"
        onChange={(event) => setText("postalCode", event.target.value)}
        required
        showHelpTextIcon={false}
        size="sm"
        validateStatus={errors.postalCode === undefined ? "default" : "error"}
        value={form.postalCode}
      />
      <CheckoutSelect
        error={fieldError(errors, "countryCode", copy)}
        id="account-address-country"
        items={countryItems}
        label={copy.country}
        onChange={(value) => setText("countryCode", value)}
        value={form.countryCode}
      />
      <fieldset>
        <legend className="mb-(--dimension-8) font-bold">{copy.purposes}</legend>
        <div className="flex flex-wrap gap-(--dimension-16)">
          <FormCheckbox
            checked={form.billing}
            disabled={disabled}
            id="account-address-purpose-billing"
            label={copy.billing}
            onCheckedChange={(checked) => setPurpose("billing", checked)}
            size="sm"
          />
          <FormCheckbox
            checked={form.delivery}
            disabled={disabled}
            id="account-address-purpose-delivery"
            label={copy.delivery}
            onCheckedChange={(checked) => setPurpose("delivery", checked)}
            size="sm"
          />
        </div>
      </fieldset>
      {errors.purposes !== undefined && <p role="alert">{issueText(errors.purposes, copy)}</p>}
      <div className="flex flex-wrap gap-(--dimension-16)">
        <Button
          disabled={disabled}
          isLoading={disabled}
          loadingText={copy.saving}
          severity="primary"
          size="sm"
          type="submit"
        >
          {copy.save}
        </Button>
        <Button
          appearance="outline"
          disabled={disabled}
          onClick={onCancel}
          severity="secondary"
          size="sm"
          type="button"
        >
          {copy.cancel}
        </Button>
      </div>
    </form>
  );
};

const AddressCard = ({
  address,
  confirmDeleteId,
  copy,
  defaults,
  locale,
  manage,
  onChangeDefault,
  onDeleteCancel,
  onDeleteConfirm,
  onDeleteRequest,
  onEdit,
  pending,
}: {
  readonly address: SavedAddress;
  readonly confirmDeleteId: string | null;
  readonly copy: AddressCopy;
  readonly defaults: AddressDefaults | undefined;
  readonly locale: string;
  readonly manage: boolean;
  readonly onChangeDefault: (address: SavedAddress, purpose: "billing" | "delivery") => void;
  readonly onDeleteCancel: () => void;
  readonly onDeleteConfirm: (address: SavedAddress) => void;
  readonly onDeleteRequest: (id: string) => void;
  readonly onEdit: (address: SavedAddress) => void;
  readonly pending: string | null;
}) => {
  const postal = address.postalAddress;
  const isDefaultBilling = defaults?.billing === address.addressId;
  const isDefaultDelivery = defaults?.delivery === address.addressId;
  const editable = address.source === "STOREFRONT" && postal !== undefined;
  const disabled = pending !== null;
  const badge =
    address.source === "STOREFRONT" ? null : (
      <p className="mt-(--dimension-8) text-(--sf-account-muted)">{copy.partyManaged}</p>
    );
  const addressBody =
    postal === undefined ? (
      badge
    ) : (
      <address className="mt-(--dimension-8) wrap-anywhere not-italic">
        {postal.addressLine1}
        {postal.addressLine2 !== undefined && (
          <>
            <br />
            {postal.addressLine2}
          </>
        )}
        <br />
        {postal.postalCode} {postal.city}
        <br />
        {formatCountry(postal.countryCode, locale)}
      </address>
    );
  return (
    <li
      className="grid gap-(--dimension-16) rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-16)"
      data-account-address={address.addressId}
    >
      <div className="flex flex-wrap items-start justify-between gap-(--dimension-16)">
        <div className="min-w-0">
          {address.label !== undefined && <p className="font-bold">{address.label}</p>}
          {addressBody}
        </div>
        <div className="flex flex-wrap gap-(--dimension-8)">
          {address.purposes.map((purpose) => (
            <span
              className="rounded-(--dimension-4) bg-(--color-base) px-(--dimension-8) py-(--dimension-4) text-(length:--dimension-12)"
              key={purpose}
            >
              {purpose === "BILLING" ? copy.billing : copy.delivery}
            </span>
          ))}
        </div>
      </div>
      {(isDefaultBilling || isDefaultDelivery) && (
        <p className="text-(--sf-account-muted)">
          {[
            isDefaultBilling ? copy.defaultBilling : "",
            isDefaultDelivery ? copy.defaultDelivery : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {manage && (
        <div className="flex flex-wrap gap-(--dimension-8)">
          {address.purposes.includes("BILLING") && (
            <Button
              appearance="outline"
              disabled={disabled}
              onClick={() => onChangeDefault(address, "billing")}
              severity="secondary"
              size="sm"
              type="button"
            >
              {isDefaultBilling ? copy.clearDefaultBilling : copy.setDefaultBilling}
            </Button>
          )}
          {address.purposes.includes("DELIVERY") && (
            <Button
              appearance="outline"
              disabled={disabled}
              onClick={() => onChangeDefault(address, "delivery")}
              severity="secondary"
              size="sm"
              type="button"
            >
              {isDefaultDelivery ? copy.clearDefaultDelivery : copy.setDefaultDelivery}
            </Button>
          )}
          {editable && (
            <>
              <Button
                appearance="outline"
                disabled={disabled}
                onClick={() => onEdit(address)}
                severity="secondary"
                size="sm"
                type="button"
              >
                {copy.edit}
              </Button>
              {confirmDeleteId === address.addressId ? (
                <>
                  <Button
                    disabled={disabled}
                    onClick={() => onDeleteConfirm(address)}
                    severity="secondary"
                    size="sm"
                    type="button"
                  >
                    {copy.deleteConfirm}
                  </Button>
                  <Button
                    appearance="outline"
                    disabled={disabled}
                    onClick={onDeleteCancel}
                    severity="secondary"
                    size="sm"
                    type="button"
                  >
                    {copy.cancel}
                  </Button>
                </>
              ) : (
                <Button
                  appearance="outline"
                  disabled={disabled}
                  onClick={() => onDeleteRequest(address.addressId)}
                  severity="secondary"
                  size="sm"
                  type="button"
                >
                  {copy.delete}
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );
};

const defaultCommand = (
  address: SavedAddress,
  purpose: "billing" | "delivery",
  defaults: AddressDefaults | undefined,
  isDefault: boolean,
): AddressBookCommandDraft | null => {
  if (defaults === undefined) {
    return null;
  }
  const { revision } = defaults;
  if (purpose === "billing") {
    return isDefault
      ? { defaultsRevision: revision, operation: "clearDefaultBilling" }
      : {
          addressId: address.addressId,
          defaultsRevision: revision,
          operation: "setDefaultBilling",
        };
  }
  return isDefault
    ? { defaultsRevision: revision, operation: "clearDefaultDelivery" }
    : {
        addressId: address.addressId,
        defaultsRevision: revision,
        operation: "setDefaultDelivery",
      };
};

const AddressBookHeader = ({
  description,
  heading,
  headingId,
  hideHeading,
}: {
  readonly description: string | undefined;
  readonly heading: string | undefined;
  readonly headingId: string;
  readonly hideHeading: boolean;
}) => {
  const copy = useDictionary().account.addresses;
  if (hideHeading) {
    return null;
  }
  return (
    <>
      <h2
        className="mb-(--dimension-16) text-(length:--sf-account-section-size) font-bold"
        id={headingId}
      >
        {heading ?? copy.title}
      </h2>
      <p className="mb-(--dimension-24) text-(--sf-account-muted)">
        {description ?? copy.description}
      </p>
    </>
  );
};

const AddressBookMessages = ({
  disabled,
  loadFailed,
  loading,
  onRetry,
}: {
  readonly disabled: boolean;
  readonly loadFailed: boolean;
  readonly loading: boolean;
  readonly onRetry: () => void;
}) => {
  const copy = useDictionary().account.addresses;
  return (
    <>
      {loading && <p>{copy.loading}</p>}
      {!loading && loadFailed && (
        <>
          <p role="alert">{copy.loadFailed}</p>
          <Button
            appearance="outline"
            disabled={disabled}
            onClick={onRetry}
            severity="secondary"
            size="sm"
            type="button"
          >
            {copy.retry}
          </Button>
        </>
      )}
    </>
  );
};

const AddressBookList = ({
  book,
  confirmDeleteId,
  manage,
  onChangeDefault,
  onDeleteCancel,
  onDeleteConfirm,
  onDeleteRequest,
  onEdit,
  pending,
}: {
  readonly book: AddressBook;
  readonly confirmDeleteId: string | null;
  readonly manage: boolean;
  readonly onChangeDefault: (address: SavedAddress, purpose: "billing" | "delivery") => void;
  readonly onDeleteCancel: () => void;
  readonly onDeleteConfirm: (address: SavedAddress) => void;
  readonly onDeleteRequest: (id: string) => void;
  readonly onEdit: (address: SavedAddress) => void;
  readonly pending: string | null;
}) => {
  const copy = useDictionary().account.addresses;
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  if (book.addresses.length === 0) {
    return <p>{copy.empty}</p>;
  }
  return (
    <ul className="grid gap-(--dimension-16)" data-account-address-list>
      {book.addresses.map((address) => (
        <AddressCard
          address={address}
          confirmDeleteId={confirmDeleteId}
          copy={copy}
          defaults={book.defaults}
          key={address.addressId}
          locale={locale}
          manage={manage}
          onChangeDefault={onChangeDefault}
          onDeleteCancel={onDeleteCancel}
          onDeleteConfirm={onDeleteConfirm}
          onDeleteRequest={onDeleteRequest}
          onEdit={onEdit}
          pending={pending}
        />
      ))}
    </ul>
  );
};

const AddressBookEditor = ({
  countries,
  disabled,
  editing,
  manage,
  onEditClose,
  onStartAdd,
  onSubmit,
}: {
  readonly countries: readonly string[];
  readonly disabled: boolean;
  readonly editing: { readonly address: SavedAddress | null } | null;
  readonly manage: boolean;
  readonly onEditClose: () => void;
  readonly onStartAdd: () => void;
  readonly onSubmit: (draft: AddressBookCommandDraft) => Promise<boolean>;
}) => {
  const copy = useDictionary().account.addresses;
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  if (!manage) {
    return null;
  }
  if (editing === null) {
    return (
      <Button
        className="mt-(--dimension-24)"
        disabled={disabled}
        onClick={onStartAdd}
        severity="primary"
        size="sm"
        type="button"
      >
        {copy.add}
      </Button>
    );
  }
  return (
    <AddressForm
      address={editing.address}
      copy={copy}
      countries={countries}
      disabled={disabled}
      initialCountry={countries[0] ?? ""}
      key={editing.address?.addressId ?? "new"}
      locale={locale}
      onCancel={onEditClose}
      onSubmit={onSubmit}
    />
  );
};

/**
 * The signed-in customer's own saved addresses: the same Commerce Portal address book checkout uses, with
 * additions, edits, removals and the billing and delivery defaults.
 */
export const CustomerAddressBook = ({
  description,
  endpoint = "/api/ontos/account/address-book",
  heading,
  headingId = "address-book-heading",
  hideHeading = false,
  initial,
  manage = true,
  requestContext,
}: {
  readonly description?: string;
  readonly endpoint?: string;
  readonly heading?: string;
  readonly headingId?: string;
  readonly hideHeading?: boolean;
  readonly initial: CustomerAddressBookInitial;
  readonly manage?: boolean;
  readonly requestContext?: Readonly<Record<string, string>>;
}) => {
  const copy = useDictionary().account.addresses;
  const countries = useMarketCountries();
  const [state, dispatch] = useReducer(reduce, initial, initialState);
  const busy = useRef(false);
  const request = useRef<{ readonly identity: string; readonly operationId: string } | null>(null);

  const loadBook = async () => {
    dispatch({ type: "loadStart" });
    const loaded = await fetchAddressBook(endpoint, requestContext);
    if (loaded === null) {
      dispatch({ type: "loadFailed" });
    } else {
      dispatch({ book: loaded, type: "loadSuccess" });
    }
  };

  const runCommand = async (
    command: AddressBookCommandDraft,
    pendingKey: string,
    successMessage: string,
  ): Promise<boolean> => {
    if (busy.current) {
      return false;
    }
    busy.current = true;
    dispatch({ pending: pendingKey, type: "pending" });
    dispatch({ message: "", type: "saved" });
    dispatch({ message: "", type: "actionError" });
    const identity = JSON.stringify(command);
    if (request.current?.identity !== identity) {
      request.current = { identity, operationId: crypto.randomUUID() };
    }
    const payload = {
      ...requestContext,
      ...command,
      operationId: request.current.operationId,
    };
    let ok = false;
    try {
      const response = await fetch(endpoint, {
        body: JSON.stringify(payload),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok) {
        request.current = null;
        const refreshed = await fetchAddressBook(endpoint, requestContext);
        if (refreshed !== null) {
          dispatch({ book: refreshed, type: "bookUpdated" });
        }
        dispatch({ message: successMessage, type: "saved" });
        ok = true;
      } else {
        dispatch({
          message: addressMessage(await readJson(response), copy.actionFailed),
          type: "actionError",
        });
        if (response.status === 409 || response.status === 422) {
          request.current = null;
          const refreshed = await fetchAddressBook(endpoint, requestContext);
          if (refreshed !== null) {
            dispatch({ book: refreshed, type: "bookUpdated" });
          }
        }
      }
    } catch {
      dispatch({ message: copy.actionFailed, type: "actionError" });
    }
    busy.current = false;
    dispatch({ pending: null, type: "pending" });
    return ok;
  };

  const saveAddress = async (draft: AddressBookCommandDraft): Promise<boolean> => {
    const ok = await runCommand(draft, "form", copy.saved);
    if (ok) {
      dispatch({ type: "editClose" });
    }
    return ok;
  };

  const removeAddress = async (address: SavedAddress) => {
    const ok = await runCommand(
      { addressId: address.addressId, operation: "remove", revision: address.revision },
      `remove:${address.addressId}`,
      copy.removed,
    );
    if (ok) {
      dispatch({ id: null, type: "deleteConfirm" });
    }
  };

  const changeDefault = async (address: SavedAddress, purpose: "billing" | "delivery") => {
    const defaults = state.book?.defaults;
    const current = purpose === "billing" ? defaults?.billing : defaults?.delivery;
    const isDefault = current === address.addressId;
    const command = defaultCommand(address, purpose, defaults, isDefault);
    if (command === null) {
      return;
    }
    await runCommand(
      command,
      `${purpose}:${address.addressId}`,
      isDefault ? copy.defaultCleared : copy.defaultSaved,
    );
  };

  const disabled = state.pending !== null;
  const showBook = !state.loading && !state.loadFailed && state.book !== null;

  return (
    <section
      aria-label={hideHeading ? (heading ?? copy.title) : undefined}
      aria-labelledby={hideHeading ? undefined : headingId}
      className={`${hideHeading ? "" : "mt-(--dimension-40) "}max-w-(--sf-account-field-width)`}
      data-account-address-book
    >
      <AddressBookHeader
        description={description}
        heading={heading}
        headingId={headingId}
        hideHeading={hideHeading}
      />
      {state.actionError !== "" && (
        <p className="mb-(--dimension-16)" role="alert">
          {state.actionError}
        </p>
      )}
      {state.savedMessage !== "" && (
        <output className="mb-(--dimension-16) block">{state.savedMessage}</output>
      )}
      <AddressBookMessages
        disabled={disabled}
        loadFailed={state.loadFailed}
        loading={state.loading}
        onRetry={() => {
          void loadBook();
        }}
      />
      {showBook && state.book !== null && (
        <>
          <AddressBookList
            book={state.book}
            confirmDeleteId={state.confirmDeleteId}
            manage={manage}
            onChangeDefault={(item, purpose) => {
              void changeDefault(item, purpose);
            }}
            onDeleteCancel={() => dispatch({ id: null, type: "deleteConfirm" })}
            onDeleteConfirm={(item) => {
              void removeAddress(item);
            }}
            onDeleteRequest={(id) => dispatch({ id, type: "deleteConfirm" })}
            onEdit={(item) => dispatch({ editing: { address: item }, type: "editStart" })}
            pending={state.pending}
          />
          <AddressBookEditor
            countries={countries}
            disabled={disabled}
            editing={state.editing}
            manage={manage}
            onEditClose={() => dispatch({ type: "editClose" })}
            onStartAdd={() => dispatch({ editing: { address: null }, type: "editStart" })}
            onSubmit={saveAddress}
          />
        </>
      )}
    </section>
  );
};
