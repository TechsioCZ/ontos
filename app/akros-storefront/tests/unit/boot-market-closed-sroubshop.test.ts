import { it } from "@rstest/core";
import { expectUnavailableOpening } from "../support/boot-shop";

it("sroubshop opens with its unavailable page when OntOS says that its market is suspended", async () => {
  await expectUnavailableOpening("sroubshop", "/cs", new Response("<html>unavailable</html>"));
}, 20_000);
