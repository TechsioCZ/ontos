"use client";
import type { ErrorInfo } from "next/error";
import { useTransition } from "react";
import { useOptionalBrand } from "@/brand/brand-context";
import { Unavailable } from "@/ontos/unavailable";

/** The category's data is read again, once per click: the button waits until the page or its failure is here. */
const CategoryError = ({ retry }: Pick<ErrorInfo, "retry">) => {
  const [pending, startTransition] = useTransition();
  return (
    <Unavailable
      pending={pending}
      reset={() => startTransition(retry)}
      storeName={useOptionalBrand()?.name}
    />
  );
};

export default CategoryError;
