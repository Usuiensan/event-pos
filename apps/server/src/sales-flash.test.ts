import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { openDatabase, type PosDatabase } from "./db.js";
import { signInForTest } from "./test-support.js";

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });
function makeApp(options: Parameters<typeof buildApp>[0]): ReturnType<typeof buildApp> {
  const app = buildApp(options);
  apps.push(app);
  return app;
}

const managerHeaders = { "x-pos-role": "manager", "x-pos-actor-id": "001" };

function seedTransaction(db: PosDatabase, tx: { id: string; sessionId: string; eventId: string; type: "sale" | "return"; subtotal: number; discount: number; tax: number; total: number; paymentKind: string; originalTransactionId?: string; createdAt: string }) {
  db.prepare("INSERT INTO transactions (transaction_id, session_id, total_yen, idempotency_key, created_at, event_id, business_day_id, public_reference, public_reference_display, register_id, staff_id, type, subtotal_yen, discount_total_yen, tax_total_yen, tax_rounding_mode, payment_kind, original_transaction_id, reason_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'register-1', '001', ?, ?, ?, ?, 'floor', ?, ?, ?)")
    .run(tx.id, tx.sessionId, tx.total, `seed-${tx.id}`, tx.createdAt, tx.eventId, `${tx.eventId}:2026-08-03:1`, tx.id, tx.id, tx.type, tx.subtotal, tx.discount, tx.tax, tx.paymentKind, tx.originalTransactionId ?? null, tx.type === "return" ? "テスト返品" : null);
}
function seedLine(db: PosDatabase, txId: string, lineNo: number, code: string, name: string, price: number, rateBps: number, category: string, quantity: number, gross: number, discount: number, tax: number, net: number) {
  db.prepare("INSERT INTO transaction_lines (transaction_line_id, transaction_id, line_no, source_draft_line_id, product_id, product_code, product_name, price_incl_tax, tax_rate_bps, tax_category, quantity, gross_yen, discount_yen, tax_yen, net_yen, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-08-03T01:00:00.000Z')")
    .run(`line-${txId}-${lineNo}`, txId, lineNo, `draft-${txId}-${lineNo}`, code, name, price, rateBps, category, quantity, gross, discount, tax, net);
}
function seedPayment(db: PosDatabase, txId: string, kind: string, methodName: string, amount: number) {
  db.prepare("INSERT INTO payments (payment_id, transaction_id, sequence, kind, method_name_snapshot, amount_yen, tendered_yen, change_yen, created_at) VALUES (?, ?, 1, ?, ?, ?, NULL, NULL, '2026-08-03T01:00:00.000Z')")
    .run(`pay-${txId}`, txId, kind, methodName, amount);
}
function seedTax(db: PosDatabase, txId: string, rateBps: number, gross: number, discount: number, net: number, tax: number) {
  db.prepare("INSERT INTO tax_summaries (tax_summary_id, transaction_id, tax_rate_bps, taxable_gross_yen, discount_allocated_yen, taxable_net_yen, tax_amount_yen, rounding_mode) VALUES (?, ?, ?, ?, ?, ?, ?, 'floor')")
    .run(`tax-${txId}-${rateBps}`, txId, rateBps, gross, discount, net, tax);
}
function count(db: PosDatabase, sql: string): number {
  return Number((db.prepare(sql).get() as { count: number }).count);
}

describe("売上速報レポート印刷", () => {
  it("集計が精算サマリと一致し、業務データを変えずに印刷ジョブだけを登録する", async () => {
    const database = openDatabase();
    const app = makeApp({ database });
    const created = await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "flash-1", eventId: "event-flash", businessDate: "2026-08-03", cashboxId: "register-1" } });
    expect(created.statusCode).toBe(201);
    const opening = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-1/checks/opening", headers: managerHeaders, payload: { counted: [{ denomination: 1000, quantity: 3 }] } });
    expect(opening.statusCode).toBe(201);

    // 現金売上（値引きあり）・外部決済売上（税率2種）・無配売上・現金売上の全額返品
    seedTransaction(database, { id: "tx-sale-1", sessionId: "flash-1", eventId: "event-flash", type: "sale", subtotal: 1180, discount: 100, tax: 98, total: 1080, paymentKind: "cash", createdAt: "2026-08-03T01:05:00.000Z" });
    seedLine(database, "tx-sale-1", 1, "1000000000001", "新刊A", 590, 1000, "inclusive_10", 2, 1180, 100, 98, 1080);
    seedPayment(database, "tx-sale-1", "cash", "現金", 1080);
    seedTax(database, "tx-sale-1", 1000, 1180, 100, 1080, 98);
    seedTransaction(database, { id: "tx-sale-2", sessionId: "flash-1", eventId: "event-flash", type: "sale", subtotal: 608, discount: 0, tax: 53, total: 608, paymentKind: "credit", createdAt: "2026-08-03T02:05:00.000Z" });
    seedLine(database, "tx-sale-2", 1, "1000000000002", "グッズB", 500, 1000, "inclusive_10", 1, 500, 0, 45, 500);
    seedLine(database, "tx-sale-2", 2, "1000000000004", "食品D", 108, 800, "inclusive_8", 1, 108, 0, 8, 108);
    seedPayment(database, "tx-sale-2", "credit", "外部決済", 608);
    seedTax(database, "tx-sale-2", 1000, 500, 0, 500, 45);
    seedTax(database, "tx-sale-2", 800, 108, 0, 108, 8);
    seedTransaction(database, { id: "tx-sale-3", sessionId: "flash-1", eventId: "event-flash", type: "sale", subtotal: 300, discount: 300, tax: 0, total: 0, paymentKind: "no_charge", createdAt: "2026-08-03T03:05:00.000Z" });
    seedLine(database, "tx-sale-3", 1, "1000000000003", "頒布物C", 300, 1000, "inclusive_10", 1, 300, 300, 0, 0);
    seedPayment(database, "tx-sale-3", "no_charge", "無配", 0);
    database.prepare("INSERT INTO applied_discounts (applied_discount_id, transaction_id, source_key, label_snapshot, kind, value_kind, value, amount_yen, application_no, created_at) VALUES ('ad-1', 'tx-sale-3', 'manual:no_charge', '無配', 'no_charge', 'amount', 300, 300, 1, '2026-08-03T03:05:00.000Z')").run();
    seedTransaction(database, { id: "tx-return-1", sessionId: "flash-1", eventId: "event-flash", type: "return", subtotal: -1180, discount: -100, tax: -98, total: -1080, paymentKind: "cash", originalTransactionId: "tx-sale-1", createdAt: "2026-08-03T04:05:00.000Z" });
    seedLine(database, "tx-return-1", 1, "1000000000001", "新刊A", 590, 1000, "inclusive_10", -2, -1180, -100, -98, -1080);
    seedPayment(database, "tx-return-1", "cash", "現金", -1080);
    seedTax(database, "tx-return-1", 1000, -1180, -100, -1080, -98);
    // 会計時に記録される現金移動と、入金操作
    database.prepare("INSERT INTO cash_movements (session_id, type, amount_yen, transaction_id, reason, idempotency_key, actor_id, terminal_id, created_at) VALUES ('flash-1', 'sale', 1080, 'tx-sale-1', '', 'mv-sale-1', '001', 'register-1', '2026-08-03T01:05:00.000Z')").run();
    database.prepare("INSERT INTO cash_movements (session_id, type, amount_yen, transaction_id, reason, idempotency_key, actor_id, terminal_id, created_at) VALUES ('flash-1', 'return', 1080, 'tx-return-1', '', 'mv-return-1', '001', 'register-1', '2026-08-03T04:05:00.000Z')").run();
    const payIn = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-1/movements", headers: managerHeaders, payload: { type: "pay_in", amountYen: 500, reason: "追加準備金", idempotencyKey: "payin-1" } });
    expect(payIn.statusCode).toBe(201);

    const before = {
      transactions: count(database, "SELECT COUNT(*) AS count FROM transactions"),
      movements: count(database, "SELECT COUNT(*) AS count FROM cash_movements"),
      checks: count(database, "SELECT COUNT(*) AS count FROM cash_checks"),
      artifacts: count(database, "SELECT COUNT(*) AS count FROM backup_artifacts"),
      flashJobs: count(database, "SELECT COUNT(*) AS count FROM print_jobs WHERE document_type='sales-flash'"),
    };
    expect(before).toEqual({ transactions: 4, movements: 3, checks: 1, artifacts: 0, flashJobs: 0 });

    const response = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-1/sales-flash-reports", headers: managerHeaders, payload: {} });
    expect(response.statusCode).toBe(201);
    const { printJobId, report } = response.json() as { printJobId: string; report: Record<string, any> };
    expect(report.sales).toEqual({ count: 3, totalYen: 1688, itemCount: 5 });
    expect(report.returns).toEqual({ count: 1, totalYen: -1080, itemCount: -2 });
    expect(report.transactionCount).toBe(4);
    expect(report.netSalesYen).toBe(608);
    expect(report.discountYen).toBe(400);
    expect(report.noCharge).toEqual({ count: 1, totalYen: 300 });
    expect(report.taxes).toEqual([{ taxRateBps: 800, taxYen: 8 }, { taxRateBps: 1000, taxYen: 45 }]);
    expect(report.taxTotalYen).toBe(53);
    expect(report.cash).toEqual({ openingYen: 3000, saleYen: 1080, returnYen: 1080, payInYen: 500, payOutYen: 0, theoreticalYen: 3500 });

    // 精算サマリ API との突き合わせ（純売上・件数・決済別・商品別が一致する）
    const summary = await app.inject({ method: "GET", url: "/api/v1/cash-sessions/flash-1/settlement-summary", headers: managerHeaders });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().salesYen).toBe(report.netSalesYen);
    expect(summary.json().salesCount).toBe(report.transactionCount);
    expect(report.payments).toEqual(summary.json().payments);
    expect(report.products).toEqual(summary.json().products);

    // 印刷ジョブは document_type で区別でき、帳票に主要な金額が入る
    const job = database.prepare("SELECT document_type, kind, canonical_ir, payload_json FROM print_jobs WHERE job_id=?").get(printJobId) as { document_type: string; kind: string; canonical_ir: string; payload_json: string };
    expect(job.document_type).toBe("sales-flash");
    expect(job.kind).toBe("original");
    for (const text of ["売上速報", "純売上", "¥608", "理論現金", "¥3,500", "グッズB", "食品D", "精算ではありません"]) expect(job.canonical_ir).toContain(text);
    expect(JSON.parse(job.payload_json).salesFlash.netSalesYen).toBe(608);
    expect(count(database, "SELECT COUNT(*) AS count FROM audit_log WHERE action='sales_flash_report'")).toBe(1);

    // 業務データは不変で、セッションは営業中のまま
    expect(count(database, "SELECT COUNT(*) AS count FROM transactions")).toBe(before.transactions);
    expect(count(database, "SELECT COUNT(*) AS count FROM cash_movements")).toBe(before.movements);
    expect(count(database, "SELECT COUNT(*) AS count FROM cash_checks")).toBe(before.checks);
    expect(count(database, "SELECT COUNT(*) AS count FROM backup_artifacts")).toBe(before.artifacts);
    expect((database.prepare("SELECT state FROM cash_sessions WHERE session_id='flash-1'").get() as { state: string }).state).toBe("open");

    // 何度でも印刷でき、2回目は別のジョブになる
    const second = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-1/sales-flash-reports", headers: managerHeaders, payload: {} });
    expect(second.statusCode).toBe(201);
    expect(second.json().printJobId).not.toBe(printJobId);
    expect(count(database, "SELECT COUNT(*) AS count FROM print_jobs WHERE document_type='sales-flash'")).toBe(2);
  });

  it("operator は 403、未開局・精算済みは 409、存在しないセッションは 404", async () => {
    const database = openDatabase();
    const app = makeApp({ database });
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "flash-2", eventId: "event-flash", businessDate: "2026-08-03", cashboxId: "register-1" } });
    const preparing = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-2/sales-flash-reports", headers: managerHeaders, payload: {} });
    expect(preparing.statusCode).toBe(409);
    const opening = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-2/checks/opening", headers: managerHeaders, payload: { counted: [{ denomination: 1000, quantity: 3 }] } });
    expect(opening.statusCode).toBe(201);
    const operator = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-2/sales-flash-reports", headers: { "x-pos-role": "operator", "x-pos-actor-id": "003" }, payload: {} });
    expect(operator.statusCode).toBe(403);
    const missing = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/nope/sales-flash-reports", headers: managerHeaders, payload: {} });
    expect(missing.statusCode).toBe(404);
    const closing = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-2/checks/closing", headers: managerHeaders, payload: { counted: [{ denomination: 1000, quantity: 3 }] } });
    expect(closing.statusCode).toBe(201);
    const closed = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/flash-2/sales-flash-reports", headers: managerHeaders, payload: {} });
    expect(closed.statusCode).toBe(409);
  });

  it("認証有効時は別イベントの責任者にセッションを見せない", async () => {
    const database = openDatabase();
    const app = makeApp({ database, requireAuth: true });
    const catalog = (eventId: string) => ({ eventId, products: [], quickEntries: [], staffMembers: [{ responsibleNumber: "002", displayName: "店長", role: "manager" }] });
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-a/catalog", payload: catalog("event-a") })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-b/catalog", payload: catalog("event-b") })).statusCode).toBe(200);
    const openRegister = async (eventId: string) => {
      const headers = await signInForTest(app, { eventId, responsibleNumber: "002", terminalId: "register-1" });
      const business = await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers, payload: { eventId, businessDate: "2026-08-03" } });
      expect(business.statusCode).toBe(201);
      const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${business.json().businessSessionId}/registers/register-1/prepare`, headers, payload: {} });
      expect(prepared.statusCode).toBe(201);
      const sessionId = prepared.json().sessionId as string;
      const opening = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/opening`, headers, payload: { counted: [{ denomination: 1000, quantity: 1 }] } });
      expect(opening.statusCode).toBe(201);
      return { headers, sessionId };
    };
    const a = await openRegister("event-a");
    const b = await openRegister("event-b");
    const cross = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${b.sessionId}/sales-flash-reports`, headers: a.headers, payload: {} });
    expect(cross.statusCode).toBe(404);
    const own = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${b.sessionId}/sales-flash-reports`, headers: b.headers, payload: {} });
    expect(own.statusCode).toBe(201);
  });
});
