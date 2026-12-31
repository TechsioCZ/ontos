import { it } from "@rstest/core";
import { CZECH_MISSING, expectSlovakOpening } from "../support/boot-shop";

it("ŠroubShop opens in its live Slovak market while the Czech one is missing", async () => {
  await expectSlovakOpening(CZECH_MISSING);
}, 20_000);
