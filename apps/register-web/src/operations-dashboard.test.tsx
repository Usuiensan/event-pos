import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { checkoutApi, type OperationsDashboardDto } from "./checkout-api.js";
import { OperationsDashboard } from "./operations-dashboard.js";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { openRegisterForTest } from "../../server/src/test-support.js";

const dashboardHooks = vi.hoisted(() => ({
  effect: undefined as (() => () => void) | undefined,
  data: null as OperationsDashboardDto | null,
  error: "",
  nextPoll: undefined as (() => void) | undefined,
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: vi.fn(react.useState),
    useEffect: (effect: () => () => void) => { dashboardHooks.effect = effect; },
  };
});

it("同じ現金箱の2回目の準備金を確定すると、その行の開局だけが済になる（F-055）", () => {
  const cashboxId = "register-1";
  const createdAt = "2026-08-03T01:00:00Z";
  const storage = { state: "unknown" as const, path: null, freeBytes: null, totalBytes: null, reason: null };
  const data: Omit<OperationsDashboardDto, "cash"> = {
    observedAt: createdAt,
    database: { state: "ready", reason: null },
    printerHost: { connected: null, observation: { observedAt: createdAt } },
    printJobs: { pending: 0, failed: 0, unknown: 0, lastSuccessfulAt: null },
    storage: { database: storage, artifacts: storage },
    lastBackup: null,
    holds: { closingBlockers: [], confirmationRequired: [] },
    registers: [],
  };
  const first = { sessionId: "first", cashboxId, state: "closed", openingYen: 0, closingYen: 0 };
  const second = { sessionId: "second", cashboxId, state: "preparing", openingYen: null, closingYen: null };
  const firstChecks = ["opening", "interim", "closing"].map((kind) => ({ sessionId: first.sessionId, cashboxId, kind, createdAt }));
  const render = (cash: OperationsDashboardDto["cash"]) => {
    vi.mocked(useState).mockReturnValueOnce([{ ...data, cash }, vi.fn()]);
    return renderToStaticMarkup(<OperationsDashboard
      eventId="event" businessDate="2026-08-03" actorId="002" onClose={vi.fn()}
      backupArtifacts={[]} backupArtifactsLoading={false} backupArtifactsError="" onRegenerateBackupArtifact={vi.fn()}
    />);
  };
  const row = (opening: string, interim: string, closing: string) =>
    `<div><strong>${cashboxId}</strong><span>開局 ${opening}</span><span>中間点検 ${interim}</span><span>精算 ${closing}</span></div>`;

  const preparing = render({ sessions: [first, second], checks: firstChecks });
  expect(preparing).toContain(row("済", "済", "済") + row("未", "未", "未"));

  const opened = render({
    sessions: [first, { ...second, state: "open", openingYen: 0 }],
    checks: [...firstChecks, { sessionId: second.sessionId, cashboxId, kind: "opening", createdAt }],
  });
  expect(opened).toContain(row("済", "済", "済") + row("済", "未", "未"));
});

it("受取中の取り置きは不足があれば「過剰予約」、印刷注意と重なっても不足を優先する（F-157）", () => {
  const createdAt = "2026-08-03T01:00:00Z";
  const storage = { state: "unknown" as const, path: null, freeBytes: null, totalBytes: null, reason: null };
  const entry = { holdId: "hold-1", publicReferenceDisplay: "01000-00001", state: "claimed", businessSessionId: null, createdAt, printAttention: 1, shortage: 1 };
  const data: Omit<OperationsDashboardDto, "cash"> = {
    observedAt: createdAt,
    database: { state: "ready", reason: null },
    printerHost: { connected: null, observation: { observedAt: createdAt } },
    printJobs: { pending: 0, failed: 0, unknown: 0, lastSuccessfulAt: null },
    storage: { database: storage, artifacts: storage },
    lastBackup: null,
    holds: { closingBlockers: [entry], confirmationRequired: [entry] },
    registers: [],
  };
  vi.mocked(useState).mockReturnValueOnce([{
    ...data,
    cash: { sessions: [], checks: [] },
  }, vi.fn()]);
  const html = renderToStaticMarkup(<OperationsDashboard
    eventId="event" businessDate="2026-08-03" actorId="002" onClose={vi.fn()}
    backupArtifacts={[]} backupArtifactsLoading={false} backupArtifactsError="" onRegenerateBackupArtifact={vi.fn()}
  />);
  expect(html).toContain("過剰予約");
  expect(html).not.toContain("票の印刷失敗・結果不明");
});

it("開局取消で閉じた現金セッションは精算「未」、精算済みは「済」、再開後は「未」と表示する（F-128）", () => {
  const cashboxId = "register-1";
  const createdAt = "2026-08-03T01:00:00Z";
  const storage = { state: "unknown" as const, path: null, freeBytes: null, totalBytes: null, reason: null };
  const data: Omit<OperationsDashboardDto, "cash"> = {
    observedAt: createdAt,
    database: { state: "ready", reason: null },
    printerHost: { connected: null, observation: { observedAt: createdAt } },
    printJobs: { pending: 0, failed: 0, unknown: 0, lastSuccessfulAt: null },
    storage: { database: storage, artifacts: storage },
    lastBackup: null,
    holds: { closingBlockers: [], confirmationRequired: [] },
    registers: [],
  };
  const render = (cash: OperationsDashboardDto["cash"]) => {
    vi.mocked(useState).mockReturnValueOnce([{ ...data, cash }, vi.fn()]);
    return renderToStaticMarkup(<OperationsDashboard
      eventId="event" businessDate="2026-08-03" actorId="002" onClose={vi.fn()}
      backupArtifacts={[]} backupArtifactsLoading={false} backupArtifactsError="" onRegenerateBackupArtifact={vi.fn()}
    />);
  };
  const row = (opening: string, interim: string, closing: string) =>
    `<div><strong>${cashboxId}</strong><span>開局 ${opening}</span><span>中間点検 ${interim}</span><span>精算 ${closing}</span></div>`;

  // 開局取消：準備中のまま closed になり、点検記録はない（精算していない）
  const canceled = render({
    sessions: [{ sessionId: "canceled", cashboxId, state: "closed", openingYen: null, closingYen: null }],
    checks: [],
  });
  expect(canceled).toContain(row("未", "未", "未"));

  // 精算済み：closed かつ closing 点検記録がある
  const settled = render({
    sessions: [{ sessionId: "settled", cashboxId, state: "closed", openingYen: 0, closingYen: 0 }],
    checks: ["opening", "interim", "closing"].map((kind) => ({ sessionId: "settled", cashboxId, kind, createdAt })),
  });
  expect(settled).toContain(row("済", "済", "済"));

  // 精算後に再開：過去の closing 点検記録が残っていても state が open なので「未」
  const reopened = render({
    sessions: [{ sessionId: "settled", cashboxId, state: "open", openingYen: 0, closingYen: null }],
    checks: ["opening", "interim", "closing"].map((kind) => ({ sessionId: "settled", cashboxId, kind, createdAt })),
  });
  expect(reopened).toContain(row("済", "済", "未"));
});

// F-172: 遅れて届いたダッシュボードの古い応答が表示を上書きする欠陥の回帰テスト。
// 取得に番号を振り、古い応答・古いエラーを破棄し、対象切替時は前の表示を持ち越さない。
async function setupStaleDashboard() {
  const app = buildApp({ database: openDatabase() });
  const eventId = "dashboard-stale-response";
  const businessDate = "2026-12-06";
  const registerId = "register-1";
  const productCode = "BOOK";
  let requestCount = 0;
  const holdRequests = new Set<number>();
  const failRequests = new Set<number>();
  const releaseCallbacks = new Map<number, () => void>();
  const delivered = new Set<number>();
  dashboardHooks.data = null;
  dashboardHooks.error = "";
  dashboardHooks.effect = undefined;
  dashboardHooks.nextPoll = undefined;
  vi.stubGlobal("window", {
    location: { search: "" },
    setInterval: (fn: () => void) => { dashboardHooks.nextPoll = fn; return 1; },
    clearInterval: () => undefined,
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = (init.method ?? "GET") as "GET" | "POST" | "PUT" | "DELETE";
    const res = await app.inject({ url, method, headers: init.headers as Record<string, string>, payload: init.body as string });
    const response = new Response(res.body, { status: res.statusCode });
    if (!url.includes("/operations/dashboard?")) return response;
    const index = ++requestCount;
    if (!holdRequests.has(index)) return response;
    await new Promise<void>((resolve) => { releaseCallbacks.set(index, resolve); });
    delivered.add(index);
    if (failRequests.has(index)) throw new Error(`held dashboard request ${index} failed`);
    return response;
  });
  await checkoutApi.saveCatalog(eventId, { eventId, quickEntries: [],
    products: [{ productCode, name: "試験商品", priceInclTax: 500, taxRate: 10, saleState: "on_sale", inventory: { openingQuantity: 1 } }],
  });
  await openRegisterForTest(app, eventId, businessDate, registerId);
  const renderDashboard = (targetBusinessDate: string = businessDate) => {
    vi.mocked(useState).mockReturnValueOnce([dashboardHooks.data, (next: unknown) => { dashboardHooks.data = next as OperationsDashboardDto | null; }]);
    vi.mocked(useState).mockReturnValueOnce([dashboardHooks.error, (next: unknown) => { dashboardHooks.error = next as string; }]);
    return renderToStaticMarkup(<OperationsDashboard
      eventId={eventId} businessDate={targetBusinessDate} actorId="001" onClose={() => undefined}
      backupArtifacts={[]} backupArtifactsLoading={false} backupArtifactsError="" onRegenerateBackupArtifact={() => undefined}
    />);
  };
  const release = async (index: number) => {
    await vi.waitFor(() => expect(releaseCallbacks.has(index)).toBe(true));
    releaseCallbacks.get(index)?.();
    await vi.waitFor(() => expect(delivered.has(index)).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const makeBlocker = async () => {
    const draft = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const updated = await checkoutApi.addLine(draft.draftId, draft.version, productCode, 1);
    const hold = await checkoutApi.createHold({ eventId, registerId, terminalId: registerId, draftId: updated.draftId, version: updated.version });
    const pickup = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const claimed = await checkoutApi.claimHold(hold.holdId, pickup.draftId, pickup.version);
    const emptied = await checkoutApi.cancelLine(claimed.draftId, claimed.lines[0]!.lineId, claimed.version);
    return { hold, draft: emptied };
  };
  return { app, eventId, businessDate, registerId, holdRequests, failRequests, renderDashboard, release, makeBlocker };
}

it("遅れて届いた古い応答が閉局阻害の表示を消さない（F-172）", async () => {
  const { app, businessDate, holdRequests, renderDashboard, release, makeBlocker } = await setupStaleDashboard();
  let cleanup: (() => void) | undefined;
  try {
    holdRequests.add(1);
    renderDashboard();
    cleanup = dashboardHooks.effect!();
    const { hold, draft } = await makeBlocker();
    dashboardHooks.nextPoll!();
    await vi.waitFor(() => expect(dashboardHooks.data?.holds.closingBlockers).toHaveLength(1));
    await vi.waitFor(() => expect(renderDashboard()).toContain(hold.publicReferenceDisplay));
    // 遅れて届いた古い（阻害なしの）応答が表示を消さない
    await release(1);
    await vi.waitFor(() => expect(renderDashboard()).toContain(hold.publicReferenceDisplay));
    expect(dashboardHooks.data?.holds.closingBlockers).toHaveLength(1);
    expect(dashboardHooks.error).toBe("");
    // 正当に阻害が解消された新しい空の応答は表示を消す
    // （受取会計を中止して取り置きを有効に戻し、解除する）
    await checkoutApi.cancelDraft(draft.draftId, draft.version);
    await checkoutApi.releaseHold(hold.holdId, "不要になったため");
    dashboardHooks.nextPoll!();
    await vi.waitFor(() => expect(dashboardHooks.data?.holds.closingBlockers).toHaveLength(0));
    expect(renderDashboard()).toContain("ありません。");
    expect(renderDashboard()).not.toContain(hold.publicReferenceDisplay);
  } finally {
    cleanup?.();
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("遅れた古いエラーは表示を変えず、対象切替後の古い応答も適用しない（F-172）", async () => {
  const { app, businessDate, holdRequests, failRequests, renderDashboard, release, makeBlocker } = await setupStaleDashboard();
  let cleanup: (() => void) | undefined;
  try {
    holdRequests.add(1);
    holdRequests.add(2);
    renderDashboard();
    cleanup = dashboardHooks.effect!();
    const { hold } = await makeBlocker();
    dashboardHooks.nextPoll!();
    await vi.waitFor(() => expect(dashboardHooks.data).toBeNull());
    // 新しい応答（阻害あり）を先に届ける
    await release(2);
    await vi.waitFor(() => expect(dashboardHooks.data?.holds.closingBlockers).toHaveLength(1));
    expect(renderDashboard()).toContain(hold.publicReferenceDisplay);
    // 遅れた古いエラーは表示もエラーも変えない
    failRequests.add(1);
    await release(1);
    await vi.waitFor(() => expect(renderDashboard()).toContain(hold.publicReferenceDisplay));
    expect(dashboardHooks.data?.holds.closingBlockers).toHaveLength(1);
    expect(dashboardHooks.error).toBe("");
    // 対象切替の前に、古い対象の取得をもう1件遅らせる
    holdRequests.add(3);
    dashboardHooks.nextPoll!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 対象を切り替えると前の表示は持ち越さない
    cleanup?.();
    const otherDate = "2026-12-07";
    renderDashboard(otherDate);
    cleanup = dashboardHooks.effect!();
    expect(dashboardHooks.data).toBeNull();
    expect(renderDashboard(otherDate)).toContain("運用状態を確認しています…");
    await vi.waitFor(() => expect(dashboardHooks.data?.holds.closingBlockers).toHaveLength(0));
    expect(renderDashboard(otherDate)).toContain("ありません。");
    expect(renderDashboard(otherDate)).not.toContain(hold.publicReferenceDisplay);
    // 切替後に届いた古い対象の応答（阻害あり）は新しい表示を変えない
    await release(3);
    await vi.waitFor(() => expect(renderDashboard(otherDate)).toContain("ありません。"));
    expect(renderDashboard(otherDate)).not.toContain(hold.publicReferenceDisplay);
    expect(dashboardHooks.error).toBe("");
  } finally {
    cleanup?.();
    vi.unstubAllGlobals();
    await app.close();
  }
});
