import { describe, expect, it } from "vitest";
import { calculateAutoDiscounts } from "./auto-discount.js";
import { calculateSale, type SaleCalculationLineInput } from "./checkout.js";

describe("automatic discount", () => {
  it("applies a same-product pair repeatedly without reusing quantities", () => {
    const result = calculateAutoDiscounts([{ productCode: "A", priceInclTax: 100, quantity: 5 }], [{ id: "pair", label: "2個値引き", requiredProducts: [{ productCode: "A", quantity: 2 }], discountYen: 100 }]);
    expect(result).toMatchObject([{ rule: { id: "pair" }, discountYen: 200, applications: 2, targets: [{ lineIndex: 0, quantity: 4, grossYen: 400 }] }]);
  });

  it("selects the combination with the largest discount", () => {
    const result = calculateAutoDiscounts(["A", "B", "C"].map((productCode) => ({ productCode, priceInclTax: 100, quantity: 1 })), [
      { id: "ab", label: "A+B", requiredProducts: [{ productCode: "A", quantity: 1 }, { productCode: "B", quantity: 1 }], discountYen: 100 },
      { id: "ac", label: "A+C", requiredProducts: [{ productCode: "A", quantity: 1 }, { productCode: "C", quantity: 1 }], discountYen: 200 },
    ]);
    expect(result).toMatchObject([{ rule: { id: "ac" }, discountYen: 200, applications: 1 }]);
  });

  it.each([
    { label: "実効額が大きいルールを選ぶ", pairDiscountYen: 1300 },
    { label: "実効額が同じ場合は従来の規則で選ぶ", pairDiscountYen: 1100 },
  ])("$label", ({ pairDiscountYen }) => {
    const lines: SaleCalculationLineInput[] = [1100, 900].map((priceInclTax, index) => ({
      productCode: index === 0 ? "A" : "B", priceInclTax, quantity: 1,
      lineId: String(index), lineNo: index + 1, name: "商品", taxRate: 10, taxCategory: "inclusive_10", status: "active",
    }));
    const magazine = { productCode: "A", quantity: 1 };
    const rules = [
      { id: "z-magazine", label: "雑誌値引き", requiredProducts: [magazine], discountYen: 1500 },
      { id: "pair", label: "セット値引き", requiredProducts: [magazine, { productCode: "B", quantity: 1 }], discountYen: pairDiscountYen },
    ];
    expect(calculateSale(lines, rules).discounts).toMatchObject([{ id: "auto:pair", amountYen: pairDiscountYen }]);
    expect(calculateSale(lines, [...rules].reverse()).discounts).toMatchObject([{ id: "auto:pair", amountYen: pairDiscountYen }]);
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
    const lines = [{ productCode: "A", priceInclTax: 100, quantity: 1 }];
    const rules = [
      { id: "b-rule", label: "B規則", requiredProducts: [{ productCode: "A", quantity: 1 }], discountYen: 100 },
      { id: "a-rule", label: "A規則", requiredProducts: [{ productCode: "A", quantity: 1 }], discountYen: 100 },
    ];
    expect(calculateAutoDiscounts(lines, rules)).toMatchObject([{ rule: { id: "a-rule" }, discountYen: 100, applications: 1 }]);
    expect(calculateAutoDiscounts(lines, [...rules].reverse())).toMatchObject([{ rule: { id: "a-rule" }, discountYen: 100, applications: 1 }]);
  });
});
