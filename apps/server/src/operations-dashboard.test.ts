import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { openDatabase } from "./db.js";
import { PrinterHostFailure, type PrinterHost } from "./print-queue.js";
import { openRegisterForTest, signInForTest } from "./test-support.js";

const apps: FastifyInstance[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });

describe("責任者運用ダッシュボード", () => {
  it("取り置き不足を期首在庫と移動台帳のremainingで判定する", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const catalog = { eventId: "dashboard-event", products: [{ productCode: "00000001", name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 10 } }], quickEntries: [], staffMembers: [] };
    await app.inject({ method: "PUT", url: "/api/v1/events/dashboard-event/catalog", payload: catalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    db.prepare("UPDATE inventory_balances SET on_hand=0 WHERE event_id=? AND product_id=?").run(catalog.eventId, "dashboard-event:00000001");
    const response = await app.inject({ method: "GET", url: "/api/v1/operations/dashboard?eventId=dashboard-event&businessDate=2026-08-03", headers: { "x-pos-role": "manager", "x-pos-actor-id": "002" } });
    expect(response.statusCode).toBe(200); expect(response.json().holds.confirmationRequired).toEqual([]);
  });

  it("在庫ちょうど全量の取り置きは不足にせず、引当超過で不足にする", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const catalog = { eventId: "dashboard-full-event", products: [{ productCode: "00000001", name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 10 } }], quickEntries: [], staffMembers: [] };
    await app.inject({ method: "PUT", url: "/api/v1/events/dashboard-full-event/catalog", payload: catalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const full = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 10 }] } });
    expect(full.statusCode).toBe(201);
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "002" };
    const okResponse = await app.inject({ method: "GET", url: "/api/v1/operations/dashboard?eventId=dashboard-full-event&businessDate=2026-08-03", headers });
    expect(okResponse.statusCode).toBe(200); expect(okResponse.json().holds.confirmationRequired).toEqual([]);
    const over = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", allowShortage: true, lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(over.statusCode).toBe(201);
    const overResponse = await app.inject({ method: "GET", url: "/api/v1/operations/dashboard?eventId=dashboard-full-event&businessDate=2026-08-03", headers });
    expect(overResponse.statusCode).toBe(200); expect(overResponse.json().holds.confirmationRequired.length).toBeGreaterThan(0);
  });

  it("権限を要求し、DB・印刷・容量・現金・端末を一括取得する", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app); await app.ready();
    expect((await app.inject({ method: "GET", url: "/api/v1/operations/dashboard?eventId=e1&businessDate=2026-08-03" })).statusCode).toBe(401);
    await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId: "e1", staffId: "001", terminalId: "register-1", businessDate: "2026-08-03" } });
    const ws = await app.injectWS("/api/v1/events?registerId=register-1&terminalId=register-1&role=staff");
    const response = await app.inject({ method: "GET", url: "/api/v1/operations/dashboard?eventId=e1&businessDate=2026-08-03", headers: { "x-pos-role": "manager", "x-pos-actor-id": "001" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ database: { state: "ready" }, printerHost: { connected: null }, printJobs: { pending: 0, failed: 0, unknown: 0, lastSuccessfulAt: null }, storage: { database: { state: "unknown" }, artifacts: { state: "unknown" } }, lastBackup: null, registers: [{ registerId: "register-1", connected: true, terminalId: "register-1", customerDisplay: { available: false } }] });
    ws.terminate();
  });
  it("認証必須時は偽ヘッダーを拒否し、managerセッションだけを通す（F-069）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db, requireAuth: true }); apps.push(app);
    const catalog = { eventId: "dashboard-auth-event", products: [], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }, { responsibleNumber: "002", displayName: "責任者", role: "manager" }] };
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/dashboard-auth-event/catalog", payload: catalog })).statusCode).toBe(200);
    const url = "/api/v1/operations/dashboard?eventId=dashboard-auth-event&businessDate=2026-08-03";
    expect((await app.inject({ method: "GET", url, headers: { "x-pos-role": "manager", "x-pos-actor-id": "002" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const manager = await signInForTest(app, { eventId: catalog.eventId, responsibleNumber: "002", terminalId: "register-1" });
    const ok = await app.inject({ method: "GET", url, headers: manager });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("翌営業へ繰り越した取り置きは、繰越先の当日一覧に閉局阻害として出る（F-039）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const catalog = { eventId: "dashboard-carry-event", products: [{ productCode: "00000001", name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "担当", role: "operator" }, { responsibleNumber: "002", displayName: "責任者", role: "manager" }] };
    await app.inject({ method: "PUT", url: "/api/v1/events/dashboard-carry-event/catalog", payload: catalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "002" };
    const dashboard = async (date: string) => (await app.inject({ method: "GET", url: `/api/v1/operations/dashboard?eventId=${catalog.eventId}&businessDate=${date}`, headers })).json();
    const blockerIds = async (date: string) => (await dashboard(date)).holds.closingBlockers.map((item: { holdId: string }) => item.holdId);
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    expect(await blockerIds("2026-08-03")).toContain(hold.json().holdId);
    const requested = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry-request`, payload: { terminalId: "register-1" } });
    expect(requested.statusCode).toBe(200);
    const oldBusiness = (await app.inject({ method: "GET", url: `/api/v1/business-sessions/current?eventId=${catalog.eventId}` })).json().session.businessSessionId;
    db.prepare("UPDATE business_sessions SET state='closed' WHERE business_session_id=?").run(oldBusiness);
    const next = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: catalog.eventId, businessDate: "2026-08-04", terminalId: "register-1" } });
    expect(next.statusCode).toBe(201);
    const carried = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry`, payload: { businessSessionId: next.json().businessSessionId, terminalId: "register-1" } });
    expect(carried.statusCode).toBe(200);
    expect(await blockerIds("2026-08-04")).toContain(hold.json().holdId);
    expect(await blockerIds("2026-08-03")).not.toContain(hold.json().holdId);
    const close = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${next.json().businessSessionId}/close`, payload: { terminalId: "register-1" } });
    expect(close.statusCode).toBe(409); expect(close.json().error.code).toBe("ACTIVE_HOLDS_EXIST");
  });

  it("在庫管理外で作った取り置きを翌営業に繰り越し、受取を確定しても新規引当を保つ（F-164）", async () => {
    const db = openDatabase();
    const app = buildApp({ database: db });
    apps.push(app);
    const eventId = "dashboard-untracked-hold";
    const registerId = "register-1";
    const terminal = { terminalId: registerId };
    const firstDate = "2026-12-04";
    const nextDate = "2026-12-05";
    const productCode = "BOOK";
    const base = `/api/v1/events/${eventId}`;
    const save = (openingQuantity: number | null) => app.inject({ method: "PUT", url: `${base}/catalog`, payload: {
      eventId, products: [{ productCode, name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity } }],
      quickEntries: [],
    } });
    const current = async () => (await app.inject({ url: `/api/v1/business-sessions/current?eventId=${eventId}` })).json().session.businessSessionId;
    const inventory = async () => (await app.inject({ url: `${base}/inventory` })).json().products[0];
    const startDraft = async (businessDate: string) => {
      const response = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, ...terminal, staffId: "001" } });
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{ draftId: string; version: number }>();
    };
    const convert = async (businessDate: string, quantity: number) => {
      const { draftId, version } = await startDraft(businessDate);
      const added = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draftId}/lines`, headers: { "if-match": String(version) }, payload: { productCode, quantity } });
      expect(added.statusCode, added.body).toBe(201);
      return app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, ...terminal, draftId, version: added.json().version } });
    };

    expect((await save(null)).statusCode).toBe(200);
    const cashSessionId = await openRegisterForTest(app, eventId, firstDate, registerId);
    const firstBusiness = await current();
    const oldHold = await convert(firstDate, 2);
    expect(oldHold.statusCode, oldHold.body).toBe(201);
    const holdUrl = `/api/v1/holds/${oldHold.json().holdId}`;
    expect(await inventory()).toMatchObject({ tracked: false, reserved: null });
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=?").get(eventId)).toEqual({ reserved: 0 });
    expect(db.prepare("SELECT quantity, reserves_inventory FROM hold_lines WHERE hold_id=?").get(oldHold.json().holdId))
      .toEqual({ quantity: 2, reserves_inventory: 0 });
    expect((await app.inject({ method: "POST", url: `${holdUrl}/carry-request`, payload: terminal })).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST", url: `/api/v1/cash-sessions/${cashSessionId}/checks/closing`, payload: { ...terminal, counted: [] },
      headers: { "idempotency-key": "f164-close" },
    })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${firstBusiness}/close`, payload: terminal })).statusCode).toBe(200);

    expect((await save(1)).statusCode).toBe(200);
    await openRegisterForTest(app, eventId, nextDate, registerId);
    const carried = await app.inject({ method: "POST", url: `${holdUrl}/carry`, payload: { ...terminal, businessSessionId: await current() } });
    expect(carried.statusCode, carried.body).toBe(200);
    expect(await inventory()).toMatchObject({ tracked: true, remaining: 1, reserved: 0, available: 1 });
    const dashboard = await app.inject({
      url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${nextDate}`,
      headers: { "x-pos-role": "manager", "x-pos-actor-id": "001" },
    });
    expect(dashboard.statusCode, dashboard.body).toBe(200);
    expect(dashboard.json().holds.confirmationRequired).toEqual([]);
    const newHold = await convert(nextDate, 1);
    expect(newHold.statusCode, newHold.body).toBe(201);
    expect(await inventory()).toMatchObject({ remaining: 1, reserved: 1, available: 0 });

    const draft = await startDraft(nextDate);
    const draftUrl = `/api/v1/sale-drafts/${draft.draftId}`;
    const claimed = await app.inject({ method: "POST", url: `${holdUrl}/claim`, payload: draft });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const paid = await app.inject({ method: "POST", url: `${draftUrl}/payments`, headers: { "if-match": String(claimed.json().version) }, payload: { kind: "credit" } });
    expect(paid.statusCode, paid.body).toBe(201);
    const finalized = await app.inject({
      method: "POST", url: `${draftUrl}/finalize`, headers: { "idempotency-key": "f164-pickup" }, payload: { version: paid.json().version },
    });
    expect(finalized.statusCode, finalized.body).toBe(201);
    expect(await inventory()).toMatchObject({ remaining: -1, reserved: 1, available: -2 });
    expect(db.prepare("SELECT type, quantity_delta FROM inventory_movements WHERE event_id=?").all(eventId))
      .toEqual([{ type: "sale", quantity_delta: -2 }]);
  });

  it("受取直後と保留中は閉局阻害一覧に表示し、受取会計の確定後に消す（F-054）", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    const eventId = "dashboard-pickup";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const productCode = "00000001";
    const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: {
      eventId, products: [{ productCode, name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }], quickEntries: [], staffMembers: [],
    } });
    expect(saved.statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, lines: [{ productCode, quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const { holdId } = hold.json();
    const started = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, terminalId: registerId, staffId: "002" } });
    expect(started.statusCode).toBe(201);
    const { draftId, version } = started.json();
    const claimed = await app.inject({ method: "POST", url: `/api/v1/holds/${holdId}/claim`, payload: { draftId, version } });
    expect(claimed.statusCode).toBe(200);
    const closingBlockers = async (date = businessDate) => {
      const response = await app.inject({ url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${date}`, headers: { "x-pos-role": "manager", "x-pos-actor-id": "002" } });
      expect(response.statusCode).toBe(200);
      return response.json().holds.closingBlockers;
    };
    expect(await closingBlockers()).toMatchObject([{ holdId, state: "claimed" }]);
    expect(await closingBlockers("2026-08-04")).toEqual([]);

    const draftUrl = `/api/v1/sale-drafts/${draftId}`;
    const parked = await app.inject({ method: "POST", url: `${draftUrl}/park`, headers: { "if-match": String(claimed.json().version) }, payload: { terminalId: registerId } });
    expect(parked.statusCode).toBe(201);
    expect(await closingBlockers()).toMatchObject([{ holdId, state: "claimed" }]);

    const resumed = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/parked-drafts/resume`, payload: { parkReference: parked.json().parkReference, terminalId: registerId, eventId } });
    expect(resumed.statusCode).toBe(200);
    const paid = await app.inject({ method: "POST", url: `${draftUrl}/payments`, headers: { "if-match": String(resumed.json().version) }, payload: { kind: "credit" } });
    expect(paid.statusCode).toBe(201);
    expect(await closingBlockers()).toMatchObject([{ holdId, state: "claimed" }]);
    const finalized = await app.inject({ method: "POST", url: `${draftUrl}/finalize`, headers: { "idempotency-key": "dashboard-pickup-finalize" }, payload: { version: paid.json().version } });
    expect(finalized.statusCode).toBe(201);
    expect(await closingBlockers()).toEqual([]);
  });

  it("用紙切れで止まった取り置き票を要確認一覧に出す（F-115）", async () => {
    const printerHost: PrinterHost = {
      async accept(job) {
        if (job.documentType === "hold_ticket") throw new PrinterHostFailure({ code: "PAPER_OUT", message: "用紙切れ", acceptedBytes: 0, notSentProven: true, retryable: false, deviceFault: true });
        return { jobId: job.jobId, bytesSha256: job.bytesSha256!, payloadLength: job.expectedBytesLength!, acceptedBytes: job.expectedBytesLength!, completionEvidence: "transport_accepted", duplicate: false };
      },
    };
    const app = buildApp({ database: openDatabase(), printerHost }); apps.push(app);
    const eventId = "dashboard-hold-print";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const productCode = "00000001";
    const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: {
      eventId, products: [{ productCode, name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }], quickEntries: [], staffMembers: [],
    } });
    expect(saved.statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, lines: [{ productCode, quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const { holdId, printJobId } = hold.json();
    const job = await app.inject({ method: "GET", url: `/api/v1/print-jobs/${printJobId}` });
    expect(job.json().state).toBe("retry_wait");
    expect(job.json().deliveryCertainty).toBe("not_sent");
    const dashboard = await app.inject({ url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers: { "x-pos-role": "manager", "x-pos-actor-id": "002" } });
    expect(dashboard.statusCode).toBe(200);
    const closingBlocker = dashboard.json().holds.closingBlockers.find((item: { holdId: string }) => item.holdId === holdId);
    expect(closingBlocker.printAttention).toBe(1);
    expect(dashboard.json().holds.confirmationRequired).toHaveLength(1);
    expect(dashboard.json().holds.confirmationRequired[0].holdId).toBe(holdId);
  });

  it("同じ現金箱の点検を営業ごとの現金セッションに紐づける（F-055）", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    const eventId = "dashboard-cash";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: { eventId, products: [], quickEntries: [], staffMembers: [] } });
    expect(saved.statusCode).toBe(200);
    const firstId = await openRegisterForTest(app, eventId, businessDate, registerId);
    const current = await app.inject({ url: `/api/v1/business-sessions/current?eventId=${eventId}` });
    expect(current.statusCode).toBe(200);
    const { businessSessionId } = current.json().session;
    for (const kind of ["interim", "closing"]) {
      const result = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${firstId}/checks/${kind}`, payload: { counted: [], terminalId: registerId } });
      expect(result.statusCode).toBe(201);
    }
    const closed = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${businessSessionId}/close`, payload: { terminalId: registerId } });
    expect(closed.statusCode).toBe(200);
    const second = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId, businessDate, terminalId: registerId } });
    expect(second.statusCode).toBe(201);
    expect(second.json().sessionNo).toBe(2);
    const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${second.json().businessSessionId}/registers/${registerId}/prepare`, payload: { terminalId: registerId } });
    expect(prepared.statusCode).toBe(201);
    const secondId = prepared.json().sessionId;

    const cashStatus = async () => {
      const response = await app.inject({ url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers: { "x-pos-role": "manager", "x-pos-actor-id": "002" } });
      expect(response.statusCode).toBe(200);
      return response.json().cash;
    };
    const before = await cashStatus();
    expect(before.sessions).toHaveLength(2);
    expect(before.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: firstId, cashboxId: registerId, state: "closed" }),
      expect.objectContaining({ sessionId: secondId, cashboxId: registerId, state: "preparing" }),
    ]));
    expect(before.checks.map(({ sessionId, kind }: { sessionId: string; kind: string }) => `${sessionId}:${kind}`).sort()).toEqual([`${firstId}:closing`, `${firstId}:interim`, `${firstId}:opening`]);

    const opened = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${secondId}/checks/opening`, payload: { counted: [], terminalId: registerId } });
    expect(opened.statusCode).toBe(201);
    const after = await cashStatus();
    expect(after.sessions).toEqual(before.sessions.map((session: { sessionId: string }) => session.sessionId === secondId ? { ...session, state: "open", openingYen: 0 } : session));
    expect(after.checks).toHaveLength(before.checks.length + 1);
    expect(after.checks).toEqual(expect.arrayContaining([...before.checks, expect.objectContaining({ sessionId: secondId, kind: "opening" })]));
  });

  it("仮商品で作成した取り置きは正式登録後も不足にせず、引当ありの取り置きだけを不足にする（F-143）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const eventId = "dashboard-provisional-event";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const productCode = "4901234567894";
    const baseProduct = { productCode: "00000001", name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } };
    const catalog = { eventId, products: [baseProduct], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }, { responsibleNumber: "002", displayName: "担当者", role: "operator" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const started = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001", terminalId: registerId } });
    expect(started.statusCode).toBe(201);
    const draft = started.json();
    const unregistered = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/unregistered-lines`, headers: { "if-match": String(draft.version) }, payload: { productCode, priceInclTax: 500, taxRate: 10 } });
    expect(unregistered.statusCode).toBe(201);
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "001" };
    const dashboard = async () => (await app.inject({ method: "GET", url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers })).json();
    const createHold = async (allowShortage = false) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, allowShortage, lines: [{ productCode, quantity: 1 }] } });
      expect(response.statusCode).toBe(201);
      return response.json();
    };
    const provisional = await createHold();
    expect((await dashboard()).holds.confirmationRequired).toEqual([]);
    const registered = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: { ...catalog, products: [{ ...baseProduct, productCode, inventory: { openingQuantity: 0 } }] } });
    expect(registered.statusCode).toBe(200);
    const normal = await createHold(true);
    const reservesOf = (holdId: string) => (db.prepare("SELECT reserves_inventory FROM hold_lines WHERE hold_id=?").get(holdId) as { reserves_inventory: number }).reserves_inventory;
    expect(reservesOf(provisional.holdId)).toBe(0);
    expect(reservesOf(normal.holdId)).toBe(1);
    const inventory = (await app.inject({ method: "GET", url: `/api/v1/events/${eventId}/inventory` })).json().products[0];
    expect(inventory.reserved).toBe(1);
    expect(inventory.available).toBe(-1);
    const after = await dashboard();
    const blockerOf = (holdId: string) => after.holds.closingBlockers.find((entry: { holdId: string }) => entry.holdId === holdId);
    expect(blockerOf(provisional.holdId)).toBeDefined();
    expect(blockerOf(provisional.holdId).shortage).toBe(0);
    expect(blockerOf(normal.holdId).shortage).toBe(1);
    expect(after.holds.confirmationRequired.map((entry: { holdId: string }) => entry.holdId)).toEqual([normal.holdId]);
  });

  it("在庫不足の取り置きは受取会計に入れても確認一覧に残し、不足のない受取中は出さない（F-157）", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    const eventId = "dashboard-claimed-shortage";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "001" };
    const catalog = { eventId, products: [
      { productCode: "BOOK", name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 1 } },
      { productCode: "BOOK2", name: "在庫十分な商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } },
    ], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const dashboard = async () => (await app.inject({ method: "GET", url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers })).json();
    const startDraft = async () => {
      const draft = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001", terminalId: registerId } });
      expect(draft.statusCode, draft.body).toBe(201);
      return draft.json();
    };
    const holdOf = async (productCode: string) => {
      const draft = await startDraft();
      const added = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode, quantity: 1 } });
      expect(added.statusCode, added.body).toBe(201);
      const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, draftId: draft.draftId, version: added.json().version } });
      expect(hold.statusCode, hold.body).toBe(201);
      return hold.json();
    };
    const shortHold = await holdOf("BOOK");
    const okHold = await holdOf("BOOK2");
    const adjust = await app.inject({ method: "POST", url: `/api/v1/events/${eventId}/inventory/adjustments`, payload: { productCode: "BOOK", newOnHand: 0, reason: "棚卸しで在庫なしを確認" }, headers });
    expect(adjust.statusCode, adjust.body).toBe(200);
    expect(adjust.json()).toMatchObject({ remaining: 0, reserved: 1, available: -1 });
    const before = await dashboard();
    expect(before.holds.confirmationRequired).toMatchObject([{ holdId: shortHold.holdId, shortage: 1 }]);
    const claim = async (holdId: string) => {
      const pickup = await startDraft();
      const claimed = await app.inject({ method: "POST", url: `/api/v1/holds/${holdId}/claim`, payload: { draftId: pickup.draftId, version: pickup.version } });
      expect(claimed.statusCode, claimed.body).toBe(200);
    };
    await claim(shortHold.holdId);
    await claim(okHold.holdId);
    const after = await dashboard();
    expect(after.holds.closingBlockers).toHaveLength(2);
    expect(after.holds.closingBlockers.find((entry: { holdId: string }) => entry.holdId === shortHold.holdId))
      .toMatchObject({ holdId: shortHold.holdId, state: "claimed", shortage: 1 });
    expect(after.holds.confirmationRequired.map((entry: { holdId: string }) => entry.holdId)).toEqual([shortHold.holdId]);
    expect(after.holds.confirmationRequired[0]).toMatchObject({ holdId: shortHold.holdId, state: "claimed", shortage: 1 });
  });

  it("仮商品の取り置きでも印刷異常があれば要確認一覧に出す（F-143）", async () => {
    const printerHost: PrinterHost = {
      async accept(job) {
        if (job.documentType === "hold_ticket") throw new PrinterHostFailure({ code: "PAPER_OUT", message: "用紙切れ", acceptedBytes: 0, notSentProven: true, retryable: false, deviceFault: true });
        return { jobId: job.jobId, bytesSha256: job.bytesSha256!, payloadLength: job.expectedBytesLength!, acceptedBytes: job.expectedBytesLength!, completionEvidence: "transport_accepted", duplicate: false };
      },
    };
    const app = buildApp({ database: openDatabase(), printerHost }); apps.push(app);
    const eventId = "dashboard-provisional-print";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const productCode = "4901234567894";
    const catalog = { eventId, products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const started = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001", terminalId: registerId } });
    expect(started.statusCode).toBe(201);
    const draft = started.json();
    const unregistered = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/unregistered-lines`, headers: { "if-match": String(draft.version) }, payload: { productCode, priceInclTax: 500, taxRate: 10 } });
    expect(unregistered.statusCode).toBe(201);
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, lines: [{ productCode, quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const dashboard = await app.inject({ method: "GET", url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers: { "x-pos-role": "manager", "x-pos-actor-id": "001" } });
    expect(dashboard.statusCode).toBe(200);
    const entry = dashboard.json().holds.confirmationRequired.find((item: { holdId: string }) => item.holdId === hold.json().holdId);
    expect(entry).toBeDefined();
    expect(entry.printAttention).toBe(1);
    expect(entry.shortage).toBe(0);
  });

  it("下書きのない開局済みレジが切断後も端末一覧に残る（F-161）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const eventId = "dashboard-disconnected-event"; const businessDate = "2026-12-05";
    const catalog = { eventId, products: [{ productCode: "00000001", name: "試験商品", priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "管理者", role: "admin" }] };
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, "register-1");
    await openRegisterForTest(app, eventId, businessDate, "register-2");
    const started = await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId, businessDate, staffId: "001", terminalId: "register-1" } });
    expect(started.statusCode).toBe(201);
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "001" };
    const url = `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`;
    const snapshot = async () => (await app.inject({ method: "GET", url, headers })).json();
    const registersOf = (data: { registers: Array<{ registerId: string; connected: boolean }> }) => data.registers.map((register) => ({ registerId: register.registerId, connected: register.connected }));
    const ws = await app.injectWS("/api/v1/events?registerId=register-2&terminalId=register-2&role=staff");
    const before = await snapshot();
    expect(before.cash.sessions.map((session: { cashboxId: string; state: string }) => ({ cashboxId: session.cashboxId, state: session.state }))).toEqual([{ cashboxId: "register-1", state: "open" }, { cashboxId: "register-2", state: "open" }]);
    expect(registersOf(before)).toEqual([{ registerId: "register-1", connected: false }, { registerId: "register-2", connected: true }]);
    ws.terminate();
    let after = await snapshot();
    for (let retry = 0; retry < 50 && after.registers.some((register: { registerId: string; connected: boolean }) => register.registerId === "register-2" && register.connected); retry++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      after = await snapshot();
    }
    expect(registersOf(after)).toEqual([{ registerId: "register-1", connected: false }, { registerId: "register-2", connected: false }]);
  });

  // F-173: 取り置き票の初回印刷を取り消して再印刷が完了しても、印刷要確認が残る欠陥の回帰テスト。
  it("取り置き票の取消後に再印刷が完了すれば印刷要確認が消える（F-173）", async () => {
    let paperOut = true;
    const printerHost: PrinterHost = {
      async accept(job) {
        if (job.documentType === "hold_ticket" && paperOut) throw new PrinterHostFailure({ code: "PAPER_OUT", message: "用紙切れ", acceptedBytes: 0, notSentProven: true, retryable: false, deviceFault: true });
        return { jobId: job.jobId, bytesSha256: job.bytesSha256!, payloadLength: job.expectedBytesLength!, acceptedBytes: job.expectedBytesLength!, completionEvidence: "transport_accepted", duplicate: false };
      },
    };
    const db = openDatabase(); const app = buildApp({ database: db, printerHost }); apps.push(app);
    const eventId = "dashboard-hold-cancel-reprint";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const productCode = "00000001";
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "002" };
    const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: {
      eventId, products: [{ productCode, name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }], quickEntries: [], staffMembers: [],
    } });
    expect(saved.statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, lines: [{ productCode, quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const { holdId, printJobId } = hold.json();
    const waitJob = async (jobId: string, state: string) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const job = await app.inject({ method: "GET", url: `/api/v1/print-jobs/${jobId}` });
        if (job.json().state === state) return job.json();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`印刷ジョブが ${state} になりませんでした`);
    };
    const dashboard = async () => {
      const response = await app.inject({ method: "GET", url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    await waitJob(printJobId, "retry_wait");
    // 用紙切れで停止中は printAttention=1
    let data = await dashboard();
    expect(data.holds.confirmationRequired.find((item: { holdId: string }) => item.holdId === holdId)?.printAttention).toBe(1);
    expect(data.holds.closingBlockers.find((item: { holdId: string }) => item.holdId === holdId)).toBeDefined();

    const canceled = await app.inject({ method: "POST", url: `/api/v1/print-jobs/${printJobId}/cancel`, headers });
    expect(canceled.statusCode).toBe(200);
    expect(canceled.json()).toMatchObject({ state: "canceled", deliveryCertainty: "not_sent" });
    paperOut = false;
    const reprint = await app.inject({ method: "POST", url: `/api/v1/holds/${holdId}/reprint`, headers, payload: { reason: "用紙補充後の再印刷", terminalId: registerId } });
    expect(reprint.statusCode).toBe(201);
    const reprinted = await waitJob(reprint.json().printJobId, "completed");
    expect(reprinted).toMatchObject({ kind: "reprint", deliveryCertainty: "accepted" });
    // 再印刷の完了後は印刷要確認が消える。不足・繰越がない取り置きは要確認一覧から消え、
    // active の間は閉局阻害一覧に残る。
    data = await dashboard();
    expect(data.printJobs).toMatchObject({ pending: 0, failed: 0, unknown: 0 });
    expect(data.holds.confirmationRequired.find((item: { holdId: string }) => item.holdId === holdId)).toBeUndefined();
    const blocker = data.holds.closingBlockers.find((item: { holdId: string }) => item.holdId === holdId);
    expect(blocker).toBeDefined();
    expect(blocker.printAttention).toBe(0);
    expect(blocker.shortage).toBe(0);
  });

  it("結果不明の取り置き票は要確認一覧に残る（F-173）", async () => {
    const printerHost: PrinterHost = {
      async accept(job) {
        return { jobId: job.jobId, bytesSha256: job.bytesSha256!, payloadLength: job.expectedBytesLength!, acceptedBytes: job.expectedBytesLength!, completionEvidence: "transport_accepted", duplicate: false };
      },
    };
    const db = openDatabase(); const app = buildApp({ database: db, printerHost }); apps.push(app);
    const eventId = "dashboard-hold-unknown-print";
    const businessDate = "2026-08-03";
    const registerId = "register-1";
    const productCode = "00000001";
    const headers = { "x-pos-role": "manager", "x-pos-actor-id": "002" };
    const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: {
      eventId, products: [{ productCode, name: "予約商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }], quickEntries: [], staffMembers: [],
    } });
    expect(saved.statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, lines: [{ productCode, quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const { holdId, printJobId } = hold.json();
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await app.inject({ method: "GET", url: `/api/v1/print-jobs/${printJobId}` });
      if (job.json().state === "completed") break;
      if (attempt === 99) throw new Error("印刷ジョブが completed になりませんでした");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    db.prepare("UPDATE print_jobs SET delivery_certainty='unknown' WHERE job_id=?").run(printJobId);
    const dashboard = await app.inject({ method: "GET", url: `/api/v1/operations/dashboard?eventId=${eventId}&businessDate=${businessDate}`, headers });
    expect(dashboard.statusCode).toBe(200);
    const entry = dashboard.json().holds.confirmationRequired.find((item: { holdId: string }) => item.holdId === holdId);
    expect(entry).toBeDefined();
    expect(entry.printAttention).toBe(1);
  });
});
