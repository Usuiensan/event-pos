import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { openDatabase } from "./db.js";
import { signInForTest } from "./test-support.js";

/* 権限マトリクス（2026-12-06 定時バグハント）で確定した無認証経路の回帰テスト。
 * 認証ONで、店員向け読み取り・操作が無認証／詐称ヘッダー／役割不足で通らないこと。 */
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const catalog = {
  eventId: "e1",
  products: [{ productCode: "00000101", name: "年齢なし", priceInclTax: 300, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } }],
  quickEntries: [],
  staffMembers: [
    { responsibleNumber: "001", displayName: "管理者", role: "admin" },
    { responsibleNumber: "002", displayName: "担当", role: "operator" },
    { responsibleNumber: "003", displayName: "責任者", role: "manager", permissions: ["reprint"] },
    { responsibleNumber: "004", displayName: "別の担当", role: "operator" },
  ],
};

async function setupAuth(eventConfigDirectory?: string) {
  const database = openDatabase();
  const app = buildApp({ database, requireAuth: true, ...(eventConfigDirectory ? { eventConfigDirectory } : {}) });
  apps.push(app);
  const saved = await app.inject({ method: "PUT", url: "/api/v1/events/e1/catalog", payload: catalog });
  expect(saved.statusCode, saved.body).toBe(200);
  const admin = await signInForTest(app, { eventId: "e1", responsibleNumber: "001", terminalId: "register-1" });
  const operator = await signInForTest(app, { eventId: "e1", responsibleNumber: "002", terminalId: "register-1" });
  const manager = await signInForTest(app, { eventId: "e1", responsibleNumber: "003", terminalId: "register-1" });
  return { app, database, admin, operator, manager };
}

async function setup() {
  const { app, database, admin, operator, manager } = await setupAuth();
  const business = await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers: admin, payload: { eventId: "e1", businessDate: "2026-12-06" } });
  const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${business.json().businessSessionId}/registers/register-1/prepare`, headers: admin, payload: {} });
  const cashSessionId = prepared.json().sessionId as string;
  await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(cashSessionId)}/checks/opening`, headers: admin, payload: { counted: [{ denomination: 10000, quantity: 1 }] } });
  return { app, database, admin, operator, manager, cashSessionId };
}

describe("既存の認証セッション", () => {
  const catalogUrl = "/api/v1/events/e1/catalog";
  const sessionUrl = "/api/v1/auth/session";
  const withoutOperator = { ...catalog, staffMembers: catalog.staffMembers.filter((member) => member.responsibleNumber !== "002") };

  it("降格後は在庫調整を拒否し、現在の役割と表示名で認証する", async () => {
    const { app, admin, manager } = await setupAuth();
    const adjust = (newOnHand: number) => app.inject({
      method: "POST", url: "/api/v1/events/e1/inventory/adjustments", headers: manager,
      payload: { productCode: "00000101", newOnHand, reason: "棚卸し" },
    });
    expect((await adjust(6)).statusCode).toBe(200);
    const staffMembers = catalog.staffMembers.map((member) => member.responsibleNumber === "003"
      ? { responsibleNumber: "003", role: "operator", displayName: "販売担当" }
      : member);
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: { ...catalog, staffMembers } })).statusCode).toBe(200);
    expect((await adjust(7)).statusCode).toBe(403);
    const session = await app.inject({ url: sessionUrl, headers: manager });
    expect(session.statusCode).toBe(200);
    expect(session.json().actor).toMatchObject({ role: "operator", displayName: "販売担当" });
  });

  it("削除した担当者の既存セッションで営業を開始できない", async () => {
    const { app, admin, operator } = await setupAuth();
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: withoutOperator })).statusCode).toBe(200);
    const opened = await app.inject({
      method: "POST", url: "/api/v1/business-sessions", headers: operator,
      payload: { eventId: "e1", businessDate: "2026-12-06" },
    });
    expect(opened.statusCode).toBe(401);
  });

  it("同じ責任者番号を再登録しても削除前のセッションは復活しない", async () => {
    const { app, admin, operator, manager } = await setupAuth();
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: withoutOperator })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: catalog })).statusCode).toBe(200);
    const newOperator = await signInForTest(app, { eventId: "e1", responsibleNumber: "002", terminalId: "register-1" });
    expect((await app.inject({ url: sessionUrl, headers: newOperator })).statusCode).toBe(200);
    expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(401);
    expect((await app.inject({ url: sessionUrl, headers: manager })).statusCode).toBe(200);
  });

  it("管理者以外の001を外しても既存セッションに初期管理者の権限は移らない", async () => {
    const { app, admin } = await setupAuth();
    const staffMembers = catalog.staffMembers.map((member) => {
      if (member.responsibleNumber === "001") return { ...member, role: "operator" };
      if (member.responsibleNumber === "004") return { ...member, role: "admin" };
      return member;
    });
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: { ...catalog, staffMembers } })).statusCode).toBe(200);
    const operator001 = await signInForTest(app, { eventId: "e1", responsibleNumber: "001", terminalId: "register-1" });
    const otherAdmin = await signInForTest(app, { eventId: "e1", responsibleNumber: "004", terminalId: "register-1" });
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: otherAdmin, payload: {
      ...catalog, staffMembers: staffMembers.filter((member) => member.responsibleNumber !== "001"),
    } })).statusCode).toBe(200);
    expect((await app.inject({ url: sessionUrl, headers: operator001 })).statusCode).toBe(401);
    const initialAdmin = await signInForTest(app, { eventId: "e1", responsibleNumber: "001", terminalId: "register-1" });
    expect((await app.inject({ url: sessionUrl, headers: initialAdmin })).json().actor.role).toBe("admin");
  });

  it("既存カタログの更新と再読込には対象イベントの管理者が必要", async () => {
    const { app } = await setupAuth(".");
    const other = await signInForTest(app, { eventId: "e2", responsibleNumber: "001", terminalId: "register-2" });
    const before = (await app.inject(catalogUrl)).json();
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: other, payload: catalog })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: catalogUrl + "/reload", headers: other })).statusCode).toBe(403);
    expect((await app.inject(catalogUrl)).json()).toEqual(before);
  });

  it("担当者の保存が失敗したときはカタログと在庫も元に戻す", async () => {
    const { app, database, admin } = await setupAuth();
    const readCatalog = async () => (await app.inject({ url: catalogUrl, headers: admin })).json();
    const before = await readCatalog();
    const balances = database.prepare("SELECT * FROM inventory_balances WHERE event_id='e1'");
    const beforeBalances = balances.all();
    database.exec("CREATE TRIGGER fail_staff BEFORE UPDATE ON event_staff_assignments BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    const products = catalog.products.map(product => ({ ...product, inventory: { openingQuantity: 42 } }));
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: { ...catalog, products } })).statusCode).toBe(400);
    expect(await readCatalog()).toEqual(before);
    expect(balances.all()).toEqual(beforeBalances);
  });

  it("担当者を変えずにカタログを保存しても既存セッションは継続する", async () => {
    const { app, admin, operator, manager } = await setupAuth();
    expect((await app.inject({ method: "PUT", url: catalogUrl, headers: admin, payload: catalog })).statusCode).toBe(200);
    for (const headers of [admin, operator, manager]) {
      expect((await app.inject({ url: sessionUrl, headers })).statusCode).toBe(200);
    }
  });

  it("既存セッションは担当者の有効開始時刻から利用できる", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { app, database, operator } = await setupAuth();
      const startsAt = Date.now() + 60_000;
      database.prepare("UPDATE event_staff_assignments SET valid_from=? WHERE event_id='e1' AND responsible_number='002'")
        .run(new Date(startsAt).toISOString());
      vi.setSystemTime(startsAt - 1);
      expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(401);
      vi.setSystemTime(startsAt);
      expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("担当者の有効期間が終了したら既存セッションを拒否する", async () => {
    const { app, database, operator } = await setupAuth();
    database.prepare("UPDATE event_staff_assignments SET valid_until=? WHERE event_id='e1' AND responsible_number='002'")
      .run(new Date(Date.now() - 60_000).toISOString());
    expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(401);
  });

  it("既存セッションは発行から7日未満なら有効で、7日に達すると失効する", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issuedAt = Date.parse("2026-12-06T00:00:00.000Z");
    const expiresAt = issuedAt + 7 * 24 * 60 * 60 * 1_000;
    try {
      vi.setSystemTime(issuedAt);
      const { app, operator } = await setupAuth();
      vi.setSystemTime(expiresAt - 1);
      expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(200);
      vi.setSystemTime(expiresAt);
      expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(401);
      vi.setSystemTime(expiresAt + 1);
      expect((await app.inject({ url: sessionUrl, headers: operator })).statusCode).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("権限マトリクス回帰", () => {
  it("F-175: サインオン前も商品カタログは取得できるが担当者情報は含まない", async () => {
    const { app } = await setup();
    const response = await app.inject("/api/v1/events/e1/catalog");
    expect(response.statusCode).toBe(200);
    expect(response.json().catalog.products).toMatchObject(catalog.products);
    expect(response.json().catalog).not.toHaveProperty("staffMembers");
  });

  it.each([
    ["operator", [catalog.staffMembers[1]]],
    ["manager", [catalog.staffMembers[2]]],
    ["admin", catalog.staffMembers],
  ] as const)("F-175: %s が対象イベントで閲覧できる担当者情報", async (role, expectedStaff) => {
    const { app, [role]: headers } = await setup();
    const response = await app.inject({ url: "/api/v1/events/e1/catalog", headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().catalog.staffMembers).toEqual(expectedStaff);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("F-175: 別イベントの管理者には担当者情報を返さない", async () => {
    const { app, admin } = await setup();
    const url = "/api/v1/events/e2/catalog";
    expect((await app.inject({ method: "PUT", url, payload: { ...catalog, eventId: "e2" } })).statusCode).toBe(200);
    const response = await app.inject({ url, headers: admin });
    expect(response.statusCode).toBe(200);
    expect(response.json().catalog).not.toHaveProperty("staffMembers");
  });

  it("F-175: 認証OFFのカタログは担当者情報を全件返す", async () => {
    const app = buildApp({ database: openDatabase(), requireAuth: false });
    apps.push(app);
    const url = "/api/v1/events/e1/catalog";
    expect((await app.inject({ method: "PUT", url, payload: catalog })).statusCode).toBe(200);
    const response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.json().catalog.staffMembers).toEqual(catalog.staffMembers);
  });

  it("F-176: 現金ジャーナル候補は manager 認証なしでは読めず監査も残らない", async () => {
    const { app, database, operator, manager, cashSessionId } = await setup();
    const url = `/api/v1/cash-sessions/${encodeURIComponent(cashSessionId)}/journal-candidates?differenceYen=300`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers: { "x-pos-role": "admin", "x-pos-actor-id": "001" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers: operator })).statusCode).toBe(403);
    expect(database.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='journal_search'").get()).toEqual({ count: 0 });
    expect((await app.inject({ method: "GET", url, headers: manager })).statusCode).toBe(200);
  });

  it("F-176: 取引スナップショットは operator 認証なしでは読めない", async () => {
    const { app, operator } = await setup();
    const url = "/api/v1/transactions/no-such-transaction";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers: { "x-pos-role": "admin", "x-pos-actor-id": "001" } })).statusCode).toBe(401);
    // 認証済みなら存在しない取引は 404（認証で止まっていない）
    expect((await app.inject({ method: "GET", url, headers: operator })).statusCode).toBe(404);
  });

  it("F-177: 音声設定・読み上げ・年齢確認要求は operator 認証なしでは通らない", async () => {
    const { app, database, operator, cashSessionId } = await setup();
    const audioBody = { tapVolume: 10, errorVolume: 10, systemErrorVolume: 10, speechVolume: 10, speakerId: 3 };
    expect((await app.inject({ method: "PUT", url: "/api/v1/registers/register-1/audio-settings", payload: audioBody })).statusCode).toBe(401);
    expect((await app.inject({ method: "PUT", url: "/api/v1/registers/register-1/audio-settings", headers: { "x-pos-role": "admin", "x-pos-actor-id": "001" }, payload: audioBody })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/v1/registers/register-1/audio-announcements", payload: { text: "unauth" } })).statusCode).toBe(401);
    expect(database.prepare("SELECT COUNT(*) AS count FROM audio_announcements").get()).toEqual({ count: 0 });
    // 年齢確認要求: 下書きを用意して無認証作成・取消を試す
    const draft = await app.inject({ method: "POST", url: "/api/v1/registers/register-1/sale-drafts", headers: operator, payload: { eventId: "e1", staffId: "002", terminalId: "register-1", businessDate: "2026-12-06" } });
    const draftId = draft.json().draftId as string;
    const ageBody = { eventId: "e1", cashSessionId, draftId, minimumAge: 20 };
    expect((await app.inject({ method: "POST", url: "/api/v1/registers/register-1/age-confirmation-requests", payload: ageBody })).statusCode).toBe(401);
    const created = await app.inject({ method: "POST", url: "/api/v1/registers/register-1/age-confirmation-requests", headers: operator, payload: ageBody });
    expect(created.statusCode).toBe(201);
    const requestId = created.json().requestId as string;
    const cancelUrl = `/api/v1/registers/register-1/age-confirmation-requests/${requestId}?eventId=e1&cashSessionId=${encodeURIComponent(cashSessionId)}&draftId=${draftId}`;
    expect((await app.inject({ method: "DELETE", url: cancelUrl })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: cancelUrl, headers: operator })).statusCode).toBe(204);
    // 正規経路は通る
    expect((await app.inject({ method: "PUT", url: "/api/v1/registers/register-1/audio-settings", headers: operator, payload: audioBody })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v1/registers/register-1/audio-announcements", headers: operator, payload: { text: "ok" } })).statusCode).toBe(201);
    // 客側経路は公開のまま
    expect((await app.inject({ method: "GET", url: "/api/v1/registers/register-1/audio-settings" })).statusCode).toBe(200);
  });

  it("F-178: カタログPUT・reloadの認証失敗は401/403で返る（400に化けない）", async () => {
    const { app, operator } = await setup();
    const putNone = await app.inject({ method: "PUT", url: "/api/v1/events/e1/catalog", payload: catalog });
    expect(putNone.statusCode).toBe(401);
    expect(putNone.json().error).toBe("AUTH_REQUIRED");
    const putOperator = await app.inject({ method: "PUT", url: "/api/v1/events/e1/catalog", headers: operator, payload: catalog });
    expect(putOperator.statusCode).toBe(403);
    expect(putOperator.json().error).toBe("FORBIDDEN");
  });

  it("F-178: catalog/reloadの認証失敗は401/403で返る", async () => {
    const { resolve } = await import("node:path");
    const app = buildApp({ database: openDatabase(), requireAuth: true, eventConfigDirectory: resolve(import.meta.dirname, "../../../event-config/demo") });
    apps.push(app);
    expect((await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", payload: {} })).statusCode).toBe(200);
    const operator = await signInForTest(app, { eventId: "demo-event-large", responsibleNumber: "002", terminalId: "register-1" });
    const none = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", payload: {} });
    expect(none.statusCode).toBe(401);
    expect(none.json().error).toBe("AUTH_REQUIRED");
    const byOperator = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", headers: operator, payload: {} });
    expect(byOperator.statusCode).toBe(403);
    expect(byOperator.json().error).toBe("FORBIDDEN");
  });
});
