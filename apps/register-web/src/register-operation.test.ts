import { describe, expect, it } from "vitest";
import { registerKeyboardAction, visibleRegisterProducts } from "./register-operation.js";
import type { ProductDefinition } from "@event-pos/contracts";

const keyAction = (overrides: Partial<Parameters<typeof registerKeyboardAction>[0]> = {}) => registerKeyboardAction({
  key: "Enter",
  inputBuffer: "",
  checkoutLocked: false,
  total: 0,
  showPayment: true,
  ...overrides,
});

describe("レジ操作", () => {
  it("合計0円の空Enterは現金会計を確定する", () => {
    expect(keyAction()).toBe("finish-zero-cash");
    expect(keyAction({ total: 100 })).toBe("ignore");
  });

  it("預り金入力中のBackspaceは入力全消去にする", () => {
    expect(keyAction({ key: "Backspace", inputBuffer: "123" })).toBe("clear-payment-input");
    expect(keyAction({ key: "Backspace", inputBuffer: "123", showPayment: false })).toBe("clear-payment-input");
    expect(keyAction({ key: "Backspace", inputBuffer: "", showPayment: false })).toBe("ignore");
  });

  it("会計完了後のEnterは次の会計へ進む", () => {
    expect(keyAction({ checkoutLocked: true, total: 100 })).toBe("next-transaction");
    expect(keyAction({ total: 100 })).not.toBe("next-transaction");
  });

  it("販売停止商品を販売ページ一覧から除外する", () => {
    const products = [
      { productCode: "ON", name: "販売中", saleState: "on_sale", tabId: "all" },
      { productCode: "OFF", name: "販売停止", saleState: "off_sale", tabId: "all" },
    ] as ProductDefinition[];
    expect(visibleRegisterProducts(products, "all").map((product) => product.productCode)).toEqual(["ON"]);
  });
});
