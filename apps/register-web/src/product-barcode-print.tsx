import { useState } from "react";
import type { EventCatalog } from "@event-pos/contracts";
import { checkoutApi } from "./checkout-api.js";

export const BARCODE_PRINT_PRODUCT_STORAGE_KEY = "event-pos:barcode-print-product";

export const storeBarcodePrintProductCode = (storage: Pick<Storage, "setItem">, productCode: string): void => {
  storage.setItem(BARCODE_PRINT_PRODUCT_STORAGE_KEY, productCode);
};

export const consumeBarcodePrintProductCode = (storage: Pick<Storage, "getItem" | "removeItem">): string | null => {
  const productCode = storage.getItem(BARCODE_PRINT_PRODUCT_STORAGE_KEY);
  if (productCode) storage.removeItem(BARCODE_PRINT_PRODUCT_STORAGE_KEY);
  return productCode;
};

export function ProductBarcodePrint({ eventId, terminalId, catalog, initialProductCode, onClose }: { eventId: string; terminalId: string; catalog: EventCatalog; initialProductCode?: string; onClose: () => void }) {
  const [productCode, setProductCode] = useState(initialProductCode ?? catalog.products[0]?.productCode ?? "");
  const [quantity, setQuantity] = useState(1); const [busy, setBusy] = useState(false); const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const selected = catalog.products.find((product) => product.productCode === productCode);
  const submit = async () => {
    if (!selected || quantity < 1 || quantity > 10) return;
    setBusy(true); setError(""); setMessage("");
    try { const result = await checkoutApi.createProductBarcodeLabels({ eventId, productCode, quantity, terminalId }); setMessage(`${result.product.name}を${result.quantity}枚、印刷キューへ登録しました（${result.barcodeFormat === "ean13" ? "JAN" : "CODE128"}）`); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "印刷jobの登録に失敗しました"); }
    finally { setBusy(false); }
  };
  return <div className="modal-backdrop"><form className="modal product-barcode-print" onSubmit={(event) => { event.preventDefault(); void submit(); }} aria-labelledby="product-barcode-print-title">
    <h2 id="product-barcode-print-title">商品バーコード印刷</h2>
    <label>商品<select autoFocus value={productCode} onChange={(event) => setProductCode(event.target.value)}>{catalog.products.map((product) => <option key={product.productCode} value={product.productCode}>{product.name}（{product.priceInclTax.toLocaleString()}円）</option>)}</select></label>
    {selected && <p>商品コード: {selected.productCode} ／ {/^\d{13}$/.test(selected.productCode) ? "JAN（EAN-13）" : "CODE128"}</p>}
    <label>枚数<input type="number" min={1} max={10} step={1} value={quantity} onChange={(event) => setQuantity(Math.max(1, Math.min(10, Number(event.target.value) || 1)))} /></label>
    <p>商品名・価格・バーコード1段をレシートプリンタへ送ります。</p>
    {message && <p role="status">{message}</p>}{error && <p role="alert" className="return-error">{error}</p>}
    <div><button type="submit" disabled={busy || !selected}>{busy ? "登録中…" : "印刷jobを登録"}</button><button type="button" onClick={onClose}>戻る</button></div>
  </form></div>;
}
