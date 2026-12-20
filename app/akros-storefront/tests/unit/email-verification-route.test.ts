import { expect, it } from "@rstest/core";
import { GET } from "@/app/commerce-customer-context-api/api/portal-auth/verify-email/route";

it.each(
  ["http://localhost:3070", "https://ontos-stage-akros.web-revolution.cz"].flatMap((origin) =>
    ["", "token=", "token=a&token=b", `token=${"a".repeat(2049)}`].map((query) => ({
      origin,
      query,
    })),
  ),
)(
  "rejects malformed mail links at $origin with $query without calling the owner or following a callback",
  async ({ origin, query }) => {
    const response = await GET(
      new Request(
        `${origin}/commerce-customer-context-api/api/portal-auth/verify-email?${query}&callbackURL=https://evil.example.test`,
      ),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${origin}/overeni-emailu?stav=neplatne`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.has("set-cookie")).toBe(false);
  },
);
