import type { toaster } from "@techsio/ui-kit/molecules/toast";

type Toaster = typeof toaster;

/**
 * The kit's message code loads with the first message. If that download fails, only the message is lost: the action it
 * reports is already done, so the caller must not treat it as failed.
 */
const withToaster = async (send: (toaster: Toaster) => void) => {
  const kit = await import("@techsio/ui-kit/molecules/toast").catch(() => null);
  if (kit) {
    send(kit.toaster);
  }
};

/** Shows a pop-up message in the area `CartNotifications` renders; it waits there until the area is ready. */
export const showMessage = (message: Parameters<Toaster["create"]>[0]) => {
  void withToaster((toaster) => {
    toaster.create(message);
  });
};
export const dismissMessage = (id: string) => {
  void withToaster((toaster) => {
    toaster.dismiss(id);
  });
};
export const removeMessage = (id: string) => {
  void withToaster((toaster) => {
    toaster.remove(id);
  });
};
