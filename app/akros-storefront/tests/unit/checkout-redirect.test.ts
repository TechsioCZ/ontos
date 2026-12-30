import { expect, it } from "@rstest/core";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { GET } from "@/app/pokladna/route";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { nextRequest } from "../support/next-request";

it("sends the old checkout address to the delivery step without rendering a page", async () => {
  const context = nextRequest("http://shop.test/pokladna", {
    headers: { [MARKET_LOCALE_HEADER]: "cs" },
  });
  let target: string | null = null;
  try {
    await context.run(async () => await GET());
  } catch (error) {
    target = isRedirectError(error) ? getURLFromRedirectError(error) : null;
  } finally {
    await context.close();
  }
  expect(target).toBe("/cs/kosik/doprava-platba");
});
