"use client";
import { useOptionalBrand } from "@/brand/brand-context";
import { Unavailable } from "@/ontos/unavailable";

const ErrorPage = ({ reset }: { reset: () => void }) => (
  <Unavailable reset={reset} storeName={useOptionalBrand()?.name} />
);

export default ErrorPage;
