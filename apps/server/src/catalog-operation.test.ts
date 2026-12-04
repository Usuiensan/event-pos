import { afterEach, describe, expect, it, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCatalog } from "@event-pos/catalog-config";
import type { EventCatalog } from "@event-pos/contracts";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { getCatalog, openDatabase } from "./db.js";
import { RealtimeHub } from "./realtime.js";
import { openRegisterForTest } from "./test-support.js";

const apps: FastifyInstance[] = [];
const directories: string[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const eventId = "demo-event-large";
const eventPath = `/api/v1/events/${eventId}`;
const productCode = "DAY-CANCEL";
const productPath = `${eventPath}/products/${productCode}`;

function addProduct(app: FastifyInstance, catalog: EventCatalog, openingQuantity: number) {
  return app.inject({
    method: "POST", url: `${eventPath}/products`,
    payload: { product: { productCode, name: "取消確認商品", priceInclTax: 500, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs![0]!.id, inventory: { openingQuantity } } },
  });
}

async function closeBusinessSession(app: FastifyInstance, cashSessionId: string): Promise<void> {
  const session = (await app.inject("/api/v1/business-sessions/current?eventId=demo-event-large")).json().session;
  expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${cashSessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
  expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${session.businessSessionId}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
}

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "event-pos-catalog-operation-")); directories.push(directory);
  const configDirectory = join(directory, "demo"); cpSync(resolve(import.meta.dirname, "../../../event-config/demo"), configDirectory, { recursive: true });
  const databasePath = join(directory, "pos.sqlite");
  const hub = new RealtimeHub(); const db = openDatabase(databasePath); const app = buildApp({ database: db, eventConfigDirectory: configDirectory, realtimeHub: hub }); apps.push(app);
  expect((await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", payload: {} })).statusCode).toBe(200);
  const catalog = (await app.inject("/api/v1/events/demo-event-large/management-config")).json().catalog;
  const cashSessionId = await openRegisterForTest(app, "demo-event-large", "2026-12-01", "register-1");
  return { app, db, hub, catalog, cashSessionId, configDirectory, databasePath };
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
    const { productCode: firstCode } = response.json().product;
    expect((await app.inject({ method: "DELETE", url: `${eventPath}/products/${firstCode}` })).statusCode).toBe(200);
    const next = await app.inject({ method: "POST", url: `${eventPath}/products`, payload: { product: { name: "次の追加商品", priceInclTax: 550, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 1 } } } });
    expect(next.statusCode, next.body).toBe(201);
    expect(next.json().product.productCode).not.toBe(firstCode);
  });

  it("同じ営業中に追加した未販売品だけ訂正・取消でき、会計中は409になる", async () => {
    const { app, db, catalog } = await fixture();
    const added = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/products", payload: { product: { productCode: "DAY-001", name: "訂正前", priceInclTax: 100, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: null } } } });
    expect(added.statusCode).toBe(201);
    const corrected = await app.inject({ method: "PATCH", url: "/api/v1/events/demo-event-large/products/DAY-001", payload: { product: { name: "訂正後", priceInclTax: 120, taxCategory: "inclusive_10", ageCheck: "18", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } });
    expect(corrected.statusCode).toBe(200);
    const draft = (await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId: "demo-event-large", businessDate: "2026-12-01", staffId: "test-operator", terminalId: "register-1" } })).json();
    expect((await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: "DAY-001" } })).statusCode).toBe(201);
    const blocked = await app.inject({ method: "PATCH", url: "/api/v1/events/demo-event-large/products/DAY-001", payload: { product: { name: "再訂正", priceInclTax: 130, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } });
    expect(blocked.statusCode).toBe(409);
    const canceled = await app.inject({ method: "DELETE", url: "/api/v1/events/demo-event-large/products/DAY-001" });
    expect(canceled.statusCode).toBe(409);
    expect(canceled.json().error.code).toBe("PRODUCT_ALREADY_USED");
    expect(db.prepare("SELECT sale_state FROM event_products WHERE event_id=? AND product_code='DAY-001'").get(eventId)).toEqual({ sale_state: "on_sale" });
  });

  it("会計全体を中止した後は未販売品の訂正・取消ができる（F-155）", async () => {
    const { app, catalog } = await fixture();
    const added = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/products", payload: { product: { productCode: "DAY-155", name: "中止後訂正商品", priceInclTax: 100, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } });
    expect(added.statusCode).toBe(201);
    const draft = (await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId: "demo-event-large", businessDate: "2026-12-01", staffId: "test-operator", terminalId: "register-1" } })).json();
    const lined = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`, headers: { "if-match": String(draft.version) }, payload: { productCode: "DAY-155" } });
    expect(lined.statusCode).toBe(201);
    expect((await app.inject({ method: "PATCH", url: "/api/v1/events/demo-event-large/products/DAY-155", payload: { product: { name: "訂正", priceInclTax: 110, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } })).statusCode).toBe(409);
    const canceled = await app.inject({ method: "DELETE", url: `/api/v1/sale-drafts/${draft.draftId}`, headers: { "if-match": String(lined.json().version) } });
    expect(canceled.statusCode).toBe(200);
    expect(canceled.json().state).toBe("canceled");
    expect((await app.inject("/api/v1/events/demo-event-large/products/added-in-session")).json().products).toEqual([{ productCode: "DAY-155", editable: true }]);
    const corrected = await app.inject({ method: "PATCH", url: "/api/v1/events/demo-event-large/products/DAY-155", payload: { product: { name: "訂正後", priceInclTax: 120, taxCategory: "inclusive_10", ageCheck: "none", tabId: catalog.productTabs[0].id, inventory: { openingQuantity: 2 } } } });
    expect(corrected.statusCode).toBe(200);
    const removed = await app.inject({ method: "DELETE", url: "/api/v1/events/demo-event-large/products/DAY-155" });
    expect(removed.statusCode).toBe(200);
  });

  it("取消済み明細だけの商品を販売停止にし、同じコードの再追加で商品IDと在庫移動を引き継ぐ", async () => {
    const { app, db, catalog, configDirectory } = await fixture();
    const added = await addProduct(app, catalog, 3);
    expect(added.statusCode, added.body).toBe(201);
    const readProduct = () => db.prepare("SELECT product_id, sale_state FROM event_products WHERE event_id=? AND product_code=?").get(eventId, productCode);
    const productId = String(readProduct()?.product_id);
    const readBalance = () => db.prepare("SELECT on_hand, reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(eventId, productId);
    expect(readBalance()).toEqual({ on_hand: 3, reserved: 0 });
    const adjustment = await app.inject({ method: "POST", url: `${eventPath}/inventory/adjustments`, payload: { productCode, newOnHand: 5, reason: "棚卸し" } });
    expect(adjustment.statusCode, adjustment.body).toBe(200);
    const readMovements = () => db.prepare("SELECT type, quantity_delta FROM inventory_movements WHERE product_id=? ORDER BY type").all(productId);
    const openingMovements = [{ type: "adjustment", quantity_delta: 2 }];
    const start = await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", payload: { eventId, businessDate: "2026-12-01", staffId: "test-operator", terminalId: "register-1" } });
    expect(start.statusCode, start.body).toBe(201);
    const draftPath = `/api/v1/sale-drafts/${start.json().draftId}`;
    const addLine = (version: number) => app.inject({ method: "POST", url: `${draftPath}/lines`, headers: { "if-match": String(version) }, payload: { productCode } });
    const line = await addLine(start.json().version);
    expect(line.statusCode, line.body).toBe(201);
    const removed = await app.inject({ method: "DELETE", url: `${draftPath}/lines/${line.json().lines[0].lineId}`, headers: { "if-match": String(line.json().version) } });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().lines[0]).toMatchObject({ status: "canceled", productId });

    const canceled = await app.inject({ method: "DELETE", url: productPath });
    expect(canceled.statusCode, canceled.body).toBe(200);
    expect(canceled.json().canceled).toBe(true);
    expect(readProduct()).toEqual({ product_id: productId, sale_state: "off_sale" });
    expect(readBalance()).toEqual({ on_hand: 5, reserved: 0 });
    const savedCatalog = (await app.inject(`${eventPath}/catalog`)).json().catalog as EventCatalog;
    expect(savedCatalog.products.some((item) => item.productCode === productCode)).toBe(false);
    expect((await buildCatalog(configDirectory)).products.some((item) => item.productCode === productCode)).toBe(false);
    const retry = await addLine(removed.json().version);
    expect(retry.statusCode, retry.body).toBe(409);
    expect(retry.json().error.code).toBe("PRODUCT_OFF_SALE");
    expect((await app.inject(`${eventPath}/products/added-in-session`)).json().products).toEqual([]);
    expect((await app.inject(draftPath)).json().lines).toEqual(removed.json().lines);
    expect(db.prepare("SELECT COUNT(*) AS count FROM transactions").get()).toEqual({ count: 0 });
    expect(readMovements()).toEqual(openingMovements);

    const readded = await addProduct(app, catalog, 7);
    expect(readded.statusCode, readded.body).toBe(201);
    expect(readProduct()).toEqual({ product_id: productId, sale_state: "on_sale" });
    expect(readBalance()).toEqual({ on_hand: 9, reserved: 0 });
    expect(readMovements()).toEqual(openingMovements);
    const newLine = await addLine(removed.json().version);
    expect(newLine.statusCode, newLine.body).toBe(201);
    expect(newLine.json().lines).toMatchObject([{ status: "canceled", productId }, { status: "active", productId }]);
    const pay = await app.inject({ method: "POST", url: `${draftPath}/payments`, headers: { "if-match": String(newLine.json().version) }, payload: { kind: "cash", tenderedYen: 500 } });
    expect(pay.statusCode, pay.body).toBe(201);
    const finalized = await app.inject({ method: "POST", url: `${draftPath}/finalize`, headers: { "idempotency-key": "f130-sale" }, payload: { version: pay.json().version } });
    expect(finalized.statusCode, finalized.body).toBe(201);
    expect(readBalance()).toEqual({ on_hand: 8, reserved: 0 });
    expect(readMovements()).toEqual([...openingMovements, { type: "sale", quantity_delta: -1 }]);
  });

  it("商品取消の監査に失敗するとSQLiteとYAMLへの変更が残らない", async () => {
    const { app, db, hub, catalog, configDirectory } = await fixture();
    const added = await addProduct(app, catalog, 3);
    expect(added.statusCode, added.body).toBe(201);
    const before = getCatalog(db, eventId);
    const yamlBefore = await buildCatalog(configDirectory);
    const notify = vi.spyOn(hub, "notifyAll");
    db.exec(`CREATE TRIGGER fail_product_cancel BEFORE INSERT ON audit_log
      WHEN NEW.action='product_canceled' AND NEW.entity_type='product'
      BEGIN SELECT RAISE(ABORT, '取消監査の書き込み失敗'); END`);

    const failed = await app.inject({ method: "DELETE", url: productPath });
    expect(failed.statusCode, failed.body).toBe(500);
    expect(failed.json().error).toMatchObject({ code: "CONFIG_SAVE_FAILED", message: "設定を保存できません" });
    expect(getCatalog(db, eventId)).toEqual(before);
    expect(await buildCatalog(configDirectory)).toEqual(yamlBefore);
    expect(db.prepare("SELECT sale_state FROM event_products WHERE event_id=? AND product_code=?").get(eventId, productCode)).toEqual({ sale_state: "on_sale" });
    expect(db.prepare("SELECT on_hand, reserved FROM inventory_balances WHERE product_id=?").get(`${eventId}:${productCode}`)).toEqual({ on_hand: 3, reserved: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='product_canceled'").get()).toEqual({ count: 0 });
    expect(notify).not.toHaveBeenCalled();
  });

  it("YAML書き込み失敗後に旧YAMLを読み込んでも商品は販売停止のまま", async () => {
    const { app, db, hub, catalog, cashSessionId, configDirectory } = await fixture();
    const added = await addProduct(app, catalog, 3);
    expect(added.statusCode, added.body).toBe(201);
    const notify = vi.spyOn(hub, "notifyAll");
    mkdirSync(join(configDirectory, "event.yaml.tmp"));
    const failed = await app.inject({ method: "DELETE", url: productPath });
    expect(failed.statusCode, failed.body).toBe(500);
    expect(failed.json().error.message).toContain("商品は販売停止になりました");
    expect(notify).toHaveBeenCalledWith({ type: "catalog.changed", eventId });
    expect((await buildCatalog(configDirectory)).products.find((item) => item.productCode === productCode)?.saleState).toBe("on_sale");
    const afterCancel = getCatalog(db, eventId)!;
    expect((JSON.parse(afterCancel.catalogJson) as EventCatalog).products.some((item) => item.productCode === productCode)).toBe(false);

    await closeBusinessSession(app, cashSessionId);
    const reload = await app.inject({ method: "POST", url: `${eventPath}/catalog/reload`, payload: {} });
    expect(reload.statusCode, reload.body).toBe(400);
    expect(reload.json().message).toContain("取消済みの商品");
    expect(getCatalog(db, eventId)).toEqual(afterCancel);
    expect(db.prepare("SELECT sale_state FROM event_products WHERE event_id=? AND product_code=?").get(eventId, productCode)).toEqual({ sale_state: "off_sale" });
  });

  it("Gitの反映処理に失敗してもYAMLとSQLiteでは取消済みになる", async () => {
    const { app, catalog, configDirectory, databasePath } = await fixture();
    const added = await addProduct(app, catalog, 3);
    expect(added.statusCode, added.body).toBe(201);
    await apps.pop()!.close();
    const db = openDatabase(databasePath);
    const appWithInvalidRepository = buildApp({ database: db, eventConfigDirectory: configDirectory, eventConfigRepository: join(configDirectory, "event.yaml") });
    apps.push(appWithInvalidRepository);

    const failed = await appWithInvalidRepository.inject({ method: "DELETE", url: productPath });
    expect(failed.statusCode, failed.body).toBe(500);
    expect(failed.json().error.message).toContain("商品は販売停止になりました");
    const savedCatalog = (await appWithInvalidRepository.inject(`${eventPath}/catalog`)).json().catalog as EventCatalog;
    expect(savedCatalog.products.some((item) => item.productCode === productCode)).toBe(false);
    expect((await buildCatalog(configDirectory)).products.some((item) => item.productCode === productCode)).toBe(false);
    expect(db.prepare("SELECT sale_state FROM event_products WHERE event_id=? AND product_code=?").get(eventId, productCode)).toEqual({ sale_state: "off_sale" });
  });
});
