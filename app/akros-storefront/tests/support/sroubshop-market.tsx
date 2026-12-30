import type { ComponentProps } from "react";
import { SroubshopMarketProvider } from "@/sroubshop/market-provider";

type Props = ComponentProps<typeof SroubshopMarketProvider>;
const noOtherMarkets: Props["live"] = [];

/** A ŠroubShop document in its market's language; without `live` it has no market switcher. */
export const SroubshopMarket = ({
  live = noOtherMarkets,
  ...props
}: Omit<Props, "live"> & Partial<Pick<Props, "live">>) => (
  <SroubshopMarketProvider {...props} live={live} />
);
