import { sameStaffSession } from "@/lib/staff-session";

// Next runs this before hydration. Load the request code only for a signed-in cart document.
const start = async () => {
  const { startCartDocument } = await import("@/features/cart/cart-document");
  startCartDocument();
};
if (document.body?.dataset.sfCartQuote !== undefined && sameStaffSession()) {
  // If the chunk isn't available, the first subscription still owns the read.
  void Promise.allSettled([start()]);
}
