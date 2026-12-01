import { afterEach, describe, expect, it, vi } from "vitest";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { openDatabase } from "./db.js";
import { RealtimeHub } from "./realtime.js";
import { openRegisterForTest } from "./test-support.js";

const apps: FastifyInstance[] = [];
const directories: string[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

async function closeBusinessSession(app: FastifyInstance, cashSessionId: string): Promise<void> {
  const session = (await app.inject("/api/v1/business-sessions/current?eventId=demo-event-large")).json().session;
  expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${cashSessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
  expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${session.businessSessionId}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
}

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "event-pos-catalog-operation-")); directories.push(directory);
  const configDirectory = join(directory, "demo"); cpSync(resolve(import.meta.dirname, "../../../event-config/demo"), configDirectory, { recursive: true });
  const hub = new RealtimeHub(); const db = openDatabase(); const app = buildApp({ database: db, eventConfigDirectory: configDirectory, realtimeHub: hub }); apps.push(app);
  expect((await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", payload: {} })).statusCode).toBe(200);
  const catalog = (await app.inject("/api/v1/events/demo-event-large/management-config")).json().catalog;
  const cashSessionId = await openRegisterForTest(app, "demo-event-large", "2026-12-01", "register-1");
  return { app, db, hub, catalog, cashSessionId };
}

describe("営業中の商品追加・未販売商品操作API", () => {
  it("現在営業に追加した商品だけを一覧で返し、未開局では空にする", async () => {
    const { app, catalog, cashSessionId } = await fixture();
    const added = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/products", payload: { product: { productCode: "DAY-LIST", name: "一覧商品", priceInclTax: 550, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 3 } } } });
    expect(added.statusCode).toBe(201);
    await expect(app.inject("/api/v1/events/demo-event-large/products/added-in-session").then((response) => response.json())).resolves.toEqual({ products: [{ productCode: "DAY-LIST", editable: true }] });
    await closeBusinessSession(app, cashSessionId);
    expect((await app.inject("/api/v1/events/demo-event-large/products/added-in-session")).json()).toEqual({ products: [] });
  });

  it("別営業で追加した商品は現在営業の一覧に含めない", async () => {
    const { app, catalog, cashSessionId } = await fixture();
    const added = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/products", payload: { product: { productCode: "DAY-OLD", name: "前営業商品", priceInclTax: 550, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 3 } } } });
    expect(added.statusCode).toBe(201);
    await closeBusinessSession(app, cashSessionId);
    expect((await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: "demo-event-large", businessDate: "2026-12-02", terminalId: "register-1" } })).statusCode).toBe(201);
    expect((await app.inject("/api/v1/events/demo-event-large/products/added-in-session")).json()).toEqual({ products: [] });
  });
  it("商品を1件追加し、自動採番・監査・catalog.changedを記録する", async () => {
    const { app, db, hub, catalog } = await fixture();
    const notify = vi.spyOn(hub, "notifyAll");
    const response = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/products", payload: { product: { name: "当日追加", priceInclTax: 550, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 3 } } } });
    expect(response.statusCode).toBe(201);
    expect(response.json().product).toMatchObject({ name: "当日追加", productCode: expect.stringMatching(/^20\d{11}$/), inventory: { openingQuantity: 3 } });
    expect(notify).toHaveBeenCalledWith({ type: "catalog.changed", eventId: "demo-event-large" });
    const added = db.prepare("SELECT action,detail_json FROM audit_log WHERE action='product_added' AND entity_type='product'").get() as { action: string; detail_json: string };
    expect(JSON.parse(added.detail_json)).toMatchObject({ actorId: "test-operator", businessSessionId: expect.any(String), product: { name: "当日追加" } });
  });

  it("同じ営業中に追加した未販売品だけ訂正・取消でき、会計中は409になる", async () => {
    const { app, db, catalog } = await fixture();
    const added = (await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/products", payload: { product: { productCode: "DAY-001", name: "訂正前", priceInclTax: 100, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: null } } } })).json().product;
    const corrected = await app.inject({ method: "PATCH", url: "/api/v1/events/demo-event-large/products/DAY-001", payload: { product: { name: "訂正後", priceInclTax: 120, taxCategory: "inclusive_10", ageCheck: "18", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } });
    expect(corrected.statusCode).toBe(200);
    const draft = (await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId: "demo-event-large", businessDate: "2026-12-01", staffId: "test-operator", terminalId: "register-1" } })).json();
    expect((await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: "DAY-001" } })).statusCode).toBe(201);
    const blocked = await app.inject({ method: "PATCH", url: "/api/v1/events/demo-event-large/products/DAY-001", payload: { product: { name: "再訂正", priceInclTax: 130, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } });
    expect(blocked.statusCode).toBe(409);
    const canceled = await app.inject({ method: "DELETE", url: "/api/v1/events/demo-event-large/products/DAY-001" });
    expect(canceled.statusCode).toBe(409);
    db.prepare("DELETE FROM sale_draft_lines WHERE draft_id=?").run(draft.draftId);
    const deleted = await app.inject({ method: "DELETE", url: "/api/v1/events/demo-event-large/products/DAY-001" });
    expect(deleted.statusCode).toBe(200);
    expect(db.prepare("SELECT 1 FROM event_products WHERE event_id=? AND product_code=?").get("demo-event-large", added.productCode)).toBeUndefined();
  });
});
