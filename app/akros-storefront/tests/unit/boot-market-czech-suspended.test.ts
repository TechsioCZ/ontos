import { it } from "@rstest/core";
import { CZECH_SUSPENDED, expectSlovakOpening } from "../support/boot-shop";

it("ŠroubShop opens in its live Slovak market while the Czech one is suspended", async () => {
  await expectSlovakOpening(CZECH_SUSPENDED);
}, 20_000);
