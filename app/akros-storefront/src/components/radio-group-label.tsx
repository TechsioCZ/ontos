"use client";
import type { ComponentProps } from "react";
import { RadioGroup } from "@techsio/ui-kit/molecules/radio-group";
import { useRequiredLabel } from "@/components/form-controls";

/** `RadioGroup.Label` of a required `RadioGroup`. */
export const RadioGroupLabel = (props: ComponentProps<typeof RadioGroup.Label>) => (
  <RadioGroup.Label requiredLabel={useRequiredLabel()} {...props} />
);
