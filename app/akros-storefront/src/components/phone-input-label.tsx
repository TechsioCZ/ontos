"use client";
import type { ComponentProps } from "react";
import { PhoneInput } from "@techsio/ui-kit/molecules/phone-input";
import { useRequiredLabel } from "@/components/form-controls";

/** `PhoneInput.Label` of a required `PhoneInput`. Apart from the other controls: it brings the phone-number library. */
export const PhoneInputLabel = (props: ComponentProps<typeof PhoneInput.Label>) => (
  <PhoneInput.Label requiredLabel={useRequiredLabel()} {...props} />
);
