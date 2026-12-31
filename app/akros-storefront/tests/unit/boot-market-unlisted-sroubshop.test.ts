import { it } from "@rstest/core";
import { expectClosedWithoutMarket } from "../support/boot-shop";

it("sroubshop stays closed when OntOS lists no market, whatever its pages answer", async () => {
  await expectClosedWithoutMarket("sroubshop");
}, 25_000);
