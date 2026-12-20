import { settleBrowser } from "../support/browser";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { SubmitEvent } from "react";
import { Schema } from "effect";
import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";
import {
  PasswordChangeRefusedError,
  requestPasswordChange,
} from "@/features/account/password-change-request";
import type { ChangePassword } from "@/features/account/password-change-request";
import { PasswordChange } from "@/features/account/password-change";

const current = "current-password-1";
const fresh = "example-password-12";
const hasCurrentPassword = Schema.is(Schema.Struct({ currentPassword: Schema.String }));

const field = (id: string) => {
  const input = document.querySelector<HTMLInputElement>(`input#${id}`);
  if (!input) {
    throw new Error(id);
  }
  return input;
};
describe("password change frontend", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;

  beforeEach(async () => {
    network = await serveHttp(async (request) => {
      if (
        new URL(request.url).pathname !== "/api/ontos/account/password" ||
        request.method !== "POST"
      ) {
        return new Response("Unknown endpoint", { status: 404 });
      }
      const payload: unknown = await request.json();
      if (hasCurrentPassword(payload) && payload.currentPassword === "wrong") {
        return Response.json({ message: "Současné heslo nesouhlasí." }, { status: 400 });
      }
      return Response.json({ outcome: "PASSWORD_CHANGED" });
    });
    browserAt(network.origin);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    await network.idle();
    await network.close();
  });
  it("validates the current password, the new password and its confirmation without submitting the parent", async () => {
    const onSubmit = rstest.fn<(e: SubmitEvent<HTMLFormElement>) => void>((e) =>
      e.preventDefault(),
    );
    const changePassword = rstest.fn<ChangePassword>().mockImplementation(async () => {});
    render(
      <form onSubmit={onSubmit}>
        <PasswordChange changePassword={changePassword} />
      </form>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button"));
    expect(field("account-password-current").getAttribute("aria-invalid")).toBe("true");
    expect(field("account-password").getAttribute("aria-invalid")).toBe("true");
    await user.type(field("account-password-current"), current);
    await user.type(field("account-password"), fresh);
    await user.type(field("account-password-confirmation"), "different{Enter}");
    expect(field("account-password-confirmation").getAttribute("aria-invalid")).toBe("true");
    await settleBrowser();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(changePassword).not.toHaveBeenCalled();
  });
  it("submits the current and new password, and clears them only after the owner confirms", async () => {
    const changePassword = rstest
      .fn<ChangePassword>()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementation(async () => {});
    render(<PasswordChange changePassword={changePassword} />);
    const user = userEvent.setup();
    const currentInput = field("account-password-current");
    const input = field("account-password");
    await user.type(currentInput, current);
    await user.type(input, fresh);
    await user.type(field("account-password-confirmation"), fresh);
    await user.click(screen.getByRole("button"));
    await screen.findByRole("status");
    expect(currentInput.value).toBe(current);
    expect(input.value).toBe(fresh);
    await user.click(screen.getByRole("button"));
    await waitFor(() => expect(input.value).toBe(""));
    expect(currentInput.value).toBe("");
    await settleBrowser();
    expect(changePassword).toHaveBeenNthCalledWith(1, {
      currentPassword: current,
      newPassword: fresh,
    });
    expect(changePassword).toHaveBeenNthCalledWith(2, {
      currentPassword: current,
      newPassword: fresh,
    });
  });
  it("shows the owner's own explanation for a refused current password and never stores credentials", async () => {
    localStorage.setItem("unrelated-setting", "keep-local");
    sessionStorage.setItem("unrelated-setting", "keep-session");
    const changePassword = rstest
      .fn<ChangePassword>()
      .mockRejectedValue(new PasswordChangeRefusedError("Současné heslo nesouhlasí."));
    render(<PasswordChange changePassword={changePassword} />);
    const user = userEvent.setup();
    await user.type(field("account-password-current"), current);
    await user.type(field("account-password"), fresh);
    await user.type(field("account-password-confirmation"), fresh);
    await user.click(screen.getByRole("button"));
    await screen.findByRole("status");
    expect(changePassword).toHaveBeenCalledOnce();
    await settleBrowser();
    expect(localStorage).toHaveLength(1);
    expect(localStorage.getItem("unrelated-setting")).toBe("keep-local");
    expect(sessionStorage).toHaveLength(1);
    expect(sessionStorage.getItem("unrelated-setting")).toBe("keep-session");
  });
  it("posts only the two passwords and turns a refusal into a typed error", async () => {
    await requestPasswordChange({ currentPassword: current, newPassword: fresh });
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    const [request] = network.requests;
    expect(new URL(request.url).pathname).toBe("/api/ontos/account/password");
    expect(request.method).toBe("POST");
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(await request.json()).toEqual({ currentPassword: current, newPassword: fresh });
    await expect(
      requestPasswordChange({ currentPassword: "wrong", newPassword: fresh }),
    ).rejects.toBeInstanceOf(PasswordChangeRefusedError);
    await settleBrowser();
    expect(network.requests).toHaveLength(2);
    expect(await network.requests[1].json()).toEqual({
      currentPassword: "wrong",
      newPassword: fresh,
    });
  });
});
