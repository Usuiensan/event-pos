import { afterEach, describe, expect, it } from "vitest";
import { buildPrinterHost } from "@event-pos/printer-host/app";
import { FakeTransport } from "@event-pos/printer-host/transport";
import { buildApp } from "./app.js";
import { openDatabase } from "./db.js";
import { PrinterHostFailure, type PrinterHost } from "./print-queue.js";
import { openRegisterForTest } from "./test-support.js";

describe("ジャーナル参照", () => {
  const apps: ReturnType<typeof buildApp>[] = [];
  afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

  it("sessionNoを跨いで日付順に一覧化し、受付番号をハイフン有無で検索できる", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    db.prepare("INSERT INTO cash_sessions(session_id,event_id,business_date,cashbox_id,state,created_at) VALUES (?,?,?,?,?,?)").run("session-1", "event-j", "2026-10-31", "register-1", "open", "2026-10-31T08:00:00.000Z"); db.prepare("INSERT INTO cash_sessions(session_id,event_id,business_date,cashbox_id,state,created_at) VALUES (?,?,?,?,?,?)").run("session-2", "event-j", "2026-10-31", "register-2", "open", "2026-10-31T08:00:00.000Z");
    db.prepare("INSERT INTO transactions(transaction_id,session_id,idempotency_key,event_id,business_day_id,public_reference,public_reference_display,register_id,staff_id,type,total_yen,subtotal_yen,discount_total_yen,tax_total_yen,payment_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("t-late", "session-2", "key-2", "event-j", "event-j:2026-10-31:2", "10000012", "1000-0012", "register-2", "staff-2", "sale", 1200, 1200, 0, 109, "cash", "2026-10-31T09:02:00.000Z");
    db.prepare("INSERT INTO transactions(transaction_id,session_id,idempotency_key,event_id,business_day_id,public_reference,public_reference_display,register_id,staff_id,type,total_yen,subtotal_yen,discount_total_yen,tax_total_yen,payment_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("t-early", "session-1", "key-1", "event-j", "event-j:2026-10-31:1", "10000011", "1000-0011", "register-1", "staff-1", "sale", 500, 500, 0, 45, "credit", "2026-10-31T09:01:00.000Z");
    const list = await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal?date=2026-10-31" });
    expect(list.statusCode).toBe(200); expect(list.json().transactions.map((row: { transactionId: string }) => row.transactionId)).toEqual(["t-early", "t-late"]);
    expect((await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal/lookup?reference=1000-0012" })).json()).toEqual({ transactionId: "t-late" });
    expect((await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal/lookup?reference=10000011" })).json()).toEqual({ transactionId: "t-early" });
  });

  it("日付付きバーコード（旧14桁・現行16桁）でも検索でき、日付が違うと見つからない（F-072）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    db.prepare("INSERT INTO cash_sessions(session_id,event_id,business_date,cashbox_id,state,created_at) VALUES (?,?,?,?,?,?)").run("session-16", "event-j", "2026-11-29", "register-1", "open", "2026-11-29T08:00:00.000Z");
    db.prepare("INSERT INTO transactions(transaction_id,session_id,idempotency_key,event_id,business_day_id,public_reference,public_reference_display,register_id,staff_id,type,total_yen,subtotal_yen,discount_total_yen,tax_total_yen,payment_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("t-16", "session-16", "key-16", "event-j", "event-j:2026-11-29:1", "0100000011", "01000-00011", "register-1", "staff-1", "sale", 500, 500, 0, 45, "cash", "2026-11-29T09:01:00.000Z");
    db.prepare("INSERT INTO cash_sessions(session_id,event_id,business_date,cashbox_id,state,created_at) VALUES (?,?,?,?,?,?)").run("session-14", "event-j", "2026-08-02", "register-1", "open", "2026-08-02T08:00:00.000Z");
    db.prepare("INSERT INTO transactions(transaction_id,session_id,idempotency_key,event_id,business_day_id,public_reference,public_reference_display,register_id,staff_id,type,total_yen,subtotal_yen,discount_total_yen,tax_total_yen,payment_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("t-14", "session-14", "key-14", "event-j", "event-j:2026-08-02:1", "10000012", "1000-0012", "register-1", "staff-1", "sale", 500, 500, 0, 45, "cash", "2026-08-02T09:01:00.000Z");
    expect((await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal/lookup?reference=2611290100000011" })).json()).toEqual({ transactionId: "t-16" });
    expect((await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal/lookup?reference=26080210000012" })).json()).toEqual({ transactionId: "t-14" });
    expect((await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal/lookup?reference=0100000011" })).json()).toEqual({ transactionId: "t-16" });
    const wrongDate = await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal/lookup?reference=2611280100000011" });
    expect(wrongDate.statusCode).toBe(404);
  });

  it("例外返金の日付付きバーコードでも検索でき、全部返品と元売上を取り違えない（F-160）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const eventId = "event-j"; const businessDate = "2026-12-05";
    const catalog = { eventId, products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 10 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "試験管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    const sessionId = await openRegisterForTest(app, eventId, businessDate, "register-1");
    const refund = await app.inject({ method: "POST", url: "/api/v1/refunds/manual", headers: { "idempotency-key": "journal-refund-dated-1" }, payload: { eventId, cashSessionId: sessionId, terminalId: "register-1", description: "返金確認用", amountYen: 110, paymentKind: "cash" } });
    expect(refund.statusCode).toBe(201);
    const refundTx = refund.json().transactionId as string;
    const refundRow = db.prepare("SELECT public_reference FROM transactions WHERE transaction_id=?").get(refundTx) as { public_reference: string };
    const refundRaw = refundRow.public_reference.replace(/^R-/, "");
    const refundBarcode = `261205${refundRaw}`;
    expect((await app.inject({ method: "GET", url: `/api/v1/events/${eventId}/journal/lookup?reference=${refundBarcode}` })).json()).toEqual({ transactionId: refundTx });
    expect((await app.inject({ method: "GET", url: `/api/v1/events/${eventId}/journal/lookup?reference=${refundRaw}` })).json()).toEqual({ transactionId: refundTx });
    const wrongDate = await app.inject({ method: "GET", url: `/api/v1/events/${eventId}/journal/lookup?reference=261204${refundRaw}` });
    expect(wrongDate.statusCode).toBe(404);
    // 売上と同日の全部返品：売上の日付付きバーコードは元売上を返す（返品の R- 付き行を拾わない）。
    let draft = (await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId, staffId: "001", terminalId: "register-1", businessDate } })).json();
    const line = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: "00000001" } });
    expect(line.statusCode).toBe(201); draft = line.json();
    const payment = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/payments`, headers: { "if-match": String(draft.version) }, payload: { kind: "cash", tenderedYen: 110 } });
    expect(payment.statusCode).toBe(201);
    const sale = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/finalize`, headers: { "idempotency-key": "journal-refund-dated-sale" }, payload: { version: payment.json().version } });
    expect(sale.statusCode).toBe(201);
    const saleTx = sale.json().transactionId as string;
    const saleRow = db.prepare("SELECT public_reference FROM transactions WHERE transaction_id=?").get(saleTx) as { public_reference: string };
    const saleBarcode = `261205${saleRow.public_reference}`;
    expect((await app.inject({ method: "GET", url: `/api/v1/events/${eventId}/journal/lookup?reference=${saleBarcode}` })).json()).toEqual({ transactionId: saleTx });
    const returned = await app.inject({ method: "POST", url: `/api/v1/transactions/${saleTx}/full-return`, headers: { "idempotency-key": "journal-refund-dated-return" }, payload: { cashSessionId: sessionId, terminalId: "register-1", reason: "商品不良" } });
    expect(returned.statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: `/api/v1/events/${eventId}/journal/lookup?reference=${saleBarcode}` })).json()).toEqual({ transactionId: saleTx });
  });

  it("例外返金が営業日指定のジャーナル一覧に出る（新規分は営業日ID形式、修正前の日付のみ分も拾う）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const installed = await app.inject({ method: "PUT", url: "/api/v1/events/event-j/catalog", payload: { eventId: "event-j", quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "試験管理者", role: "admin" }], products: [] } });
    expect(installed.statusCode).toBe(200);
    const sessionId = await openRegisterForTest(app, "event-j", "2026-11-25", "register-1");
    const refund = await app.inject({ method: "POST", url: "/api/v1/refunds/manual", headers: { "idempotency-key": "journal-manual-refund-1" }, payload: { eventId: "event-j", cashSessionId: sessionId, terminalId: "register-1", description: "レシートなし返金", amountYen: 350, paymentKind: "cash" } });
    expect(refund.statusCode).toBe(201);
    const id = refund.json().transactionId as string;
    const detail = await app.inject({ method: "GET", url: `/api/v1/transactions/${id}/journal` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().discounts).toEqual([]);
    expect(db.prepare("SELECT business_day_id FROM transactions WHERE transaction_id=?").get(id)).toEqual({ business_day_id: "event-j:2026-11-25:1" });
    // 修正前に日付のみの business_day_id で保存された例外返金も一覧に出ること
    db.prepare("INSERT INTO transactions(transaction_id,session_id,idempotency_key,event_id,business_day_id,public_reference,public_reference_display,register_id,staff_id,type,total_yen,subtotal_yen,discount_total_yen,tax_total_yen,payment_kind,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("t-legacy-refund", sessionId, "key-legacy", "event-j", "2026-11-25", "R-10000020", "返金 1000-0020", "register-1", "staff-1", "return", -200, -200, 0, 0, "cash", "2026-11-25T09:05:00.000Z");
    const list = await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal?date=2026-11-25" });
    expect(list.statusCode).toBe(200);
    expect(list.json().transactions.map((row: { transactionId: string }) => row.transactionId)).toEqual(expect.arrayContaining([id, "t-legacy-refund"]));
    const other = await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal?date=2026-11-26" });
    expect(other.statusCode).toBe(200);
    expect(other.json().transactions.map((row: { transactionId: string }) => row.transactionId)).not.toContain(id);
    expect(other.json().transactions.map((row: { transactionId: string }) => row.transactionId)).not.toContain("t-legacy-refund");
  });

  it("別レジでの全部返品は返金レジのジャーナルとレシートに記録される（F-140）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const catalog = { eventId: "event-j", products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 10 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "試験管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-j/catalog", payload: catalog })).statusCode).toBe(200);
    await openRegisterForTest(app, "event-j", "2026-11-29", "register-1");
    let draft = (await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId: "event-j", staffId: "001", terminalId: "register-1", businessDate: "2026-11-29" } })).json();
    const line = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: "00000001" } });
    expect(line.statusCode).toBe(201); draft = line.json();
    const payment = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/payments`, headers: { "if-match": String(draft.version) }, payload: { kind: "cash", amountYen: 500, tenderedYen: 500 } });
    expect(payment.statusCode).toBe(201);
    const sale = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/finalize`, headers: { "idempotency-key": "journal-cross-register-sale" }, payload: { version: payment.json().version } });
    expect(sale.statusCode).toBe(201);
    const originalTransactionId = sale.json().transactionId as string;
    const returnSessionId = await openRegisterForTest(app, "event-j", "2026-11-29", "register-2");
    const returnRequest = {
      method: "POST" as const,
      url: `/api/v1/transactions/${originalTransactionId}/full-return`,
      headers: { "idempotency-key": "journal-cross-register-return" },
      payload: { cashSessionId: returnSessionId, terminalId: "terminal-2", reason: "購入取消" },
    };
    const returned = await app.inject(returnRequest);
    expect(returned.statusCode).toBe(201);
    const { transactionId, printJobId } = returned.json();

    const retry = await app.inject(returnRequest);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(returned.json());
    const duplicate = await app.inject({ ...returnRequest, headers: { "idempotency-key": "journal-cross-register-duplicate" } });
    expect(duplicate.statusCode).toBe(409);

    expect(db.prepare(`
      SELECT s.cashbox_id AS registerId, m.terminal_id AS terminalId, m.amount_yen AS yen
      FROM cash_movements m JOIN cash_sessions s ON s.session_id=m.session_id
      WHERE m.transaction_id=? AND m.type='return'
    `).all(transactionId)).toEqual([{ registerId: "register-2", terminalId: "terminal-2", yen: 500 }]);

    const detail = await app.inject({ method: "GET", url: `/api/v1/transactions/${transactionId}/journal` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().header).toMatchObject({ registerId: "register-2", originalTransactionId });
    expect(detail.json().discounts).toEqual([]);

    const journalUrl = "/api/v1/events/event-j/journal?date=2026-11-29";
    const refundList = await app.inject({ method: "GET", url: `${journalUrl}&registerId=register-2&type=return` });
    expect(refundList.statusCode).toBe(200);
    expect(refundList.json().transactions).toEqual([expect.objectContaining({ transactionId, totalYen: -500 })]);
    const originalList = await app.inject({ method: "GET", url: `${journalUrl}&registerId=register-1` });
    expect(originalList.statusCode).toBe(200);
    expect(originalList.json().transactions).toEqual([expect.objectContaining({ transactionId: originalTransactionId, type: "sale" })]);

    const job = db.prepare(`
      SELECT j.receipt_snapshot_json, j.printer_id, o.printer_id AS queue_printer_id
      FROM print_jobs j JOIN printer_operations o ON o.operation_id=j.operation_id
      WHERE j.job_id=?
    `).get(printJobId) as { receipt_snapshot_json: string; printer_id: string; queue_printer_id: string };
    expect(job).toMatchObject({ printer_id: "register-2", queue_printer_id: "receipt-1" });
    expect(JSON.parse(job.receipt_snapshot_json)).toMatchObject({
      registerNo: "2",
      originalReceiptNumber: sale.json().publicReferenceDisplay,
      businessDate: "2026-11-29",
    });
  });

  it("別営業日の全部返品は返品日のジャーナルに載る（F-111）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const catalog = { eventId: "event-j", products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 10 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "試験管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-j/catalog", payload: catalog })).statusCode).toBe(200);
    const sessionId = await openRegisterForTest(app, "event-j", "2026-11-29", "register-1");
    let draft = (await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId: "event-j", staffId: "001", terminalId: "register-1", businessDate: "2026-11-29" } })).json();
    const line = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: "00000001" } });
    expect(line.statusCode).toBe(201); draft = line.json();
    const payment = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/payments`, headers: { "if-match": String(draft.version) }, payload: { kind: "cash", amountYen: 110, tenderedYen: 110 } });
    expect(payment.statusCode).toBe(201);
    const sale = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/finalize`, headers: { "idempotency-key": "journal-return-sale" }, payload: { version: payment.json().version } });
    expect(sale.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
    const current = (await app.inject({ method: "GET", url: "/api/v1/business-sessions/current?eventId=event-j" })).json();
    expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${current.session.businessSessionId}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
    const returnSessionId = await openRegisterForTest(app, "event-j", "2026-11-30", "register-1");
    const returned = await app.inject({ method: "POST", url: `/api/v1/transactions/${sale.json().transactionId}/full-return`, headers: { "idempotency-key": "journal-return-later" }, payload: { cashSessionId: returnSessionId, terminalId: "register-1", reason: "商品不良" } });
    expect(returned.statusCode).toBe(201);
    expect(db.prepare("SELECT business_day_id FROM transactions WHERE transaction_id=?").get(returned.json().transactionId)).toEqual({ business_day_id: "event-j:2026-11-30:2" });
    const previous = await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal?date=2026-11-29" });
    expect(previous.statusCode).toBe(200);
    expect(previous.json().transactions.map((row: { type: string; totalYen: number }) => ({ type: row.type, totalYen: row.totalYen }))).toEqual([{ type: "sale", totalYen: 110 }]);
    const returnDay = await app.inject({ method: "GET", url: "/api/v1/events/event-j/journal?date=2026-11-30" });
    expect(returnDay.statusCode).toBe(200);
    expect(returnDay.json().transactions.map((row: { type: string; totalYen: number }) => ({ type: row.type, totalYen: row.totalYen }))).toEqual([{ type: "return", totalYen: -110 }]);
  });

  it.each([
    { discountAmounts: [10], totalYen: 100 },
    { discountAmounts: [10, 15], totalYen: 195 },
  ])("全部返品の値引き取消を1行で返す（F-151、元売上の値引き $discountAmounts 円）", async ({ discountAmounts, totalYen }) => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    const eventId = "event-j"; const businessDate = "2026-11-29"; const registerId = "register-1";
    const products = discountAmounts.map((_, index) => ({
      productCode: `0000000${index + 1}`, name: `試験商品${index + 1}`, priceInclTax: 110,
      taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 10 },
    }));
    const catalog = { eventId, products, quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "試験管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    const cashSessionId = await openRegisterForTest(app, eventId, businessDate, registerId);
    const started = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, staffId: "001", terminalId: registerId, businessDate } });
    expect(started.statusCode).toBe(201);
    let draft = started.json();
    const draftUrl = `/api/v1/sale-drafts/${draft.draftId}`;
    for (const [index, value] of discountAmounts.entries()) {
      const added = await app.inject({ method: "POST", url: `${draftUrl}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: products[index]!.productCode } });
      expect(added.statusCode).toBe(201);
      draft = added.json();
      const discounted = await app.inject({ method: "PATCH", url: `${draftUrl}/lines/${draft.lines[index].lineId}`, headers: { "if-match": String(draft.version) }, payload: { manualDiscount: { kind: "amount", value } } });
      expect(discounted.statusCode).toBe(200);
      draft = discounted.json();
    }
    const paid = await app.inject({ method: "POST", url: `${draftUrl}/payments`, headers: { "if-match": String(draft.version) }, payload: { kind: "cash", amountYen: totalYen, tenderedYen: totalYen } });
    expect(paid.statusCode).toBe(201);
    const sale = await app.inject({ method: "POST", url: `${draftUrl}/finalize`, headers: { "idempotency-key": "journal-discounted-sale" }, payload: { version: paid.json().version } });
    expect(sale.statusCode).toBe(201);
    const originalJournal = await app.inject({ method: "GET", url: `/api/v1/transactions/${sale.json().transactionId}/journal` });
    expect(originalJournal.statusCode).toBe(200);
    expect(originalJournal.json().discounts).toMatchObject(discountAmounts.map((amountYen) => ({ amountYen })));

    const returned = await app.inject({ method: "POST", url: `/api/v1/transactions/${sale.json().transactionId}/full-return`, headers: { "idempotency-key": "journal-discounted-return" }, payload: { cashSessionId, terminalId: registerId, reason: "商品不良" } });
    expect(returned.statusCode).toBe(201);
    expect(returned.json().totalYen).toBe(-totalYen);
    const detail = await app.inject({ method: "GET", url: `/api/v1/transactions/${returned.json().transactionId}/journal` });
    expect(detail.statusCode).toBe(200);
    const journal = detail.json();
    expect(journal.lines).toMatchObject(discountAmounts.map((amountYen) => ({ grossYen: -110, discountYen: -amountYen, netYen: -110 + amountYen })));
    expect(journal.payments).toMatchObject([{ amountYen: -totalYen }]);
    expect(journal.discounts).toEqual([{ label: "元売上の値引き取消", amountYen: -discountAmounts.reduce((sum, amount) => sum + amount, 0) }]);
  });

  it("詳細は明細、値引、支払、税、印刷job、領収書状態を返す", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app); const id = "t-detail";
    db.prepare("INSERT INTO cash_sessions(session_id,event_id,business_date,cashbox_id,state,created_at) VALUES (?,?,?,?,?,?)").run("session-1", "event-j", "2026-10-31", "register-1", "open", "2026-10-31T08:00:00.000Z");
    db.prepare("INSERT INTO transactions(transaction_id,session_id,idempotency_key,event_id,business_day_id,public_reference,public_reference_display,register_id,staff_id,type,total_yen,subtotal_yen,discount_total_yen,tax_total_yen,payment_kind,reason_text,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ?,?)").run(id, "session-1", "key-detail", "event-j", "event-j:2026-10-31:1", "10000013", "1000-0013", "register-1", "staff-1", "sale", 900, 1000, 100, 82, "cash", null, "2026-10-31T09:03:00.000Z");
    db.prepare("INSERT INTO transaction_lines(transaction_line_id,transaction_id,line_no,source_draft_line_id,product_code,product_name,price_incl_tax,tax_rate_bps,tax_category,quantity,gross_yen,discount_yen,tax_yen,net_yen,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("line-1", id, 1, "draft-1", "P1", "商品A", 1000, 1000, "standard", 1, 1000, 100, 82, 900, "2026-10-31T09:03:00.000Z");
    db.prepare("INSERT INTO applied_discounts(applied_discount_id,transaction_id,source_key,label_snapshot,kind,value_kind,value,amount_yen,application_no,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run("discount-1", id, "d1", "会員値引", "manual", "amount", 100, 100, 1, "2026-10-31T09:03:00.000Z");
    db.prepare("INSERT INTO payments(payment_id,transaction_id,sequence,kind,method_name_snapshot,amount_yen,created_at) VALUES (?,?,?,?,?,?,?)").run("payment-1", id, 1, "cash", "現金", 900, "2026-10-31T09:03:00.000Z");
    db.prepare("INSERT INTO tax_summaries(tax_summary_id,transaction_id,tax_rate_bps,taxable_gross_yen,discount_allocated_yen,taxable_net_yen,tax_amount_yen,rounding_mode) VALUES (?,?,?,?,?,?,?,?)").run("tax-1", id, 1000, 1000, 100, 900, 82, "floor");
    db.prepare("INSERT INTO print_jobs(job_id,transaction_id,printer_id,document_type,kind,payload_json,created_at,state,updated_at,source) VALUES (?,?,?,?,?,?,?,?,?,?)").run("job-1", id, "receipt-1", "receipt", "original", "{}", "2026-10-31T09:03:00.000Z", "completed", "2026-10-31T09:03:00.000Z", "test");
    const response = await app.inject({ method: "GET", url: `/api/v1/transactions/${id}/journal` });
    expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({ header: { publicReference: "1000-0013" }, lines: [{ name: "商品A", quantity: 1 }], discounts: [{ label: "会員値引", amountYen: 100 }], payments: [{ methodName: "現金", amountYen: 900 }], taxSummaries: [{ taxRateBps: 1000 }], printJobs: [{ jobId: "job-1", state: "completed" }], hasOfficialReceipt: false });
  });

  it("ジャーナル詳細で初回と再印刷を種別と元ジョブ参照で区別できる（F-144）", async () => {
    const sent: string[] = [];
    const printerHost: PrinterHost = {
      async accept(job) {
        if (job.documentType === "receipt") sent.push(job.jobId);
        if (job.documentType === "receipt" && job.kind === "original") {
          throw new PrinterHostFailure({ code: "TIMEOUT", message: "送信後に応答なし", acceptedBytes: 0, notSentProven: false, retryable: false, deviceFault: false });
        }
        return { jobId: job.jobId, bytesSha256: job.bytesSha256!, payloadLength: job.expectedBytesLength!, acceptedBytes: job.expectedBytesLength!, completionEvidence: "transport_accepted", duplicate: false };
      },
    };
    const db = openDatabase(); const app = buildApp({ database: db, printerHost }); apps.push(app);
    const eventId = "journal-reprint-event"; const businessDate = "2026-08-03"; const registerId = "register-1";
    const catalog = { eventId, products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }, { responsibleNumber: "002", displayName: "担当者", role: "operator" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const started = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001", terminalId: registerId } });
    expect(started.statusCode).toBe(201);
    const lined = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${started.json().draftId}/lines`, headers: { "if-match": String(started.json().version) }, payload: { productCode: "00000001" } });
    expect(lined.statusCode).toBe(201);
    const paid = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${started.json().draftId}/payments`, headers: { "if-match": String(lined.json().version) }, payload: { kind: "cash", tenderedYen: 500 } });
    expect(paid.statusCode).toBe(201);
    const finalized = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${started.json().draftId}/finalize`, headers: { "idempotency-key": "journal-reprint-sale" }, payload: { version: paid.json().version } });
    expect(finalized.statusCode).toBe(201);
    const tx = finalized.json();
    const settled = async (jobId: string) => {
      for (let retry = 0; retry < 100; retry++) {
        const job = (await app.inject({ method: "GET", url: `/api/v1/print-jobs/${jobId}` })).json();
        if (job.state === "completed" || job.state === "failed") return job;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("印刷ジョブが終端状態に到達しない");
    };
    const original = await settled(tx.printJobId);
    expect(original.deliveryCertainty).toBe("unknown");
    const reprint = await app.inject({ method: "POST", url: `/api/v1/transactions/${tx.transactionId}/reprints`, headers: { "x-pos-role": "manager", "x-pos-actor-id": "001" }, payload: { sourcePrintJobId: original.jobId, reason: "紙面を確認", physicalOutcome: "not_printed", riskAccepted: false } });
    expect(reprint.statusCode).toBe(201);
    const copied = await settled(reprint.json().jobId);
    expect(copied.kind).toBe("reprint");
    expect(sent).toEqual([original.jobId, copied.jobId]);
    const journal = await app.inject({ method: "GET", url: `/api/v1/transactions/${tx.transactionId}/journal` });
    expect(journal.statusCode).toBe(200);
    const jobs = journal.json().printJobs as Array<Record<string, unknown>>;
    expect(jobs).toHaveLength(2);
    expect(jobs.find((job) => job.jobId === original.jobId)).toMatchObject({ documentType: "receipt", kind: "original", sourceJobId: null, state: "failed", deliveryCertainty: "unknown" });
    expect(jobs.find((job) => job.jobId === copied.jobId)).toMatchObject({ documentType: "receipt", kind: "reprint", sourceJobId: original.jobId, state: "completed", deliveryCertainty: "accepted" });
  });

  it("印刷の応答待ちはジャーナルで送信結果を付けない（F-150）", async () => {
    const transport = new FakeTransport();
    const hostApp = buildPrinterHost({ transport });
    const makeDeferred = <T>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const acceptedByHost = makeDeferred<{ acceptedBytes: number; sentBytes: number }>();
    const replyFromHost = makeDeferred<void>();
    const printerHost: PrinterHost = {
      async accept(job) {
        const response = await hostApp.inject({ method: "POST", url: "/api/v1/print-jobs", payload: job });
        if (response.statusCode !== 201 && job.documentType === "receipt") acceptedByHost.reject(new Error(response.body));
        expect(response.statusCode).toBe(201);
        const result = response.json();
        if (job.documentType === "receipt") {
          acceptedByHost.resolve({ acceptedBytes: result.acceptedBytes, sentBytes: transport.sent.at(-1)!.length });
          await replyFromHost.promise;
        }
        return result;
      },
    };
    const db = openDatabase(); const app = buildApp({ database: db, printerHost }); apps.push(app);
    try {
      const eventId = "journal-in-flight-event"; const businessDate = "2026-08-03"; const registerId = "register-1";
      const catalog = { eventId, products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }] };
      expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
      await openRegisterForTest(app, eventId, businessDate, registerId);
      const started = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001", terminalId: registerId } });
      expect(started.statusCode).toBe(201);
      const lined = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${started.json().draftId}/lines`, headers: { "if-match": String(started.json().version) }, payload: { productCode: "00000001" } });
      expect(lined.statusCode).toBe(201);
      const paid = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${started.json().draftId}/payments`, headers: { "if-match": String(lined.json().version) }, payload: { kind: "cash", tenderedYen: 110 } });
      expect(paid.statusCode).toBe(201);
      const finalized = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${started.json().draftId}/finalize`, headers: { "idempotency-key": "journal-in-flight-sale" }, payload: { version: paid.json().version } });
      expect(finalized.statusCode).toBe(201);
      const sale = finalized.json();
      const host = await acceptedByHost.promise;
      expect(host.acceptedBytes).toBeGreaterThan(0);
      expect(host.acceptedBytes).toBe(host.sentBytes);
      const journal = await app.inject({ method: "GET", url: `/api/v1/transactions/${sale.transactionId}/journal` });
      expect(journal.statusCode).toBe(200);
      const job = (journal.json().printJobs as Array<Record<string, unknown>>).find((entry) => entry.jobId === sale.printJobId);
      expect(job).toMatchObject({ kind: "original", state: "sending", deliveryCertainty: null });
      const history = await app.inject({ method: "GET", url: `/api/v1/print-jobs/${sale.printJobId}/attempts` });
      expect(history.json().attempts[0].phase).toBe("dispatch_started");
      // 応答を解放すると完了し、送信結果が accepted になる。
      replyFromHost.resolve();
      for (let retry = 0; retry < 100; retry++) {
        const done = (await app.inject({ method: "GET", url: `/api/v1/transactions/${sale.transactionId}/journal` })).json().printJobs as Array<Record<string, unknown>>;
        const finished = done.find((entry) => entry.jobId === sale.printJobId);
        if (finished?.state === "completed") {
          expect(finished).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("印刷ジョブが完了状態に到達しない");
    } finally {
      replyFromHost.resolve();
      await hostApp.close();
    }
  });
});
