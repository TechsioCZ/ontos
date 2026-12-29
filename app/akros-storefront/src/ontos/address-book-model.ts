import { Option, Schema } from "effect";

const text300 = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const trimmedText300 = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const AddressPurposeSchema = Schema.Literals(["BILLING", "DELIVERY"]);
export type AddressPurpose = typeof AddressPurposeSchema.Type;

const AddressPurposesSchema = Schema.Array(AddressPurposeSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
  Schema.makeFilter((purposes) =>
    new Set(purposes).size === purposes.length ? undefined : "Address purposes must be unique",
  ),
);

export const PostalAddressSchema = Schema.Struct({
  addressLine1: trimmedText300,
  addressLine2: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  city: trimmedText300,
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: trimmedText300,
  region: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
});
export type PostalAddress = typeof PostalAddressSchema.Type;

export const SavedAddressSchema = Schema.Struct({
  addressId: text300,
  label: Schema.optionalKey(text300),
  postalAddress: Schema.optionalKey(PostalAddressSchema),
  purposes: AddressPurposesSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  source: Schema.Literals(["PARTY", "STOREFRONT"]),
});
export type SavedAddress = typeof SavedAddressSchema.Type;

export const AddressDefaultsSchema = Schema.Struct({
  billing: Schema.optionalKey(text300),
  delivery: Schema.optionalKey(text300),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type AddressDefaults = typeof AddressDefaultsSchema.Type;

export const AddressBookSchema = Schema.Struct({
  addresses: Schema.Array(SavedAddressSchema),
  defaults: AddressDefaultsSchema,
});
export type AddressBook = typeof AddressBookSchema.Type;

const operationId = Schema.String.check(Schema.isUUID());
const addressId = text300;
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const defaultsRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const addressWrite = {
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  postalAddress: PostalAddressSchema,
  purposes: AddressPurposesSchema,
};

export const AddressBookCommandSchema = Schema.Union([
  Schema.Struct({ operation: Schema.Literal("add"), operationId, ...addressWrite }),
  Schema.Struct({
    addressId,
    operation: Schema.Literal("update"),
    operationId,
    revision,
    ...addressWrite,
  }),
  Schema.Struct({
    addressId,
    operation: Schema.Literal("remove"),
    operationId,
    revision,
  }),
  Schema.Struct({
    addressId,
    defaultsRevision,
    operation: Schema.Literal("setDefaultBilling"),
    operationId,
  }),
  Schema.Struct({
    addressId,
    defaultsRevision,
    operation: Schema.Literal("setDefaultDelivery"),
    operationId,
  }),
  Schema.Struct({
    defaultsRevision,
    operation: Schema.Literal("clearDefaultBilling"),
    operationId,
  }),
  Schema.Struct({
    defaultsRevision,
    operation: Schema.Literal("clearDefaultDelivery"),
    operationId,
  }),
]);
export type AddressBookCommand = typeof AddressBookCommandSchema.Type;
type DistributiveOmit<Value, Key extends PropertyKey> = Value extends unknown
  ? Omit<Value, Key>
  : never;
export type AddressBookCommandDraft = DistributiveOmit<AddressBookCommand, "operationId">;

export interface AddressFormValues {
  readonly addressLine1: string;
  readonly addressLine2: string;
  readonly billing: boolean;
  readonly city: string;
  readonly countryCode: string;
  readonly delivery: boolean;
  readonly label: string;
  readonly postalCode: string;
}

export type AddressFormField =
  | "addressLine1"
  | "addressLine2"
  | "city"
  | "countryCode"
  | "label"
  | "postalCode"
  | "purposes";

export type AddressFormIssue = "required" | "tooLong" | "invalidCountry" | "purposeRequired";
export interface AddressFormErrors {
  addressLine1?: AddressFormIssue;
  addressLine2?: AddressFormIssue;
  city?: AddressFormIssue;
  countryCode?: AddressFormIssue;
  label?: AddressFormIssue;
  postalCode?: AddressFormIssue;
  purposes?: AddressFormIssue;
}

export const emptyAddressForm = (countryCode = ""): AddressFormValues => ({
  addressLine1: "",
  addressLine2: "",
  billing: true,
  city: "",
  countryCode,
  delivery: true,
  label: "",
  postalCode: "",
});

export const addressFormFromSaved = (address: SavedAddress): AddressFormValues => ({
  addressLine1: address.postalAddress?.addressLine1 ?? "",
  addressLine2: address.postalAddress?.addressLine2 ?? "",
  billing: address.purposes.includes("BILLING"),
  city: address.postalAddress?.city ?? "",
  countryCode: address.postalAddress?.countryCode ?? "",
  delivery: address.purposes.includes("DELIVERY"),
  label: address.label ?? "",
  postalCode: address.postalAddress?.postalCode ?? "",
});

export const validateAddressForm = (values: AddressFormValues, countries: readonly string[]) => {
  const errors: AddressFormErrors = {};
  if (values.label.trim().length > 300) {
    errors.label = "tooLong";
  }
  if (values.addressLine1.trim() === "") {
    errors.addressLine1 = "required";
  } else if (values.addressLine1.trim().length > 300) {
    errors.addressLine1 = "tooLong";
  }
  if (values.addressLine2.trim().length > 300) {
    errors.addressLine2 = "tooLong";
  }
  if (values.city.trim() === "") {
    errors.city = "required";
  } else if (values.city.trim().length > 300) {
    errors.city = "tooLong";
  }
  if (values.postalCode.trim() === "") {
    errors.postalCode = "required";
  } else if (values.postalCode.trim().length > 300) {
    errors.postalCode = "tooLong";
  }
  if (values.countryCode.trim() === "") {
    errors.countryCode = "required";
  } else if (
    (countries.length > 0 && !countries.includes(values.countryCode)) ||
    !/^[A-Z]{2}$/u.test(values.countryCode)
  ) {
    errors.countryCode = "invalidCountry";
  }
  if (!values.billing && !values.delivery) {
    errors.purposes = "purposeRequired";
  }
  return errors;
};

const trimmedOptional = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

export const postalAddressFromForm = (values: AddressFormValues): PostalAddress => {
  const base: PostalAddress = {
    addressLine1: values.addressLine1.trim(),
    city: values.city.trim(),
    countryCode: values.countryCode,
    postalCode: values.postalCode.trim(),
  };
  const addressLine2 = trimmedOptional(values.addressLine2);
  return addressLine2 === undefined ? base : { ...base, addressLine2 };
};

export const purposesFromForm = (values: AddressFormValues): readonly AddressPurpose[] => {
  const purposes: AddressPurpose[] = [];
  if (values.billing) {
    purposes.push("BILLING");
  }
  if (values.delivery) {
    purposes.push("DELIVERY");
  }
  return purposes;
};

const decodeAddressBook = Schema.decodeUnknownOption(AddressBookSchema);
export const addressBookFromUnknown = (value: Schema.Json): AddressBook | null =>
  Option.getOrNull(decodeAddressBook(value));

const cleanPostalAddress = (postalAddress: PostalAddress): PostalAddress => {
  const { addressLine2: rawLine2, region: rawRegion, ...postal } = postalAddress;
  const addressLine2 = trimmedOptional(rawLine2);
  const withLine2 = addressLine2 === undefined ? postal : { ...postal, addressLine2 };
  const region = trimmedOptional(rawRegion);
  return region === undefined ? withLine2 : { ...withLine2, region };
};

type AddressWriteCommand = Extract<AddressBookCommand, { operation: "add" | "update" }>;
const cleanAddressWrite = (command: AddressWriteCommand): AddressWriteCommand => {
  const { label: rawLabel, postalAddress, ...rest } = command;
  const base = { ...rest, postalAddress: cleanPostalAddress(postalAddress) };
  const label = trimmedOptional(rawLabel);
  return label === undefined ? base : { ...base, label };
};

const decodeCommand = Schema.decodeUnknownOption(AddressBookCommandSchema);

/** Whitelists the browser payload to the commands the storefront owns and normalizes optional text. */
export const addressBookCommandInput = (value: Schema.Json): AddressBookCommand | null => {
  const decoded = Option.getOrNull(decodeCommand(value));
  if (decoded === null) {
    return null;
  }
  if (decoded.operation === "add" || decoded.operation === "update") {
    return cleanAddressWrite(decoded);
  }
  return decoded;
};
