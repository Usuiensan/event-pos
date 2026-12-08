import { describe, expect, it } from "vitest";
import { calculateSale, SaleCalculationError, type SaleCalculationLineInput } from "./checkout.js";

const line = (overrides: Partial<SaleCalculationLineInput> = {}): SaleCalculationLineInput => ({ lineId: "line-1", lineNo: 1, productCode: "00000001", name: "商品", priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", quantity: 1, status: "active", ...overrides });

describe("server-side sale calculation", () => {
  it("uses purchase-favouring floor for 0% and 100% manual rate discounts", () => {
    expect(calculateSale([line({ priceInclTax: 101, manualDiscount: { kind: "rate", value: 0 } })]).totalYen).toBe(101);
    const free = calculateSale([line({ priceInclTax: 101, manualDiscount: { kind: "rate", value: 100 } })]);
    expect(free.totalYen).toBe(0);
    expect(free.discountTotalYen).toBe(101);
  });

  it("rejects over-100% rates and amount discounts above the target", () => {
    expect(() => calculateSale([line({ manualDiscount: { kind: "rate", value: 101 } })])).toThrow(SaleCalculationError);
    expect(() => calculateSale([line({ manualDiscount: { kind: "amount", value: 111 } })])).toThrow("対象額");
    expect(() => calculateSale([line({ manualDiscount: { kind: "bogus", value: 10 } as never })])).toThrow(SaleCalculationError);
  });

  it("applies an automatic discount without reusing quantity tokens", () => {
    const rules = [{ id: "pair", label: "2個値引", requiredProducts: [{ productCode: "00000001", quantity: 2 }], discountYen: 25 }];
    const sale = calculateSale([line({ quantity: 3 })], rules);
    expect(sale.discounts).toMatchObject([{ kind: "auto", amountYen: 25 }]);
    expect(sale.totalYen).toBe(305);
  });

  it("allocates each bundle discount in full to distinct quantities on split lines (F-116)", () => {
    const [a, b, c] = ["00000001", "00000002", "00000003"] as const;
    const rules = [b, c].map((extra, i) => ({
      id: `set-${i}`, label: `セット${i + 1}`, discountYen: 110 - i * 10,
      requiredProducts: [{ productCode: a, quantity: 1 }, { productCode: extra, quantity: 1 }],
    }));
    const sale = calculateSale([
      line({ lineId: "a1", lineNo: 1, priceInclTax: 100 }),
      line({ lineId: "b", lineNo: 2, productCode: b, priceInclTax: 10 }),
      line({ lineId: "a2", lineNo: 3, priceInclTax: 100 }),
      line({ lineId: "c", lineNo: 4, productCode: c, priceInclTax: 10 }),
    ], rules);
    expect(sale).toMatchObject({ subtotalYen: 220, discountTotalYen: 210, totalYen: 10 });
    expect(sale.discounts.map(({ amountYen, allocations }) => ({ amountYen, allocations }))).toEqual([
      { amountYen: 110, allocations: [{ lineId: "a1", quantity: 1, amountYen: 100 }, { lineId: "b", quantity: 1, amountYen: 10 }] },
      { amountYen: 100, allocations: [{ lineId: "a2", quantity: 1, amountYen: 91 }, { lineId: "c", quantity: 1, amountYen: 9 }] },
    ]);
  });

  it("異なる単価の明細ではルールの適用回数をまとめ、実効額が最大になる順に配賦する", () => {
    const book = { productCode: "00000001", quantity: 1 };
    const rules = [
      { id: "a-set", label: "セット値引き", discountYen: 60, requiredProducts: [book, { productCode: "00000002", quantity: 1 }] },
      { id: "z-single", label: "単品値引き", discountYen: 35, requiredProducts: [book] },
    ];
    const sale = calculateSale([
      line({ lineId: "low", lineNo: 1, priceInclTax: 10, quantity: 2 }),
      line({ lineId: "high", lineNo: 2, priceInclTax: 100, quantity: 2 }),
      line({ lineId: "extra", lineNo: 3, productCode: "00000002", priceInclTax: 10 }),
    ], rules);
    expect(sale).toMatchObject({ subtotalYen: 230, discountTotalYen: 165, totalYen: 65 });
    expect(sale.discounts).toMatchObject([
      { id: "auto:z-single", value: 35, amountYen: 105, allocations: [
        { lineId: "low", quantity: 2, amountYen: 18 }, { lineId: "high", quantity: 1, amountYen: 87 },
      ] },
      { id: "auto:a-set", value: 60, amountYen: 60, allocations: [
        { lineId: "high", quantity: 1, amountYen: 55 }, { lineId: "extra", quantity: 1, amountYen: 5 },
      ] },
    ]);
  });

  it("allows a 100% manual discount after an automatic discount without going negative", () => {
    const rules = [{ id: "pair", label: "2個値引", requiredProducts: [{ productCode: "00000001", quantity: 2 }], discountYen: 20 }];
    const sale = calculateSale([line({ quantity: 2, manualDiscount: { kind: "rate", value: 100 } })], rules);
    expect(sale.discounts).toMatchObject([{ kind: "auto", amountYen: 20 }, { kind: "manual", amountYen: 200 }]);
    expect(sale.totalYen).toBe(0);
  });

  it("rounds tax once per rate after integer discount allocation", () => {
    const sale = calculateSale([
      line({ lineId: "ten", lineNo: 1, priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", manualDiscount: { kind: "amount", value: 1 } }),
      line({ lineId: "eight", lineNo: 2, productCode: "00000002", priceInclTax: 108, taxRate: 8, taxCategory: "inclusive_8" }),
    ]);
    expect(sale.taxSummaries).toEqual([
      { taxRateBps: 1000, taxableGrossYen: 110, discountAllocatedYen: 1, taxableNetYen: 109, taxAmountYen: 9, roundingMode: "floor" },
      { taxRateBps: 800, taxableGrossYen: 108, discountAllocatedYen: 0, taxableNetYen: 108, taxAmountYen: 8, roundingMode: "floor" },
    ]);
    expect(sale.lines.reduce((sum, item) => sum + item.taxYen, 0)).toBe(17);
  });

  it("records no-charge distribution as a zero-yen calculated sale", () => {
    const sale = calculateSale([line()], [], true);
    expect(sale.totalYen).toBe(0);
    expect(sale.discounts).toMatchObject([{ kind: "no_charge", amountYen: 110 }]);
    expect(sale.taxTotalYen).toBe(0);
  });
});
