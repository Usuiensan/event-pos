import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ensureEventDetails } from "./admin-settings.js";
import { BARCODE_PRINT_PRODUCT_STORAGE_KEY, consumeBarcodePrintProductCode, ProductBarcodePrint, storeBarcodePrintProductCode } from "./product-barcode-print.js";

describe("商品バーコード印刷への導線", () => {
  it("保存された商品コードを読み取って削除する", () => {
    const values = new Map([[BARCODE_PRINT_PRODUCT_STORAGE_KEY, "A002"]]);
    const storage = { getItem: (key: string) => values.get(key) ?? null, removeItem: (key: string) => values.delete(key) };

    expect(consumeBarcodePrintProductCode(storage)).toBe("A002");
    expect(values.has(BARCODE_PRINT_PRODUCT_STORAGE_KEY)).toBe(false);
  });

  it("商品追加後に商品コードを保存する", () => {
    const values = new Map<string, string>();
    storeBarcodePrintProductCode({ setItem: (key, value) => values.set(key, value) }, "A003");

    expect(values.get(BARCODE_PRINT_PRODUCT_STORAGE_KEY)).toBe("A003");
  });

  it("指定された商品を初期選択して開く", () => {
    const catalog = ensureEventDetails({ eventId: "event-1", products: [{ productCode: "A001", name: "既存", priceInclTax: 100, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }, { productCode: "A002", name: "追加商品", priceInclTax: 200, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }], quickEntries: [] });
    const markup = renderToStaticMarkup(<ProductBarcodePrint eventId="event-1" terminalId="register-1" catalog={catalog} initialProductCode="A002" onClose={() => undefined} />);

    expect(markup).toContain('<option value="A002" selected="">追加商品');
  });
});
