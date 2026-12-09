import { calculateMod10CheckDigit, parseBarcode, parsePaymentSlipCode } from "./barcode.js";
import { describe, expect, it } from "vitest";

describe("barcode parsing", () => {
  it("書籍JANの上下段を解析する", () => {
    expect(parseBarcode("9784123456789")).toMatchObject({ kind: "book-isbn" });
    expect(parseBarcode("1920095001203")).toMatchObject({ kind: "book-price", bookPrice: { cCode: "0095", priceExclTaxYen: 120 } });
  });
  it("定期刊行物JANを年月・号・税抜価格へ解析する", () => expect(parseBarcode("491217631016501000")).toMatchObject({ kind: "periodical", periodical: { coreCode: "4912176310165", magazineCode: "17631", year: 2026, issueCode: "01", publicationType: "monthly", issueLabel: "2026年1月号", priceExclTaxYen: 1000 } }));
  it("代理収納票を検証して自由使用欄を返す", () => {
    const first43 = `91${"123451"}${"123456789012345678901"}1${"250131"}0${"012340"}`;
    const code = `${first43}${calculateMod10CheckDigit(first43)}`;
    const result = parsePaymentSlipCode(`]C1${code}\r`);
    expect(result).toMatchObject({ ok: true, value: { issuerCode: "123451", amount: 12340, dueDate: { isoDate: "2025-01-31" } } });
  });
  it.each([
    ["240229", "2024-02-29"],
    ["230229", null],
    ["240431", null],
    ["240001", null],
    ["241300", null],
    ["999999", "not-specified"],
  ])("代理収納票の期限 %s を検証する", (date, expected) => {
    const body = `91${"0".repeat(28)}${date}0000000`;
    const code = body + calculateMod10CheckDigit(body);
    const result = parsePaymentSlipCode(code);
    if (expected === null) expect(result).toMatchObject({ ok: false, error: "支払期限を正しく解析できませんでした" });
    else if (expected === "not-specified") expect(result).toMatchObject({ ok: true, value: { dueDate: { kind: "not-specified" } } });
    else expect(result).toMatchObject({ ok: true, value: { dueDate: { isoDate: expected } } });
    expect(parsePaymentSlipCode(body + (Number(code.at(-1)) + 1) % 10)).toMatchObject({ ok: false });
  });
});
