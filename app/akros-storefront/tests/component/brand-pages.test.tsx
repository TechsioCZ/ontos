import "next/dist/client/app-bootstrap";
import { constVoid } from "effect/Function";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import ManufacturingPage, {
  generateMetadata as manufacturingMetadata,
} from "@/app/kategorie/akroscz-vyroba/page";
import GlobalError from "@/app/global-error";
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
  cleanup();
  rstest.unstubAllEnvs();
});

describe("brand pages", () => {
  it("answers 404 for the AKROS manufacturing page", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    await expect(inRequest(() => ManufacturingPage())).rejects.toThrow(
      "NEXT_HTTP_ERROR_FALLBACK;404",
    );
    expect(await inRequest(() => manufacturingMetadata())).toEqual({});
  });

  it("shows no brand when the root layout itself failed", () => {
    const markup = render(<GlobalError reset={constVoid} />, {
      container: document.createElement("html"),
    }).container.getHTML();
    expect(markup).not.toMatch(/akros|šroubshop/iu);
  });
});
