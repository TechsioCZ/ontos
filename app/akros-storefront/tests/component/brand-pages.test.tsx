import "next/dist/client/app-bootstrap";

import { afterEach, expect, it, rstest } from "@rstest/core";
import ManufacturingPage, {
  generateMetadata as manufacturingMetadata,
} from "@/app/kategorie/akroscz-vyroba/page";
import { nextRequest } from "../support/next-request";

const inRequest = async <T,>(operation: () => T): Promise<Awaited<T>> => {
  const context = nextRequest("https://shop.test/cs", {
    headers: {
      host: "shop.test",
      "x-akros-market-locale": "cs",
      "x-forwarded-proto": "https",
    },
  });
  try {
    return await context.run(operation);
  } finally {
    await context.close();
  }
};

afterEach(() => {
  rstest.unstubAllEnvs();
});

it("answers 404 and omits AKROS manufacturing metadata on Sroubshop", async () => {
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  await expect(inRequest(() => ManufacturingPage())).rejects.toMatchObject({
    digest: "NEXT_HTTP_ERROR_FALLBACK;404",
  });
  expect(await inRequest(() => manufacturingMetadata())).toEqual({});
});
