import { it } from "@rstest/core";
import { expectUnavailableOpening } from "../support/boot-shop";

it("akros opens with its unavailable page when OntOS says that its market is suspended", async () => {
  await expectUnavailableOpening("akros", "/cs", new Response("error", { status: 500 }));
}, 20_000);
