import { describe, expect, it } from "@rstest/core";
import { guard } from "@/ontos/http";

const sent = (shown: string | null, held: string | null) => {
  const request = new Request("https://shop.example/api/ontos/orders", {
    body: "{}",
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  request.headers.set("host", "shop.example");
  if (shown !== null) {
    request.headers.set("x-akros-staff-session", shown);
  }
  if (held !== null) {
    request.headers.set("cookie", `commerce-portal.session_token=x; akros-staff-session=${held}`);
  }
  return () => guard(request);
};

describe("writes of a page shown for another staff session", () => {
  it.each([
    ["a second customer opened in another tab", "first", "second"],
    ["a tab from before the staff session", null, "first"],
    ["a tab whose staff session ended", "first", null],
  ])("refuses %s", (_case, shown, held) => {
    expect(sent(shown, held)).toThrow("Přihlášení v tomto prohlížeči se mezitím změnilo");
  });

  it("admits the page of the current session, and every ordinary shopper", () => {
    expect(sent("first", "first")).not.toThrow();
    expect(sent(null, null)).not.toThrow();
  });
});
