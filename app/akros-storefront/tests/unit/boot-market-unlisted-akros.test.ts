import { it } from "@rstest/core";
import { expectClosedWithoutMarket } from "../support/boot-shop";

it("akros stays closed when OntOS lists no market, whatever its pages answer", async () => {
  await expectClosedWithoutMarket("akros");
}, 25_000);
