import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildPrinterHost } from "@event-pos/printer-host/app";
import { FakeTransport } from "@event-pos/printer-host/transport";
import { buildApp } from "./app.js";
import type { SaleDraftDto } from "./checkout-store.js";
import { openDatabase } from "./db.js";
import { HttpPrinterHostClient } from "./printer-host-client.js";
import { openRegisterForTest, signInForTest } from "./test-support.js";

const apps: FastifyInstance[]=[];
afterEach(async()=>{while(apps.length)await apps.pop()!.close();});
const catalog={eventId:"hold-event",products:[{productCode:"00000001",name:"予約商品",priceInclTax:500,taxRate:10,taxCategory:"inclusive_10",saleState:"on_sale"}],quickEntries:[],staffMembers:[{responsibleNumber:"001",displayName:"担当",role:"operator"},{responsibleNumber:"002",displayName:"責任者",role:"manager"}]};
const trackedCatalog={...catalog,products:[{...catalog.products[0],inventory:{openingQuantity:10}}]};
const holdProducts = [
  { ...catalog.products[0]!, inventory: { openingQuantity: 2 } },
  { ...catalog.products[0]!, productCode: "00000002", name: "別の商品", inventory: { openingQuantity: 2 } },
];
const stoppedHoldProducts = [holdProducts[0]!, { ...holdProducts[1]!, saleState: "off_sale" }];
const offSaleError = { code: "PRODUCT_OFF_SALE", message: "販売停止中の商品です", details: { productCode: "00000002" } };

type HoldTestProduct = typeof catalog.products[number] & { inventory?: { openingQuantity: number } };

async function prepareDraftForHold(products: HoldTestProduct[] = [{ ...catalog.products[0]!, inventory: { openingQuantity: 3 } }]) {
  const db = openDatabase();
  const app = buildApp({ database: db });
  apps.push(app);
  const { eventId } = catalog;
  const registerId = "register-1";
  const businessDate = "2026-08-03";
  const saveProducts = (products: HoldTestProduct[]) => app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: { ...catalog, products } });
  expect((await saveProducts(products)).statusCode).toBe(200);
  await openRegisterForTest(app, eventId, businessDate, registerId);
  const startDraft = async (lines = products) => {
    const empty = await app.inject({
      method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`,
      payload: { eventId, businessDate, terminalId: registerId, staffId: "001" },
    });
    expect(empty.statusCode).toBe(201);
    let draft = empty.json<SaleDraftDto>();
    for (const { productCode } of lines) {
      const added = await app.inject({
        method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/lines`,
        headers: { "if-match": String(draft.version) }, payload: { productCode, quantity: 1 },
      });
      expect(added.statusCode).toBe(201);
      draft = added.json<SaleDraftDto>();
    }
    return draft;
  };
  const submitLines = (lines: Array<{ productCode: string; quantity: number }>) => app.inject({
    method: "POST", url: "/api/v1/holds", payload: { eventId, registerId, terminalId: registerId, lines },
  });
  const submit = (draft: Pick<SaleDraftDto, "draftId" | "version">, register = registerId) => app.inject({
    method: "POST", url: "/api/v1/holds",
    payload: { eventId, registerId: register, terminalId: register, draftId: draft.draftId, version: draft.version },
  });
  const inventory = async () => (await app.inject({ url: `/api/v1/events/${eventId}/inventory` })).json().products;
  const counts = () => db.prepare(`SELECT (SELECT count(*) FROM holds) AS holds,
    (SELECT count(*) FROM print_jobs WHERE document_type='hold_ticket') AS tickets,
    (SELECT count(*) FROM audit_log WHERE action='hold_created') AS audits`).get();
  const readDraft = async (draftId: string) => (await app.inject({ url: `/api/v1/sale-drafts/${draftId}` })).json<SaleDraftDto>();
  return { app, db, eventId, registerId, startDraft, submit, saveProducts, submitLines, inventory, counts, readDraft };
}

describe("登録明細からの取り置き", () => {
  it("販売停止品を含む登録明細は変換を拒否し、作成済みの同じID・版は再取得できる（F-134）", async () => {
    const { startDraft, submit, saveProducts, inventory, counts, readDraft } = await prepareDraftForHold(holdProducts);
    const draft = await startDraft();
    expect((await saveProducts(stoppedHoldProducts)).statusCode).toBe(200);

    const rejected = await submit(draft);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toMatchObject(offSaleError);
    expect(counts()).toEqual({ holds: 0, tickets: 0, audits: 0 });
    expect(await inventory()).toMatchObject([{ remaining: 2, reserved: 0 }, { remaining: 2, reserved: 0 }]);
    expect(await readDraft(draft.draftId)).toMatchObject({ state: "editing", version: draft.version, lines: draft.lines });

    expect((await saveProducts(holdProducts)).statusCode).toBe(200);
    const created = await submit(draft);
    expect(created.statusCode).toBe(201);
    const { holdId, publicReference, printJobId } = created.json();
    expect((await saveProducts(stoppedHoldProducts)).statusCode).toBe(200);
    const replayed = await submit(draft);
    expect(replayed.statusCode).toBe(201);
    expect(replayed.json()).toMatchObject({ holdId, publicReference, printJobId });
    expect(counts()).toEqual({ holds: 1, tickets: 1, audits: 1 });
    expect(await inventory()).toMatchObject([{ remaining: 2, reserved: 1 }, { remaining: 2, reserved: 1 }]);
  });

  it("同じ下書きと版の同時送信は受付番号と初回印刷ジョブを共有し、別の下書きは別番号になる", async () => {
    const { app, counts, eventId, inventory, readDraft, startDraft, submit } = await prepareDraftForHold();
    const draft = await startDraft();
    const stale = await submit({ ...draft, version: draft.version - 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("DRAFT_VERSION_CONFLICT");

    const [first, duplicate] = await Promise.all([submit(draft), submit(draft)]);
    expect([first.statusCode, duplicate.statusCode]).toEqual([201, 201]);
    const { holdId, publicReferenceDisplay, printJobId } = first.json();
    expect(publicReferenceDisplay).toMatch(/^01000-/);
    expect(printJobId).toBeTruthy();
    expect(duplicate.json()).toMatchObject({ holdId, publicReferenceDisplay, printJobId });
    expect(counts()).toEqual({ holds: 1, tickets: 1, audits: 1 });
    expect(await inventory()).toMatchObject([{ remaining: 3, reserved: 1, available: 2 }]);
    expect(await readDraft(draft.draftId)).toMatchObject({ state: "canceled", version: draft.version + 1 });
    expect((await submit({ ...draft, version: draft.version + 1 })).statusCode).toBe(409);
    expect((await submit(draft, "register-2")).statusCode).toBe(404);

    const second = await submit(await startDraft());
    expect(second.statusCode).toBe(201);
    expect(second.json().publicReferenceDisplay).not.toBe(publicReferenceDisplay);
    expect(await inventory()).toMatchObject([{ remaining: 3, reserved: 2, available: 1 }]);

    const reprint = await app.inject({
      method: "POST", url: `/api/v1/holds/${holdId}/reprint`, payload: { reason: "紙切れ" },
    });
    expect(reprint.statusCode).toBe(201);
    expect(reprint.json().printJobId).not.toBe(printJobId);
    const recovered = await submit(draft);
    expect(recovered.statusCode).toBe(201);
    expect(recovered.json()).toMatchObject({ holdId, publicReferenceDisplay, printJobId });
    expect(counts()).toEqual({ holds: 2, tickets: 3, audits: 2 });
    expect((await app.inject({ url: `/api/v1/holds/find?eventId=${eventId}&reference=${publicReferenceDisplay}` })).statusCode).toBe(200);
  });

  it("下書き中止後に顧客表示の更新が失敗すると、引当・採番・初回票・監査・下書き中止を取り消す", async () => {
    const { db, counts, inventory, readDraft, startDraft, submit } = await prepareDraftForHold();
    const draft = await startDraft();
    db.exec(`CREATE TEMP TRIGGER fail_hold_projection BEFORE UPDATE ON customer_display_states
      WHEN json_extract(NEW.public_projection_json,'$.state')='canceled'
      BEGIN SELECT RAISE(ABORT, 'injected projection failure'); END`);
    expect((await submit(draft)).statusCode).toBe(500);
    expect(counts()).toEqual({ holds: 0, tickets: 0, audits: 0 });
    expect(await inventory()).toMatchObject([{ remaining: 3, reserved: 0, available: 3 }]);
    expect(await readDraft(draft.draftId)).toMatchObject({ state: "editing", version: draft.version });

    db.exec("DROP TRIGGER fail_hold_projection");
    const retry = await submit(draft);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().publicReferenceDisplay).toBe("01000-00011");
  });

  it("受取会計からの作成を拒否し、元の引当と下書きを維持する", async () => {
    const { app, db, holdId, draft, balance } = await preparePickup();
    const response = await app.inject({
      method: "POST", url: "/api/v1/holds",
      payload: { eventId: catalog.eventId, registerId: "register-1", draftId: draft.draftId, version: draft.version },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("HOLD_PICKUP_DRAFT");
    expect(db.prepare("SELECT hold_id,state FROM holds").all()).toEqual([{ hold_id: holdId, state: "claimed" }]);
    expect(balance()).toEqual({ on_hand: 10, reserved: 3 });
    const current = await app.inject({ url: `/api/v1/sale-drafts/${draft.draftId}` });
    expect(current.json()).toMatchObject({ state: "editing", version: draft.version });
  });

  it("下書き照合の前に認証とイベント・端末の範囲を確認する", async () => {
    const app = buildApp({ database: openDatabase(), requireAuth: true });
    apps.push(app);
    const { eventId } = catalog;
    expect((await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog })).statusCode).toBe(200);
    const registerId = "register-1";
    const headers = await signInForTest(app, { eventId, responsibleNumber: "001", terminalId: registerId });
    const payload = { eventId, registerId, terminalId: registerId, draftId: "missing-draft", version: 1 };
    const submit = (body: typeof payload, auth?: Record<string, string>) => app.inject({
      method: "POST", url: "/api/v1/holds", payload: body, ...(auth ? { headers: auth } : {}),
    });
    expect((await submit(payload)).statusCode).toBe(401);
    expect((await submit({ ...payload, eventId: "other-event" }, headers)).statusCode).toBe(403);
    expect((await submit({ ...payload, terminalId: "register-2" }, headers)).statusCode).toBe(403);
    expect((await submit(payload, headers)).statusCode).toBe(404);
  });
});

describe("仮商品を含む取り置き（F-136）", () => {
  const productCode = "4901234567894";
  const regularProduct = holdProducts[0]!;

  async function prepareProvisionalHold() {
    const fixture = await prepareDraftForHold([regularProduct]);
    const { app, db, eventId, startDraft, submit, saveProducts, submitLines } = fixture;
    const draft = await startDraft();
    const added = await app.inject({
      method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/unregistered-lines`,
      headers: { "if-match": String(draft.version) }, payload: { productCode, priceInclTax: 500, taxRate: 10 },
    });
    expect(added.statusCode).toBe(201);
    const created = await submit(added.json<SaleDraftDto>());
    expect(created.statusCode, created.body).toBe(201);
    const hold = created.json();
    const balance = (code: string) => db.prepare("SELECT on_hand, reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(eventId, `${eventId}:${code}`);
    const registerAndReserve = async () => {
      const saved = await saveProducts([regularProduct, { ...regularProduct, productCode, name: "正式登録商品" }]);
      expect(saved.statusCode).toBe(200);
      const otherHold = await submitLines([{ productCode, quantity: 1 }]);
      expect(otherHold.statusCode).toBe(201);
      expect(balance(productCode)).toEqual({ on_hand: 2, reserved: 1 });
    };
    return { ...fixture, hold, sourceDraftId: draft.draftId, balance, registerAndReserve };
  }

  it("通常商品と仮商品を取り置きにし、正式登録後の解除でも別の取り置きの引当を保つ", async () => {
    const { app, hold, sourceDraftId, readDraft, balance, registerAndReserve } = await prepareProvisionalHold();
    expect(await readDraft(sourceDraftId)).toMatchObject({ state: "canceled" });
    expect(hold.lines).toHaveLength(2);
    expect(hold.lines).toEqual(expect.arrayContaining([
      { productCode: regularProduct.productCode, name: regularProduct.name, quantity: 1 },
      { productCode, name: `未登録商品 ${productCode}`, quantity: 1 },
    ]));
    const ticket = await app.inject({ url: `/api/v1/print-jobs/${hold.printJobId}` });
    expect(ticket.statusCode).toBe(200);
    expect(ticket.json()).toMatchObject({ documentType: "hold_ticket", state: "pending" });
    expect(balance(regularProduct.productCode)).toEqual({ on_hand: 2, reserved: 1 });
    expect(balance(productCode)).toEqual({ on_hand: 0, reserved: 0 });

    await registerAndReserve();
    const released = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.holdId}/release`, payload: { reason: "来場取消" } });
    expect(released.statusCode).toBe(200);
    expect(released.json()).toMatchObject({ state: "released" });
    expect(balance(regularProduct.productCode)).toEqual({ on_hand: 2, reserved: 0 });
    expect(balance(productCode)).toEqual({ on_hand: 2, reserved: 1 });
  });

  it.each([
    { scenario: "仮商品のまま", register: false, onHandAfterSale: -1, reservedAfterSale: 0 },
    { scenario: "正式登録後", register: true, onHandAfterSale: 1, reservedAfterSale: 1 },
  ])("受取を確定し、販売した分の在庫移動を記録する（$scenario）", async ({ register, onHandAfterSale, reservedAfterSale }) => {
    const { app, db, eventId, hold, startDraft, balance, registerAndReserve } = await prepareProvisionalHold();
    if (register) await registerAndReserve();

    const { draftId, version } = await startDraft([]);
    const claimed = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.holdId}/claim`, payload: { draftId, version } });
    expect(claimed.statusCode, claimed.body).toBe(200);
    const draftUrl = `/api/v1/sale-drafts/${draftId}`;
    const paid = await app.inject({ method: "POST", url: `${draftUrl}/payments`, headers: { "if-match": String(claimed.json().version) }, payload: { kind: "credit" } });
    expect(paid.statusCode).toBe(201);
    const finalized = await app.inject({ method: "POST", url: `${draftUrl}/finalize`, headers: { "idempotency-key": "provisional-hold-pickup" }, payload: { version: paid.json().version } });
    expect(finalized.statusCode, finalized.body).toBe(201);
    expect(balance(regularProduct.productCode)).toEqual({ on_hand: 1, reserved: 0 });
    expect(balance(productCode)).toEqual({ on_hand: onHandAfterSale, reserved: reservedAfterSale });
    expect(db.prepare("SELECT type, quantity_delta FROM inventory_movements WHERE event_id=? AND product_id=?").all(eventId, `${eventId}:${productCode}`))
      .toEqual([{ type: "sale", quantity_delta: -1 }]);
  });
});

async function preparePickup() {
  const db = openDatabase();
  const app = buildApp({ database: db });
  apps.push(app);
  const { eventId } = catalog;
  const productCode = "00000001";
  const registerId = "register-1";
  const businessDate = "2026-08-03";
  await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: trackedCatalog });
  await openRegisterForTest(app, eventId, businessDate, registerId);
  const hold = await app.inject({
    method: "POST", url: "/api/v1/holds",
    payload: { eventId, registerId, terminalId: registerId, lines: [{ productCode, quantity: 1 }, { productCode, quantity: 2 }] },
  });
  expect(hold.statusCode).toBe(201);
  const { holdId, publicReference } = hold.json();
  const startDraft = async () => {
    const response = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, staffId: "001", terminalId: registerId, businessDate } });
    expect(response.statusCode).toBe(201);
    return response.json<{ draftId: string; version: number }>();
  };
  const claim = (id: string, draft: { draftId: string; version: number }) =>
    app.inject({ method: "POST", url: `/api/v1/holds/${id}/claim`, payload: { draftId: draft.draftId, version: draft.version } });
  const claimed = await claim(holdId, await startDraft());
  expect(claimed.statusCode).toBe(200);
  const balance = () => db.prepare("SELECT on_hand, reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(eventId, `${eventId}:${productCode}`);
  expect(balance()).toEqual({ on_hand: 10, reserved: 3 });
  return { app, db, holdId, publicReference, draft: claimed.json<{ draftId: string; version: number }>(), startDraft, claim, balance };
}

describe("取り置き",()=>{
  it("明細指定で販売停止品があると、取り置きと引当を作成しない（F-134）", async () => {
    const { submitLines, counts, inventory } = await prepareDraftForHold(stoppedHoldProducts);
    const rejected = await submitLines(holdProducts.map(({ productCode }) => ({ productCode, quantity: 1 })));
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toMatchObject(offSaleError);
    expect(counts()).toEqual({ holds: 0, tickets: 0, audits: 0 });
    expect(await inventory()).toMatchObject([{ remaining: 2, reserved: 0 }, { remaining: 2, reserved: 0 }]);
  });

  it("作成後に販売停止品を含む取り置きは明細を追加せず、販売再開まで引当を維持する（F-134）", async () => {
    const { app, eventId, submitLines, startDraft, saveProducts, inventory, readDraft } = await prepareDraftForHold(holdProducts);
    const lines = holdProducts.map(({ productCode }) => ({ productCode, quantity: 1 }));
    const created = await submitLines(lines);
    expect(created.statusCode).toBe(201);
    const { holdId, publicReference } = created.json();
    const draft = await startDraft([]);
    const claim = () => app.inject({ method: "POST", url: `/api/v1/holds/${holdId}/claim`, payload: { draftId: draft.draftId, version: draft.version } });
    expect((await saveProducts(stoppedHoldProducts)).statusCode).toBe(200);

    const rejected = await claim();
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toMatchObject(offSaleError);
    expect(await readDraft(draft.draftId)).toMatchObject({ state: "editing", version: draft.version, lines: [] });
    const found = await app.inject(`/api/v1/holds/find?eventId=${eventId}&reference=${publicReference}`);
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({
      holdId, state: "active", lines: expect.arrayContaining(lines.map((line) => expect.objectContaining(line))),
    });
    expect(found.json().lines).toHaveLength(lines.length);
    expect(await inventory()).toMatchObject([{ remaining: 2, reserved: 1 }, { remaining: 2, reserved: 1 }]);

    expect((await saveProducts(holdProducts)).statusCode).toBe(200);
    const claimed = await claim();
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json().lines).toMatchObject(lines);
  });

  it("期首数量を省略した商品の取り置きを解除しても、在庫管理開始後の引当を保つ（F-164）", async () => {
    const product = catalog.products[0]!;
    const { app, db, submitLines, saveProducts, inventory } = await prepareDraftForHold([product]);
    const lines = [{ productCode: product.productCode, quantity: 1 }];
    const oldHold = await submitLines(lines);
    expect(oldHold.statusCode, oldHold.body).toBe(201);
    const { holdId } = oldHold.json();
    expect((await inventory())[0]).toMatchObject({ tracked: false, reserved: null });
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=?").get(catalog.eventId)).toEqual({ reserved: 0 });
    expect(db.prepare("SELECT reserves_inventory FROM hold_lines WHERE hold_id=?").get(holdId)).toEqual({ reserves_inventory: 0 });

    const saved = await saveProducts([{ ...product, inventory: { openingQuantity: 1 } }]);
    expect(saved.statusCode, saved.body).toBe(200);
    const newHold = await submitLines(lines);
    expect(newHold.statusCode, newHold.body).toBe(201);
    const released = await app.inject({ method: "POST", url: `/api/v1/holds/${holdId}/release`, payload: { reason: "来場取消" } });
    expect(released.statusCode, released.body).toBe(200);
    expect((await inventory())[0]).toMatchObject({ remaining: 1, reserved: 1, available: 0 });
  });

  it("期首数量が0の商品は明細指定と下書き変換の両方で在庫不足になる（F-164）", async () => {
    const product = { ...catalog.products[0]!, inventory: { openingQuantity: 0 } };
    const { startDraft, submit, submitLines } = await prepareDraftForHold([product]);
    for (const response of [await submitLines([{ productCode: product.productCode, quantity: 1 }]), await submit(await startDraft())]) {
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error).toMatchObject({ code: "HOLD_STOCK_SHORTAGE", details: { shortage: 1 } });
    }
  });

  it("期首在庫と移動台帳を基準に取り置きを作成し、検索結果を画面用DTOで返す",async()=>{
    const db=openDatabase(); const app=buildApp({database:db});apps.push(app); await app.inject({method:"PUT",url:"/api/v1/events/hold-event/catalog",payload:trackedCatalog});
    expect(db.prepare("SELECT on_hand FROM inventory_balances WHERE event_id=? AND product_id=?").get("hold-event","hold-event:00000001")).toMatchObject({on_hand:10});
    await openRegisterForTest(app,catalog.eventId,"2026-08-03","register-1");
    db.prepare("UPDATE inventory_balances SET on_hand=0 WHERE event_id=? AND product_id=?").run(catalog.eventId,"hold-event:00000001");
    db.prepare("INSERT INTO inventory_movements (inventory_movement_id,event_id,product_id,type,quantity_delta,transaction_line_id,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)").run("movement-1",catalog.eventId,"hold-event:00000001","sale",-1,null,"test",new Date().toISOString());
    const hold=await app.inject({method:"POST",url:"/api/v1/holds",payload:{eventId:catalog.eventId,registerId:"register-1",terminalId:"register-1",lines:[{productCode:"00000001",quantity:1}]}});
    expect(hold.statusCode).toBe(201);
    const found=await app.inject({method:"GET",url:`/api/v1/holds/find?eventId=${catalog.eventId}&reference=${hold.json().publicReference}`});
    expect(found.statusCode).toBe(200); expect(found.json()).toMatchObject({holdId:hold.json().holdId,publicReference:hold.json().publicReference,publicReferenceDisplay:hold.json().publicReferenceDisplay,state:"active",lines:[{productCode:"00000001",name:"予約商品",quantity:1}]});
    expect(typeof found.json().lines).toBe("object"); expect(Array.isArray(found.json().lines)).toBe(true);
  });
  it("共通受付番号で在庫を予約し、claimと解除を追記的に管理する",async()=>{
    const db=openDatabase(); const app=buildApp({database:db});apps.push(app); await app.inject({method:"PUT",url:"/api/v1/events/hold-event/catalog",payload:trackedCatalog});
    const operator={}; await openRegisterForTest(app,catalog.eventId,"2026-08-03","register-1");
    const productId="hold-event:00000001"; db.prepare("UPDATE inventory_balances SET on_hand=3 WHERE event_id=? AND product_id=?").run(catalog.eventId,productId);
    const hold=await app.inject({method:"POST",url:"/api/v1/holds",headers:operator,payload:{eventId:catalog.eventId,registerId:"register-1",terminalId:"register-1",lines:[{productCode:"00000001",quantity:2}]}}); expect(hold.statusCode).toBe(201); expect(hold.json().publicReferenceDisplay).toMatch(/^01000-/);
    const ticket = db.prepare("SELECT kind,canonical_ir AS canonicalIr,escpos_bytes AS escposBytes FROM print_jobs WHERE job_id=?").get(hold.json().printJobId) as { kind: string; canonicalIr: string; escposBytes: Buffer };
    expect(ticket.kind).toBe("original"); expect(ticket.canonicalIr).toContain(`{BPS12${hold.json().publicReference}`); expect(ticket.escposBytes.length).toBeGreaterThan(0);
    const reprint = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/reprint`, headers: operator, payload: { terminalId: "register-1", reason: "紙切れ" } });
    expect(reprint.statusCode).toBe(201); expect(reprint.json().printJobId).not.toBe(hold.json().printJobId);
    expect(db.prepare("SELECT kind,source_job_id AS sourceJobId FROM print_jobs WHERE job_id=?").get(reprint.json().printJobId)).toMatchObject({ kind: "reprint", sourceJobId: hold.json().printJobId });
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId,productId)).toMatchObject({reserved:2});
    const draft=(await app.inject({method:"POST",url:"/api/v1/registers/register-1/sale-drafts",headers:operator,payload:{eventId:catalog.eventId,staffId:"偽装",terminalId:"register-1",businessDate:"2026-08-03"}})).json();
    const claimed=await app.inject({method:"POST",url:`/api/v1/holds/${hold.json().holdId}/claim`,headers:operator,payload:{draftId:draft.draftId,version:draft.version}}); expect(claimed.statusCode).toBe(200); expect(claimed.json().lines[0].source).toBe("hold");
    expect(db.prepare("SELECT state FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({state:"claimed"}); expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId,productId)).toMatchObject({reserved:2});
    const second=await app.inject({method:"POST",url:"/api/v1/holds",headers:operator,payload:{eventId:catalog.eventId,registerId:"register-1",terminalId:"register-1",lines:[{productCode:"00000001",quantity:1}]}}); expect(second.statusCode).toBe(201);
    expect((await app.inject({method:"POST",url:`/api/v1/holds/${second.json().holdId}/release`,headers:operator,payload:{reason:"来場取消"}})).statusCode).toBe(200); expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId,productId)).toMatchObject({reserved:2});
  });
  it("取り置き票は保存済み描画バイトで印刷され、初回と再印刷の両方が完了する", async () => {
    const db = openDatabase();
    const transport = new FakeTransport();
    const host = buildPrinterHost({ transport });
    apps.push(host);
    await host.listen({ host: "127.0.0.1", port: 0 });
    const address = host.server.address();
    if (!address || typeof address === "string") throw new Error("PrinterHost test portを取得できません");
    const app = buildApp({ database: db, printerHost: new HttpPrinterHostClient(`http://127.0.0.1:${address.port}`) });
    apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: catalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 2 }] } });
    expect(hold.statusCode).toBe(201);
    const reprint = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/reprint`, payload: { terminalId: "register-1", reason: "紙切れ" } });
    expect(reprint.statusCode).toBe(201);
    expect(reprint.json().printJobId).not.toBe(hold.json().printJobId);
    const jobIds = [hold.json().printJobId as string, reprint.json().printJobId as string];
    const [firstJobId, secondJobId] = jobIds;
    if (!firstJobId || !secondJobId) throw new Error("取り置き票のjobIdを取得できません");
    await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) AS count FROM print_jobs WHERE job_id IN (?,?) AND state='completed'").get(firstJobId, secondJobId)).toEqual({ count: 2 }), { timeout: 5_000 });
    for (const jobId of jobIds) {
      const row = db.prepare("SELECT escpos_bytes AS escposBytes FROM print_jobs WHERE job_id=?").get(jobId) as { escposBytes: Buffer };
      expect(row.escposBytes.length).toBeGreaterThan(0);
      expect(transport.sent.some((bytes) => Buffer.from(bytes).equals(row.escposBytes))).toBe(true);
      expect(db.prepare("SELECT COUNT(*) AS count FROM print_attempts WHERE job_id=? AND phase='postcheck_completed' AND accepted_bytes>0").get(jobId)).toEqual({ count: 1 });
    }
  });

  it.each(["editing", "parked"])("最後の1点は受取会計（%s）中も引当済みで、追加の取り置きには明示続行が必要", async (state) => {
    const db = openDatabase();
    const app = buildApp({ database: db }); apps.push(app);
    const { eventId } = catalog;
    const registerId = "register-1";
    const businessDate = "2026-08-03";
    const [product] = catalog.products;
    const lines = [{ productCode: product!.productCode, quantity: 1 }];
    const saved = await app.inject({
      method: "PUT", url: `/api/v1/events/${eventId}/catalog`,
      payload: { ...catalog, products: [{ ...product, inventory: { openingQuantity: 1 } }] },
    });
    expect(saved.statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const createHold = (allowShortage = false) => app.inject({
      method: "POST", url: "/api/v1/holds",
      payload: { eventId, registerId, terminalId: registerId, lines, allowShortage },
    });
    const original = await createHold();
    expect(original.statusCode).toBe(201);
    const { holdId } = original.json();
    const created = await app.inject({
      method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`,
      payload: { eventId, staffId: "001", terminalId: registerId, businessDate },
    });
    expect(created.statusCode).toBe(201);
    const { draftId, version } = created.json();
    const pickup = await app.inject({ method: "POST", url: `/api/v1/holds/${holdId}/claim`, payload: { draftId, version } });
    expect(pickup.statusCode).toBe(200);
    const draftUrl = `/api/v1/sale-drafts/${draftId}`;
    if (state === "parked") {
      const parked = await app.inject({ method: "POST", url: `${draftUrl}/park`, headers: { "if-match": String(pickup.json().version) }, payload: { terminalId: registerId } });
      expect(parked.statusCode).toBe(201);
    }

    const blocked = await createHold();
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("HOLD_STOCK_SHORTAGE");
    const inventory = () => app.inject({ url: `/api/v1/events/${eventId}/inventory` });
    expect((await inventory()).json().products).toMatchObject([{ remaining: 1, reserved: 1, available: 0 }]);
    const allowed = await createHold(true);
    expect(allowed.statusCode).toBe(201);
    expect(allowed.json().lines).toMatchObject([{ shortage: 1 }]);
    expect((await inventory()).json().products).toMatchObject([{ remaining: 1, reserved: 2, available: -1 }]);
    const released = await app.inject({
      method: "POST", url: `/api/v1/holds/${allowed.json().holdId}/release`, payload: { reason: "来場取消" },
    });
    expect(released.statusCode).toBe(200);

    const current = (await app.inject({ url: draftUrl })).json<SaleDraftDto>();
    const canceled = await app.inject({ method: "DELETE", url: draftUrl, headers: { "if-match": String(current.version) } });
    expect(canceled.statusCode).toBe(200);
    expect(db.prepare("SELECT hold_id FROM holds WHERE state='active'").all()).toEqual([{ hold_id: holdId }]);
    expect((await inventory()).json().products).toMatchObject([{ remaining: 1, reserved: 1, available: 0 }]);
  });

  it.each(["editing", "parked"])("受取会計（%s）を中止しても引当は増えず、同じ受付番号で再受取できる", async (state) => {
    const { app, db, holdId, publicReference, draft, startDraft, claim, balance } = await preparePickup();
    const draftUrl = `/api/v1/sale-drafts/${draft.draftId}`;
    let version = draft.version;
    if (state === "parked") {
      const parked = await app.inject({ method: "POST", url: `${draftUrl}/park`, headers: { "if-match": String(version) }, payload: { terminalId: "register-1" } });
      expect(parked.statusCode).toBe(201);
      const current = (await app.inject({ method: "GET", url: draftUrl })).json();
      expect(current.state).toBe("parked");
      version = current.version;
    }
    const adjusted = await app.inject({
      method: "POST", url: `/api/v1/events/${catalog.eventId}/inventory/adjustments`,
      payload: { productCode: "00000001", newOnHand: 1, reason: "棚卸差異" },
    });
    expect(adjusted.statusCode).toBe(200);

    const canceled = await app.inject({ method: "DELETE", url: draftUrl, headers: { "if-match": String(version) } });
    expect(canceled.statusCode).toBe(200);
    expect(canceled.json().state).toBe("canceled");
    expect(balance()).toEqual({ on_hand: 1, reserved: 3 });
    expect(db.prepare("SELECT claimed_draft_id, claimed_at FROM holds WHERE hold_id=?").get(holdId))
      .toEqual({ claimed_draft_id: null, claimed_at: null });
    const repeated = await app.inject({ method: "DELETE", url: draftUrl, headers: { "if-match": String(canceled.json().version) } });
    expect(repeated.statusCode).toBe(409);
    expect(repeated.json().error.code).toBe("DRAFT_NOT_EDITABLE");
    expect(balance()).toEqual({ on_hand: 1, reserved: 3 });

    const found = await app.inject({ method: "GET", url: `/api/v1/holds/find?eventId=${catalog.eventId}&reference=${publicReference}` });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ holdId, publicReference, state: "active" });
    const retried = await claim(found.json().holdId, await startDraft());
    expect(retried.statusCode).toBe(200);
    expect(balance()).toEqual({ on_hand: 1, reserved: 3 });
  });

  it("確定した受取会計の取消は拒否され、取り置きと売上が保持される", async () => {
    const { app, db, holdId, draft, balance } = await preparePickup();
    const draftUrl = `/api/v1/sale-drafts/${draft.draftId}`;
    const paid = await app.inject({ method: "POST", url: `${draftUrl}/payments`, headers: { "if-match": String(draft.version) }, payload: { kind: "credit" } });
    expect(paid.statusCode).toBe(201);
    const finalized = await app.inject({ method: "POST", url: `${draftUrl}/finalize`, headers: { "idempotency-key": "hold-pickup-sale" }, payload: { version: paid.json().version } });
    expect(finalized.statusCode).toBe(201);
    const canceled = await app.inject({ method: "DELETE", url: draftUrl, headers: { "if-match": String(finalized.json().draftVersion) } });
    expect(canceled.statusCode).toBe(409);
    expect(canceled.json().error.code).toBe("DRAFT_NOT_EDITABLE");
    expect(db.prepare("SELECT state, claimed_draft_id FROM holds WHERE hold_id=?").get(holdId))
      .toEqual({ state: "claimed", claimed_draft_id: draft.draftId });
    expect(balance()).toEqual({ on_hand: 7, reserved: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM transactions WHERE type='sale'").get()).toEqual({ count: 1 });
  });

  it("保留会計の呼び戻しで空の下書きを中止しても、受取会計の取り置きに影響しない", async () => {
    const { app, db, holdId, draft, startDraft, balance } = await preparePickup();
    const parked = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draft.draftId}/park`, headers: { "if-match": String(draft.version) }, payload: { terminalId: "register-1" } });
    expect(parked.statusCode).toBe(201);
    const empty = await startDraft();
    const resumed = await app.inject({
      method: "POST", url: "/api/v1/registers/register-1/parked-drafts/resume",
      payload: { parkReference: parked.json().parkReference, terminalId: "register-1", eventId: catalog.eventId },
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ draftId: draft.draftId, state: "editing" });
    expect(db.prepare("SELECT state FROM sale_drafts WHERE draft_id=?").get(empty.draftId)).toEqual({ state: "canceled" });
    expect(db.prepare("SELECT state, claimed_draft_id FROM holds WHERE hold_id=?").get(holdId))
      .toEqual({ state: "claimed", claimed_draft_id: draft.draftId });
    expect(balance()).toEqual({ on_hand: 10, reserved: 3 });
  });

  it("全明細を取り消した受取会計が呼び戻しで中止されても引当を維持し、再受取できる", async () => {
    const { app, db, holdId, publicReference, draft, startDraft, claim, balance } = await preparePickup();
    const terminalId = "register-1";
    const park = async ({ draftId, version }: Pick<SaleDraftDto, "draftId" | "version">) => {
      const response = await app.inject({ method: "POST", url: `/api/v1/sale-drafts/${draftId}/park`, headers: { "if-match": String(version) }, payload: { terminalId } });
      expect(response.statusCode).toBe(201);
      return response.json<{ parkReference: string }>().parkReference;
    };
    const resume = (parkReference: string) => app.inject({
      method: "POST", url: `/api/v1/registers/${terminalId}/parked-drafts/resume`, payload: { parkReference, terminalId, eventId: catalog.eventId },
    });
    const pickupReference = await park(draft);
    const otherDraft = await startDraft();
    const added = await app.inject({
      method: "POST", url: `/api/v1/sale-drafts/${otherDraft.draftId}/lines`,
      headers: { "if-match": String(otherDraft.version) }, payload: { productCode: "00000001" },
    });
    expect(added.statusCode).toBe(201);
    const otherReference = await park(added.json<SaleDraftDto>());
    const pickup = await resume(pickupReference);
    expect(pickup.statusCode).toBe(200);
    const { lines, version: pickupVersion } = pickup.json<SaleDraftDto>();
    expect(lines).toHaveLength(2);
    let version = pickupVersion;
    for (const { lineId } of lines) {
      const canceled = await app.inject({
        method: "DELETE", url: `/api/v1/sale-drafts/${draft.draftId}/lines/${lineId}`, headers: { "if-match": String(version) },
      });
      expect(canceled.statusCode).toBe(200);
      version = canceled.json<SaleDraftDto>().version;
    }
    expect(balance()).toEqual({ on_hand: 10, reserved: 3 });

    const resumed = await resume(otherReference);
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ draftId: otherDraft.draftId, state: "editing" });
    expect(db.prepare("SELECT state FROM sale_drafts WHERE draft_id=?").get(draft.draftId)).toEqual({ state: "canceled" });
    const found = await app.inject({ method: "GET", url: `/api/v1/holds/find?eventId=${catalog.eventId}&reference=${publicReference}` });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ holdId, publicReference, state: "active" });
    expect(db.prepare("SELECT claimed_draft_id, claimed_at FROM holds WHERE hold_id=?").get(holdId))
      .toEqual({ claimed_draft_id: null, claimed_at: null });
    expect(balance()).toEqual({ on_hand: 10, reserved: 3 });
    const retried = await claim(found.json().holdId, resumed.json<SaleDraftDto>());
    expect(retried.statusCode).toBe(200);
    expect(balance()).toEqual({ on_hand: 10, reserved: 3 });
  });

  it("繰越予約は閉局阻害を解消し、次営業でも同じ受付番号を有効化する", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: catalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    db.prepare("UPDATE inventory_balances SET on_hand=2 WHERE event_id=? AND product_id=?").run(catalog.eventId, "hold-event:00000001");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    const oldBusiness = (await app.inject({ method: "GET", url: `/api/v1/business-sessions/current?eventId=${catalog.eventId}` })).json().session.businessSessionId;
    const requested = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry-request`, payload: { terminalId: "register-1" } });
    if (requested.statusCode !== 200) throw new Error(requested.body);
    expect(db.prepare("SELECT state FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({ state: "carried" });
    db.prepare("UPDATE business_sessions SET state='closed' WHERE business_session_id=?").run(oldBusiness);
    const next = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: catalog.eventId, businessDate: "2026-08-04", terminalId: "register-1" } });
    expect(next.statusCode).toBe(201);
    const carried = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry`, payload: { businessSessionId: next.json().businessSessionId, terminalId: "register-1" } });
    expect(carried.statusCode).toBe(200); expect(carried.json()).toMatchObject({ state: "active" });
    expect(db.prepare("SELECT public_reference AS reference,business_session_id AS businessSessionId FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({ reference: hold.json().publicReference, businessSessionId: next.json().businessSessionId });
  });
  it("繰越済みの取り置きへの再度の繰越予約は409で拒否され、受付番号・在庫引当・予約履歴を維持する", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: trackedCatalog });
    const firstCashSessionId = await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    db.prepare("UPDATE inventory_balances SET on_hand=1 WHERE event_id=? AND product_id=?").run(catalog.eventId, "hold-event:00000001");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const firstBusiness = (await app.inject({ method: "GET", url: `/api/v1/business-sessions/current?eventId=${catalog.eventId}` })).json().session.businessSessionId;
    const firstCarry = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry-request`, payload: { terminalId: "register-1" } });
    expect(firstCarry.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${firstCashSessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${firstBusiness}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
    const next = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: catalog.eventId, businessDate: "2026-08-04", terminalId: "register-1" } });
    expect(next.statusCode).toBe(201);
    const carried = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry`, payload: { businessSessionId: next.json().businessSessionId, terminalId: "register-1" } });
    expect(carried.statusCode).toBe(200); expect(carried.json()).toMatchObject({ state: "active" });
    const secondCarry = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry-request`, payload: { terminalId: "register-1" } });
    expect(secondCarry.statusCode).toBe(409); expect(secondCarry.json().error.code).toBe("HOLD_NOT_CARRYABLE");
    expect(db.prepare("SELECT public_reference AS reference,state FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({ reference: hold.json().publicReference, state: "active" });
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, "hold-event:00000001")).toMatchObject({ reserved: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM hold_carry_requests WHERE hold_id=?").get(hold.json().holdId)).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE entity_id=? AND action='hold_carry_requested'").get(hold.json().holdId)).toEqual({ count: 1 });
    const nextCashSessionId = await openRegisterForTest(app, catalog.eventId, "2026-08-04", "register-1");
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${nextCashSessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
    const nextClose = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${next.json().businessSessionId}/close`, payload: { terminalId: "register-1" } });
    expect(nextClose.statusCode).toBe(409); expect(nextClose.json().error.code).toBe("ACTIVE_HOLDS_EXIST");
  });
  it("繰越予約をした営業と同じ営業での有効化は409で拒否され、翌営業では同じ受付番号を有効化できる（F-051）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: trackedCatalog });
    const firstCashSessionId = await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    db.prepare("UPDATE inventory_balances SET on_hand=1 WHERE event_id=? AND product_id=?").run(catalog.eventId, "hold-event:00000001");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const firstBusiness = (await app.inject({ method: "GET", url: `/api/v1/business-sessions/current?eventId=${catalog.eventId}` })).json().session.businessSessionId;
    const requested = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry-request`, payload: { terminalId: "register-1" } });
    expect(requested.statusCode).toBe(200);
    const sameBusiness = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry`, payload: { businessSessionId: firstBusiness, terminalId: "register-1" } });
    expect(sameBusiness.statusCode).toBe(409); expect(sameBusiness.json().error.code).toBe("HOLD_NOT_CARRYABLE");
    expect(db.prepare("SELECT state,business_session_id AS businessSessionId FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({ state: "carried", businessSessionId: firstBusiness });
    expect(db.prepare("SELECT COUNT(*) AS count FROM hold_carryovers WHERE hold_id=?").get(hold.json().holdId)).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM hold_carry_requests WHERE hold_id=?").get(hold.json().holdId)).toEqual({ count: 1 });
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, "hold-event:00000001")).toMatchObject({ reserved: 1 });
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${firstCashSessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${firstBusiness}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
    const next = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: catalog.eventId, businessDate: "2026-08-04", terminalId: "register-1" } });
    expect(next.statusCode).toBe(201);
    const carried = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry`, payload: { businessSessionId: next.json().businessSessionId, terminalId: "register-1" } });
    expect(carried.statusCode).toBe(200); expect(carried.json()).toMatchObject({ state: "active" });
    expect(db.prepare("SELECT public_reference AS reference,business_session_id AS businessSessionId FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({ reference: hold.json().publicReference, businessSessionId: next.json().businessSessionId });
  });
  it("前営業への繰越は409で拒否され、予約状態・在庫引当・予約履歴を維持する（F-085）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: trackedCatalog });
    const firstBusiness = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: catalog.eventId, businessDate: "2026-08-03", terminalId: "register-1" } });
    expect(firstBusiness.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${firstBusiness.json().businessSessionId}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
    const next = await app.inject({ method: "POST", url: "/api/v1/business-sessions", payload: { eventId: catalog.eventId, businessDate: "2026-08-04", terminalId: "register-1" } });
    expect(next.statusCode).toBe(201);
    const secondCashSessionId = await openRegisterForTest(app, catalog.eventId, "2026-08-04", "register-1");
    db.prepare("UPDATE inventory_balances SET on_hand=1 WHERE event_id=? AND product_id=?").run(catalog.eventId, "hold-event:00000001");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const requested = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry-request`, payload: { terminalId: "register-1" } });
    expect(requested.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${secondCashSessionId}/checks/closing`, payload: { counted: [], terminalId: "register-1" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/business-sessions/${next.json().businessSessionId}/close`, payload: { terminalId: "register-1" } })).statusCode).toBe(200);
    const reopened = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${firstBusiness.json().businessSessionId}/reopen`, payload: { terminalId: "register-1", reason: "前営業の記録確認" } });
    expect(reopened.statusCode).toBe(200);
    const carried = await app.inject({ method: "POST", url: `/api/v1/holds/${hold.json().holdId}/carry`, payload: { businessSessionId: firstBusiness.json().businessSessionId, terminalId: "register-1" } });
    expect(carried.statusCode).toBe(409); expect(carried.json().error.code).toBe("HOLD_NOT_CARRYABLE");
    expect(db.prepare("SELECT state,business_session_id AS businessSessionId FROM holds WHERE hold_id=?").get(hold.json().holdId)).toMatchObject({ state: "carried", businessSessionId: next.json().businessSessionId });
    expect(db.prepare("SELECT COUNT(*) AS count FROM hold_carryovers WHERE hold_id=?").get(hold.json().holdId)).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM hold_carry_requests WHERE hold_id=?").get(hold.json().holdId)).toEqual({ count: 1 });
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, "hold-event:00000001")).toMatchObject({ reserved: 1 });
  });
  it("同じ商品を複数明細に分けても、在庫不足の判定は同一商品で合算される（F-036）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const limitedCatalog = { ...catalog, products: [{ ...catalog.products[0], inventory: { openingQuantity: 3 } }] };
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: limitedCatalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const productId = "hold-event:00000001";
    const split = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 2 }, { productCode: "00000001", quantity: 2 }] } });
    expect(split.statusCode).toBe(409); expect(split.json().error.code).toBe("HOLD_STOCK_SHORTAGE");
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, productId)).toMatchObject({ reserved: 0 });
    const allowed = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", allowShortage: true, lines: [{ productCode: "00000001", quantity: 2 }, { productCode: "00000001", quantity: 2 }] } });
    expect(allowed.statusCode).toBe(201);
    expect(allowed.json().lines.reduce((sum: number, line: { shortage: number }) => sum + line.shortage, 0)).toBe(1);
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, productId)).toMatchObject({ reserved: 4 });
  });

  it("同じ商品を3明細に分けても、各明細の不足数はその明細で新たに不足する点数になる（F-138）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const limitedCatalog = { ...catalog, products: [{ ...catalog.products[0], inventory: { openingQuantity: 3 } }] };
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: limitedCatalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const allowed = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", allowShortage: true, lines: [{ productCode: "00000001", quantity: 2 }, { productCode: "00000001", quantity: 2 }, { productCode: "00000001", quantity: 2 }] } });
    expect(allowed.statusCode).toBe(201);
    expect(allowed.json().lines.map((line: { shortage: number }) => line.shortage)).toEqual([0, 1, 2]);
    expect(allowed.json().lines.reduce((sum: number, line: { shortage: number }) => sum + line.shortage, 0)).toBe(3);
    expect(db.prepare("SELECT reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, "hold-event:00000001")).toMatchObject({ reserved: 6 });
    const audit = db.prepare("SELECT detail_json FROM audit_log WHERE event_id=? AND action='hold_created' ORDER BY rowid DESC LIMIT 1").get(catalog.eventId) as { detail_json: string };
    expect(JSON.parse(audit.detail_json).lines.map((line: { shortage: number }) => line.shortage)).toEqual([0, 1, 2]);
  });

  it("カタログから削除した商品の取り置きは404で拒否され、引当は増えない（F-103）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const twoProductCatalog = { ...catalog, products: [
      { ...catalog.products[0], inventory: { openingQuantity: 10 } },
      { productCode: "00000002", name: "削除予定商品", priceInclTax: 300, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 1 } },
    ] };
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: twoProductCatalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const createHold = (productCode: string, quantity: number, allowShortage = false) => app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", allowShortage, lines: [{ productCode, quantity }] } });
    // 対照：現行品の在庫不足は 409 で拒否される。
    const control = await createHold("00000002", 2);
    expect(control.statusCode).toBe(409); expect(control.json().error.code).toBe("HOLD_STOCK_SHORTAGE");
    // 商品をカタログから削除して再取込する。
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: trackedCatalog })).statusCode).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS count FROM event_products WHERE event_id=? AND product_code=?").get(catalog.eventId, "00000002")).toEqual({ count: 1 });
    const removed = await createHold("00000002", 1);
    expect(removed.statusCode).toBe(404); expect(removed.json().error.code).toBe("PRODUCT_NOT_FOUND");
    const removedWithShortage = await createHold("00000002", 1, true);
    expect(removedWithShortage.statusCode).toBe(404);
    expect(db.prepare("SELECT on_hand, reserved FROM inventory_balances WHERE event_id=? AND product_id=?").get(catalog.eventId, "hold-event:00000002")).toMatchObject({ on_hand: 1, reserved: 0 });
    // 現行品の取り置きは再取込後も作れる。
    const kept = await createHold("00000001", 1);
    expect(kept.statusCode).toBe(201);
  });

  it("取り置き票の印刷ジョブは状態・作成時刻・出所が正しく記録され、待機件数に数えられる（F-105）", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/hold-event/catalog", payload: trackedCatalog });
    await openRegisterForTest(app, catalog.eventId, "2026-08-03", "register-1");
    const queue = async () => (await app.inject({ method: "GET", url: "/api/v1/printer/status" })).json().queue.waitingJobs as number;
    const dashboard = async () => {
      const response = await app.inject({ url: `/api/v1/operations/dashboard?eventId=${catalog.eventId}&businessDate=2026-08-03`, headers: { "x-pos-actor-id": "001", "x-pos-role": "manager" } });
      expect(response.statusCode).toBe(200);
      return response.json().printJobs.pending as number;
    };
    const beforeQueue = await queue();
    const beforeDashboard = await dashboard();
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: catalog.eventId, registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    const job = (await app.inject({ method: "GET", url: `/api/v1/print-jobs/${hold.json().printJobId}` })).json();
    expect(job.documentType).toBe("hold_ticket");
    expect(job.state).toBe("pending");
    expect(Number.isFinite(Date.parse(job.createdAt))).toBe(true);
    expect(job.createdAt).not.toBe("pending");
    expect(Number.isFinite(Date.parse(job.updatedAt))).toBe(true);
    expect(job.updatedAt).not.toBe("event-pos");
    expect(job.source).toBe("event-pos");
    expect(db.prepare("SELECT state FROM printer_operations WHERE payload_ref=?").get(hold.json().printJobId)).toMatchObject({ state: "pending" });
    expect(await queue()).toBe(beforeQueue + 1);
    expect(await dashboard()).toBe(beforeDashboard + 1);
  });
});

describe("長い商品名の取り置き票（F-061）", () => {
  it("全角16文字の商品名でも取り置きを作成できる", async () => {
    const db = openDatabase(); const app = buildApp({ database: db }); apps.push(app);
    const longCatalog = { eventId: "longname-hold-event", products: [{ productCode: "00000001", name: "あいうえおかきくけこさしすせそた", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }], quickEntries: [], staffMembers: catalog.staffMembers };
    await app.inject({ method: "PUT", url: "/api/v1/events/longname-hold-event/catalog", payload: longCatalog });
    await openRegisterForTest(app, "longname-hold-event", "2026-08-03", "register-1");
    const hold = await app.inject({ method: "POST", url: "/api/v1/holds", payload: { eventId: "longname-hold-event", registerId: "register-1", terminalId: "register-1", lines: [{ productCode: "00000001", quantity: 1 }] } });
    expect(hold.statusCode).toBe(201);
    expect(db.prepare("SELECT COUNT(*) AS count FROM print_jobs WHERE document_type='hold_ticket'").get()).toEqual({ count: 1 });
  });
});
