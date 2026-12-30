"use client";
// The only ŠroubShop code the shared pages import for the browser. Each part is its own chunk, loaded when ŠroubShop
// renders it, so an AKROS visitor never downloads the other languages, their page words or the market switcher.
import dynamic from "next/dynamic";
import type { SroubshopMarketProps } from "./market-provider";
import type { MarketGateProps } from "./market-gate";

export const SroubshopMarketProvider = dynamic<SroubshopMarketProps>(async () => {
  const { SroubshopMarketProvider: Provider } = await import("./market-provider");
  return Provider;
});
export const SroubshopMarketGate = dynamic<MarketGateProps>(async () => {
  const { MarketGatePage } = await import("./market-gate");
  return MarketGatePage;
});
export const SroubshopGlobalError = dynamic<{ locale: string; reset: () => void }>(async () => {
  const { TranslatedGlobalError } = await import("./global-error");
  return TranslatedGlobalError;
});
