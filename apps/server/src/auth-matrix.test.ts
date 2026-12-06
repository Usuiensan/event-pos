import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { openDatabase } from "./db.js";
import { signInForTest } from "./test-support.js";

/* 権限マトリクス（2026-12-06 定時バグハント）で確定した無認証経路の回帰テスト。
 * 認証ONで、店員向け読み取り・操作が無認証／詐称ヘッダー／役割不足で通らないこと。 */
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const catalog = {
  eventId: "e1",
  products: [{ productCode: "00000101", name: "年齢なし", priceInclTax: 300, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }],
  quickEntries: [],
  staffMembers: [
    { responsibleNumber: "001", displayName: "管理者", role: "admin" },
    { responsibleNumber: "002", displayName: "担当", role: "operator" },
    { responsibleNumber: "003", displayName: "責任者", role: "manager" },
  ],
};

async function setup() {
  const database = openDatabase();
  const app = buildApp({ database, requireAuth: true });
  apps.push(app);
  await app.inject({ method: "PUT", url: "/api/v1/events/e1/catalog", payload: catalog });
  const admin = await signInForTest(app, { eventId: "e1", responsibleNumber: "001", terminalId: "register-1" });
  const operator = await signInForTest(app, { eventId: "e1", responsibleNumber: "002", terminalId: "register-1" });
  const manager = await signInForTest(app, { eventId: "e1", responsibleNumber: "003", terminalId: "register-1" });
  const business = await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers: admin, payload: { eventId: "e1", businessDate: "2026-12-06" } });
  const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${business.json().businessSessionId}/registers/register-1/prepare`, headers: admin, payload: {} });
  const cashSessionId = prepared.json().sessionId as string;
  await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(cashSessionId)}/checks/opening`, headers: admin, payload: { counted: [{ denomination: 10000, quantity: 1 }] } });
  return { app, database, admin, operator, manager, cashSessionId };
}

describe("権限マトリクス回帰", () => {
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
});
