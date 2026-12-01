import { describe, expect, it } from "vitest";
import { calculateAutoDiscounts } from "./auto-discount.js";
import { calculateSale, type SaleCalculationLineInput } from "./checkout.js";

describe("automatic discount", () => {
  it("applies a same-product pair repeatedly without reusing quantities", () => {
    const result = calculateAutoDiscounts(new Map([["A", 5]]), [{ id: "pair", label: "2個値引き", requiredProducts: [{ productCode: "A", quantity: 2 }], discountYen: 100 }]);
    expect(result).toEqual([{ ruleId: "pair", label: "2個値引き", discountYen: 200, applications: 2 }]);
  });

  it("selects the combination with the largest discount", () => {
    const result = calculateAutoDiscounts(new Map([["A", 1], ["B", 1], ["C", 1]]), [
      { id: "ab", label: "A+B", requiredProducts: [{ productCode: "A", quantity: 1 }, { productCode: "B", quantity: 1 }], discountYen: 100 },
      { id: "ac", label: "A+C", requiredProducts: [{ productCode: "A", quantity: 1 }, { productCode: "C", quantity: 1 }], discountYen: 200 },
    ]);
    expect(result).toEqual([{ ruleId: "ac", label: "A+C", discountYen: 200, applications: 1 }]);
  });

  it("applies both bundle rules when a zero-priced unit was already used by the first rule (F-116)", () => {
    const lines: SaleCalculationLineInput[] = [
      { productCode: "A", priceInclTax: 0 },
      { productCode: "B", priceInclTax: 10 },
      { productCode: "A", priceInclTax: 100 },
      { productCode: "C", priceInclTax: 10 },
    ].map((item, index) => ({
      ...item, lineId: String(index), lineNo: index + 1, name: item.productCode,
      taxRate: 10, taxCategory: "inclusive_10", quantity: 1, status: "active",
    }));
    const rules = ["B", "C"].map((extra, index) => ({
      id: `set-${index}`, label: `A+${extra}`, discountYen: index === 0 ? 10 : 100,
      requiredProducts: [{ productCode: "A", quantity: 1 }, { productCode: extra, quantity: 1 }],
    }));
    expect(calculateSale(lines, rules).discounts.map((discount) => discount.amountYen)).toEqual([10, 100]);
  });

  it("selects the same rule by id when competing discounts have the same amount", () => {
    const rules = [
      { id: "b-rule", label: "B規則", requiredProducts: [{ productCode: "A", quantity: 1 }], discountYen: 100 },
      { id: "a-rule", label: "A規則", requiredProducts: [{ productCode: "A", quantity: 1 }], discountYen: 100 },
    ];
    expect(calculateAutoDiscounts(new Map([["A", 1]]), rules)).toEqual([{ ruleId: "a-rule", label: "A規則", discountYen: 100, applications: 1 }]);
    expect(calculateAutoDiscounts(new Map([["A", 1]]), [...rules].reverse())).toEqual([{ ruleId: "a-rule", label: "A規則", discountYen: 100, applications: 1 }]);
  });
});
