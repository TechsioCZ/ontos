import { randomUUID } from "node:crypto";
import { settleBrowser } from "../support/browser";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";
import { PasswordRequestForm, PasswordResetForm } from "@/components/password-reset-form";

let network: Awaited<ReturnType<typeof serveHttp>>;
let accountResponse: Response;
beforeEach(async () => {
  accountResponse = Response.json({ outcome: "ACCOUNT_RECOVERY_STARTED" });
  network = await serveHttp((request) => {
    if (new URL(request.url).pathname !== "/api/ontos/account" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    return accountResponse.clone();
  });
  browserAt(network.origin);
});
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
const fill = (id: string, value: string) => {
  const field = document.querySelector(`#${id}`);
  if (field === null) {
    throw new Error(`Missing form field: ${id}`);
  }
  fireEvent.change(field, { target: { value } });
};

describe("password recovery forms", () => {
  it("requests the reset link for the typed e-mail and confirms without revealing the account", async () => {
    render(<PasswordRequestForm />);

    fill("reset-request-email", "real@example.test");
    fireEvent.click(screen.getByRole("button", { name: "Odeslat odkaz" }));

    expect(await screen.findByText(/odeslali jsme na něj odkaz/u)).toBeDefined();
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    expect(network.requests[0]?.url).toBe(`${network.origin}/api/ontos/account`);
    expect(network.requests[0]?.method).toBe("POST");
    expect(await network.requests[0]?.json()).toEqual({
      email: "real@example.test",
      operation: "request-password-reset",
    });
  });

  it("shows the owner's rate-limit message and keeps the form available", async () => {
    accountResponse = Response.json(
      { message: "Příliš mnoho pokusů. Zkuste to prosím později." },
      { status: 429 },
    );
    render(<PasswordRequestForm />);

    fill("reset-request-email", "real@example.test");
    fireEvent.click(screen.getByRole("button", { name: "Odeslat odkaz" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Příliš mnoho pokusů");
    expect(screen.getByRole("button", { name: "Odeslat odkaz" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("refuses mismatched new passwords before sending anything", async () => {
    render(<PasswordResetForm />);

    const newPassword = randomUUID();
    fill("reset-new-password", newPassword);
    fill("reset-password-confirm", `different-${newPassword}`);
    fireEvent.click(screen.getByRole("button", { name: "Uložit nové heslo" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Hesla se neshodují."),
    );
    await settleBrowser();
    expect(network.requests).toHaveLength(0);
  });

  it("sets the new password through the account transport and confirms completion", async () => {
    accountResponse = Response.json({ outcome: "PASSWORD_RESET_COMPLETED" });
    render(<PasswordResetForm />);

    const newPassword = randomUUID();
    fill("reset-new-password", newPassword);
    fill("reset-password-confirm", newPassword);
    fireEvent.click(screen.getByRole("button", { name: "Uložit nové heslo" }));

    expect(await screen.findByText(/Nové heslo je nastaveno/u)).toBeDefined();
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    expect(network.requests[0]?.url).toBe(`${network.origin}/api/ontos/account`);
    expect(network.requests[0]?.method).toBe("POST");
    expect(await network.requests[0]?.json()).toEqual({
      newPassword,
      operation: "reset-password",
      passwordConfirmation: newPassword,
    });
  });
});
