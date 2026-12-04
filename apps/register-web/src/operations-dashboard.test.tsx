import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { OperationsDashboardDto } from "./checkout-api.js";
import { OperationsDashboard } from "./operations-dashboard.js";

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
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
