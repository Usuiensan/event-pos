import type { ProductDefinition } from "@event-pos/contracts";

export type RegisterKeyboardAction =
  | "ignore"
  | "clear-payment-input"
  | "next-transaction"
  | "finish-zero-cash"
  | "finish-cash-input";

export function registerKeyboardAction({
  key,
  inputBuffer,
  checkoutLocked,
  total,
  showPayment,
}: {
  key: string;
  inputBuffer: string;
  checkoutLocked: boolean;
  total: number;
  showPayment: boolean;
}): RegisterKeyboardAction {
  if (checkoutLocked && key === "Enter") return "next-transaction";
  if ((showPayment || inputBuffer) && key === "Backspace") return "clear-payment-input";
  if (key === "Enter" && inputBuffer) return "finish-cash-input";
  if (key === "Enter" && total === 0) return "finish-zero-cash";
  return "ignore";
}

export function visibleRegisterProducts(products: ProductDefinition[], productTab: string) {
  return products.filter((product) => product.saleState === "on_sale" && (productTab === "all" || product.tabId === productTab));
}
