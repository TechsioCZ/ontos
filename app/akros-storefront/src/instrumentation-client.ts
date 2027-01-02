import { sameStaffSession } from "@/lib/staff-session";

// Next runs this before hydration. Load the cart code only for a signed-in cart document.
const start = async () => {
  const { startCartDocument } = await import("@/features/account/header-session");
  startCartDocument();
};
if (document.body?.dataset.sfCartQuote !== undefined && sameStaffSession()) {
  // If the chunk isn't available, the first subscription still owns the read.
  void Promise.allSettled([start()]);
}
