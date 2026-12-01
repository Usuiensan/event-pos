import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import type { SaleDraftDto } from "./checkout-store.js";
import { openDatabase } from "./db.js";
import { openRegisterForTest } from "./test-support.js";

// ブラウザーなしでレジのイベントハンドラーを実行し、APIは実際のサーバーへ通す。
const path = new URL("../../register-web/src/main.tsx", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const handlers: string[] = [];
function collectHandlers(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
    && (node.name.text === "finishPayment" || node.name.text === "removeRegisteredPayment")) {
    handlers.push(`const ${node.getText(source)};`);
  }
  ts.forEachChild(node, collectHandlers);
}
collectHandlers(source);
const { outputText } = ts.transpileModule(handlers.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });

async function setupSale({ failBeforeCommit = false, loseResponse = false, loseFirstLookup = false } = {}) {
  const db = openDatabase();
  const app = buildApp({ database: db, checkoutFailureInjector(step) {
    if (failBeforeCommit && step === "before_commit") {
      failBeforeCommit = false;
      throw new Error("試験用の会計確定エラー");
    }
  } });
  apps.push(app);

  const eventId = "payment-retry";
  const registerId = "register-1";
  const businessDate = "2026-12-01";
  const productCode = "00000001";
  const catalog = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: {
    eventId, products: [{ productCode, name: "商品", priceInclTax: 300, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }], quickEntries: [],
  } });
  expect(catalog.statusCode).toBe(200);
  await openRegisterForTest(app, eventId, businessDate, registerId);
  const created = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001" } });
  expect(created.statusCode).toBe(201);
  const newDraft = created.json<SaleDraftDto>();
  const draftUrl = (id: string) => `/api/v1/sale-drafts/${id}`;
  const line = await app.inject({ method: "POST", url: `${draftUrl(newDraft.draftId)}/lines`, headers: { "if-match": String(newDraft.version) }, payload: { productCode } });
  expect(line.statusCode).toBe(201);

  const draftRef = { current: line.json<SaleDraftDto>() };
  const finalizeRequests: { id: string; version: number; key: string }[] = [];
  const getDraft = vi.fn(async (id: string) => {
    if (loseFirstLookup) {
      loseFirstLookup = false;
      throw new TypeError("下書き取得の応答が途切れました");
    }
    const response = await app.inject({ method: "GET", url: draftUrl(id) });
    expect(response.statusCode).toBe(200);
    return response.json<SaleDraftDto>();
  });
  const checkoutApi = {
    addPayment: vi.fn(async (id: string, version: number, payment: { kind: string; amountYen: number; tenderedYen?: number }) => {
      const response = await app.inject({ method: "POST", url: `${draftUrl(id)}/payments`, headers: { "if-match": String(version) }, payload: payment });
      if (response.statusCode !== 201) throw new Error(response.json().error.message);
      return response.json<SaleDraftDto>();
    }),
    async removePayment(id: string, paymentId: string, version: number) {
      const response = await app.inject({ method: "DELETE", url: `${draftUrl(id)}/payments/${paymentId}`, headers: { "if-match": String(version) } });
      expect(response.statusCode).toBe(200);
      return response.json<SaleDraftDto>();
    },
    async finalize(id: string, version: number, key: string) {
      finalizeRequests.push({ id, version, key });
      const response = await app.inject({ method: "POST", url: `${draftUrl(id)}/finalize`, headers: { "idempotency-key": key }, payload: { version } });
      if (response.statusCode !== 201) throw new Error(`${response.statusCode} ${response.json().error.code}`);
      if (loseResponse) {
        loseResponse = false;
        throw new TypeError("会計確定の応答が途切れました");
      }
    },
    getDraft,
  };
  const stored = new Map<string, string>();
  const noop = () => {};
  const context = {
    checkoutLocked: false, draftRef, serverOnline: true, activeCart: draftRef.current.lines, paymentSubmittingRef: { current: false },
    openDraft: async () => draftRef.current, openPendingAgeVerification: () => false, inputBuffer: "",
    checkoutApi, applyDraft: (next: SaleDraftDto) => { draftRef.current = next; },
    storageKey: (key: string) => key, createUuid: randomUUID,
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: stored.set.bind(stored), removeItem: stored.delete.bind(stored) },
    showSystemError: vi.fn(), showOperationError: vi.fn(), errorMessage: (error: Error) => error.message,
    inventoryRefreshRef: { current: noop }, updateInputBuffer: noop, playOperationSound: noop, audioSettings: {},
    speakChangeReady: noop, speakReceiptReady: noop, routedSpeech: {},
  };
  const createHandlers = new Function(...Object.keys(context), `${outputText}\nreturn { finishPayment, removeRegisteredPayment };`);
  const paymentHandlers = createHandlers(...Object.values(context)) as {
    finishPayment(method: "無配" | "クレジット"): Promise<void>;
    removeRegisteredPayment(payment: SaleDraftDto["payments"][number]): void;
  };

  return {
    ...paymentHandlers, draftRef, finalizeRequests, getDraft, addPayment: checkoutApi.addPayment,
    showOperationError: context.showOperationError, showSystemError: context.showSystemError,
    transactions: () => db.prepare("SELECT transaction_id, total_yen, payment_kind FROM transactions").all(),
    printJobs: () => db.prepare("SELECT transaction_id, kind FROM print_jobs WHERE document_type='receipt'").all(),
  };
}

it("無配の確定に失敗した後、無配を取り消してからクレジット300円を確定する", async () => {
  const sale = await setupSale({ failBeforeCommit: true });
  expect(sale.draftRef.current.calculation.totalYen).toBe(300);
  await sale.finishPayment("無配");
  expect(sale.showSystemError).toHaveBeenCalledWith("500 CHECKOUT_INTERNAL_ERROR", expect.any(Error));
  expect(sale.draftRef.current.payments).toMatchObject([{ kind: "no_charge", amountYen: 0 }]);
  expect(sale.transactions()).toHaveLength(0);

  await sale.finishPayment("クレジット");
  expect(sale.transactions()).toHaveLength(0);
  expect(sale.finalizeRequests).toHaveLength(1);
  expect(sale.showOperationError).toHaveBeenCalledWith(expect.stringContaining("「取消」"));

  sale.removeRegisteredPayment(sale.draftRef.current.payments[0]!);
  await vi.waitFor(() => expect(sale.draftRef.current.payments).toHaveLength(0));
  expect(sale.draftRef.current.calculation.totalYen).toBe(300);
  await sale.finishPayment("クレジット");
  expect(sale.transactions()).toEqual([expect.objectContaining({ total_yen: 300, payment_kind: "credit" })]);
  expect(sale.draftRef.current.payments).toMatchObject([{ kind: "credit", amountYen: 300 }]);
  expect(sale.finalizeRequests).toHaveLength(2);
  expect(sale.finalizeRequests[1]!.version).toBeGreaterThan(sale.finalizeRequests[0]!.version);
  expect(sale.finalizeRequests[1]!.key).not.toBe(sale.finalizeRequests[0]!.key);
});

it("無配を選び直すと登録済みの行と同じキーで0円の取引を1件作る", async () => {
  const sale = await setupSale({ failBeforeCommit: true });
  await sale.finishPayment("無配");
  expect(sale.transactions()).toHaveLength(0);
  expect(sale.draftRef.current.payments).toMatchObject([{ kind: "no_charge", amountYen: 0 }]);

  await sale.finishPayment("無配");
  expect(sale.transactions()).toEqual([expect.objectContaining({ total_yen: 0, payment_kind: "no_charge" })]);
  expect(sale.addPayment).toHaveBeenCalledTimes(1);
  expect(sale.draftRef.current.payments).toMatchObject([{ kind: "no_charge", amountYen: 0 }]);
  expect(sale.finalizeRequests).toEqual([sale.finalizeRequests[0], sale.finalizeRequests[0]]);
});

it.each([false, true])("確定応答を失っても確定済み取引と初回印刷ジョブを1件ずつ復元する（初回照会も失敗: %s）", async (loseFirstLookup) => {
  const sale = await setupSale({ loseResponse: true, loseFirstLookup });
  const draftId = sale.draftRef.current.draftId;
  await sale.finishPayment("無配");
  expect(sale.transactions()).toHaveLength(1);
  expect(sale.getDraft).toHaveBeenCalledWith(draftId);

  if (loseFirstLookup) {
    expect(sale.showSystemError).toHaveBeenCalledWith("会計確定の応答が途切れました", expect.any(TypeError));
    await sale.finishPayment("無配");
    expect(sale.finalizeRequests).toEqual([sale.finalizeRequests[0], sale.finalizeRequests[0]]);
  } else {
    expect(sale.showSystemError).not.toHaveBeenCalled();
    expect(sale.finalizeRequests).toHaveLength(1);
  }
  expect(sale.draftRef.current).toMatchObject({ draftId, state: "completed" });
  const transactionId = sale.draftRef.current.completedTransactionId;
  expect(sale.transactions()).toEqual([{ transaction_id: transactionId, total_yen: 0, payment_kind: "no_charge" }]);
  expect(sale.printJobs()).toEqual([{ transaction_id: transactionId, kind: "original" }]);
});
