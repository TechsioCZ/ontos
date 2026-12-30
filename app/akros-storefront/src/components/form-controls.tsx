"use client";
// UI-kit form controls that mark a required field with "*" and read a hidden text after it for screen readers.
// The kit's text is English; these give it the market language once, so forms import the controls from here.
// Labels of phone and radio fields have their own files: what this file imports is loaded by every page with a form.
import type { ComponentProps } from "react";
import { Combobox as KitCombobox } from "@techsio/ui-kit/molecules/combobox";
import type { ComboboxProps } from "@techsio/ui-kit/molecules/combobox";
import { FormInput as KitFormInput } from "@techsio/ui-kit/molecules/form-input";
import { FormTextarea as KitFormTextarea } from "@techsio/ui-kit/molecules/form-textarea";
import { useDictionary } from "@/ontos/market-context";

export const useRequiredLabel = () => useDictionary().forms.requiredLabel;

export const FormInput = (props: ComponentProps<typeof KitFormInput>) => (
  <KitFormInput requiredLabel={useRequiredLabel()} {...props} />
);

export const FormTextarea = (props: ComponentProps<typeof KitFormTextarea>) => (
  <KitFormTextarea requiredLabel={useRequiredLabel()} {...props} />
);

export const Combobox = <T = unknown,>(props: ComboboxProps<T>) => (
  <KitCombobox requiredLabel={useRequiredLabel()} {...props} />
);
