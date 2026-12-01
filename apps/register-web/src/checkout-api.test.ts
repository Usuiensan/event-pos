import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckoutApiError, checkoutApi } from "./checkout-api.js";

afterEach(() => vi.unstubAllGlobals());

describe("checkout API client", () => {
  it("3002のトレーニングサーバー直アクセスでは余分なプロキシ接頭辞を付けない", async () => {
    vi.stubGlobal("window", { location: { search: "?mode=training", port: "3002" } });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ transactionId: "tx-training" }) });
    vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.finalize("draft-1", 1, "training-key");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/sale-drafts/draft-1/finalize", expect.anything());
  });

  it("sends draft version and idempotency headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ transactionId: "tx-1" }) });
    vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.finalize("draft-1", 7, "key-1");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/sale-drafts/draft-1/finalize", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "idempotency-key": "key-1" }), body: JSON.stringify({ version: 7 }) }));
  });

  it("preserves the server error code for the existing error modal", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 422, json: async () => ({ error: { code: "PAYMENT_INSUFFICIENT", message: "預り金が不足しています", details: { expectedYen: 500 } } }) }));
    await expect(checkoutApi.addPayment("draft-1", 2, { kind: "cash", amountYen: 500, tenderedYen: 100 })).rejects.toMatchObject({ code: "PAYMENT_INSUFFICIENT", message: "預り金が不足しています" } satisfies Partial<CheckoutApiError>);
  });

  it("登録済み支払いの取消を版数ヘッダー付きDELETEで送る", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ draftId: "draft-1", payments: [] }) });
    vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.removePayment("draft-1", "pay-1", 3);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/sale-drafts/draft-1/payments/pay-1", expect.objectContaining({ method: "DELETE", headers: expect.objectContaining({ "if-match": "3" }) }));
  });

  it("プリンター状態からドロアー有効可否を取得する", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ printerId: "receipt-1", observation: {}, queue: {}, drawerEnabled: false }) });
    vi.stubGlobal("fetch", fetchMock);
    const status = await checkoutApi.getPrinterStatus();
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/printer/status", expect.anything());
    expect(status.drawerEnabled).toBe(false);
  });

  it("成果物再生成へ責任者と冪等キーを送る", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ artifactId: "artifact-2" }) });
    vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.regenerateBackupArtifact("artifact-1", "001", "retry-1");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/backup-artifacts/artifact-1/regenerate", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "x-pos-role": "manager", "x-pos-actor-id": "001", "idempotency-key": "retry-1" }) }));
  });

  it("現金点検へ責任者と冪等キーを送る", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ check: { kind: "closing" }, printJobId: "job-1" }) });
    vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.saveCashCheck("checkout:event:2026-08-03:register-1", "closing", { counted: [{ denomination: 1000, quantity: 3 }], carryoverYen: 1000, terminalId: "register-1" }, "001", "closing-1");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/cash-sessions/checkout%3Aevent%3A2026-08-03%3Aregister-1/checks/closing", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "x-pos-role": "manager", "x-pos-actor-id": "001", "idempotency-key": "closing-1" }) }));
  });

  it("全部返品へ扱い者と冪等キーを送りroleでは制限しない", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ transactionId: "return-1" }) }); vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.createFullReturn("sale-1", { cashSessionId: "cash-1", terminalId: "register-1", reason: "商品不良" }, "001", "return-key-1");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/transactions/sale-1/full-return", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "x-pos-actor-id": "001", "idempotency-key": "return-key-1" }) }));
    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("x-pos-role");
  });

  it("商品名要素feedbackを保存する", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ recorded: true }) }); vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.recordProductLookupFeedback("event-1", "4901234567890", "ハンズ", "negative");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/events/event-1/product-lookup/feedback", expect.objectContaining({ method: "POST", body: JSON.stringify({ productCode: "4901234567890", token: "ハンズ", feedback: "negative" }) }));
  });

  it("接続案内を取得する", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ host: "0.0.0.0", port: 3000, lanPublished: true, addresses: ["192.168.68.119"], urls: [], wifi: { ssid: "MyPhone", password: "password123" } }) });
    vi.stubGlobal("fetch", fetchMock);
    const guide = await checkoutApi.getConnectionGuide();
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/connection-guide", expect.anything());
    expect(guide.lanPublished).toBe(true);
    expect(guide.wifi.ssid).toBe("MyPhone");
  });

  it("Wi-Fi設定をPUTで保存する", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ wifi: { ssid: "MyPhone", password: "password123" } }) });
    vi.stubGlobal("fetch", fetchMock);
    await checkoutApi.saveConnectionWifi({ ssid: "MyPhone", password: "password123" });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/connection-guide/wifi", expect.objectContaining({ method: "PUT", body: JSON.stringify({ ssid: "MyPhone", password: "password123" }) }));
  });

  it("在庫調整へ商品・目標数・理由を送る", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ productCode: "00000001", tracked: true, openingQuantity: 5, remaining: 7, reserved: 0, available: 7 }) });
    vi.stubGlobal("fetch", fetchMock);
    await expect(checkoutApi.adjustInventory("event-1", "00000001", 7, "棚卸し")).resolves.toMatchObject({ remaining: 7 });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/events/event-1/inventory/adjustments", expect.objectContaining({ method: "POST", body: JSON.stringify({ productCode: "00000001", newOnHand: 7, reason: "棚卸し" }) }));
  });

  it("営業中の商品追加・訂正・取消を専用APIへ送る", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ product: { productCode: "2000000100008" }, canceled: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const product = { name: "臨時商品", priceInclTax: 500, taxCategory: "inclusive_10" as const, ageCheck: "none" as const, tabId: "tab-1", inventory: { openingQuantity: null } };
    await checkoutApi.addLiveProduct("event-1", product);
    await checkoutApi.correctLiveProduct("event-1", "2000000100008", product);
    await checkoutApi.cancelLiveProduct("event-1", "2000000100008");
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ["/api/v1/events/event-1/products", "POST", JSON.stringify({ product })],
      ["/api/v1/events/event-1/products/2000000100008", "PATCH", JSON.stringify({ product })],
      ["/api/v1/events/event-1/products/2000000100008", "DELETE", JSON.stringify({})],
    ]);
  });

  it("営業中に追加した商品の一覧を取得する", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ products: [{ productCode: "DAY-001", editable: true }] }) });
    vi.stubGlobal("fetch", fetchMock);
    await expect(checkoutApi.getAddedInSessionProducts("event/1")).resolves.toEqual({ products: [{ productCode: "DAY-001", editable: true }] });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/events/event%2F1/products/added-in-session", expect.anything());
  });
});
