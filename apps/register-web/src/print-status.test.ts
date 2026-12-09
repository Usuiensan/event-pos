import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { PrinterStatusObservation } from "@event-pos/contracts";
import type { PrintJobDto, TransactionDto } from "./checkout-api.js";
import { formatPrintStatus, printQueueBlockMessage, printerAlert } from "./print-status.js";

const job = { jobId: "job-1", transactionId: "tx-1" } as const;

describe("print status view", () => {
  it("未送信失敗と結果不明を明確に区別する", () => {
    expect(formatPrintStatus({ ...job, state: "failed", deliveryCertainty: "not_sent" })).toEqual({ label: "失敗（未送信）", className: "failed" });
    expect(formatPrintStatus({ ...job, state: "failed", deliveryCertainty: "unknown" })).toEqual({ label: "結果不明（紙面を確認）", className: "unknown" });
  });

  it("completedを紙面完了と誤表示せず、待機系状態も表示する", () => {
    expect(formatPrintStatus({ ...job, state: "completed", deliveryCertainty: "accepted" }).label).toBe("送信完了");
    expect(formatPrintStatus({ ...job, state: "retry_wait", deliveryCertainty: "not_sent" })).toEqual({ label: "再試行待ち", className: "retry" });
    expect(formatPrintStatus(null).label).toBe("印刷状態を取得中");
  });

  it("完了画面は再印刷を同じIDで追い、元ジョブや前の会計の遅着応答を反映しない (F-119)", async () => {
    // 完了画面の effect を実行し、React の state 更新とタイマー、通信だけを置き換える。
    const source = readFileSync(new URL("./main.tsx", import.meta.url), "utf8");
    const effect = stripTypeScriptTypes(source.match(/  useEffect\(\(\) => \{\r?\n    const transactionId = serverDraft\?\.completedTransactionId;[\s\S]*?\}, \[serverDraft\?\.completedTransactionId[^\]]*\]\);/)![0]);
    type Completed = TransactionDto & { job: PrintJobDto | null };
    let completed: Completed | null = null;
    let tick = () => {};
    let cleanup: (() => void) | undefined;
    let dependencies: unknown[] = [];
    const draftRef = { current: { completedTransactionId: String(job.transactionId) } };
    const original = { ...job, state: "failed", deliveryCertainty: "unknown" } as const;
    const reprint = { ...job, jobId: "reprint-1", state: "pending" } as const;
    let resolveOriginal!: (job: PrintJobDto) => void;
    let resolveReprint!: (job: PrintJobDto) => void;
    const originalResponse = new Promise<PrintJobDto>((resolve) => { resolveOriginal = resolve; });
    const lateReprintResponse = new Promise<PrintJobDto>((resolve) => { resolveReprint = resolve; });
    const getPrintJob = vi.fn<(jobId: string) => Promise<PrintJobDto>>()
      .mockResolvedValueOnce(original)
      .mockReturnValueOnce(originalResponse)
      .mockResolvedValueOnce({ ...reprint, state: "sending" })
      .mockResolvedValueOnce({ ...reprint, state: "completed" })
      .mockReturnValueOnce(lateReprintResponse);
    const context = {
      serverDraft: draftRef.current, draftRef, printJobId: undefined as string | undefined,
      useEffect(run: () => (() => void) | undefined, next: unknown[]) {
        if (next.length === dependencies.length && next.every((value, index) => value === dependencies[index])) return;
        cleanup?.();
        dependencies = next;
        cleanup = run();
      },
      window: { setInterval: (callback: () => void) => { tick = callback; }, clearInterval: () => {} },
      setCompletedTransaction(next: Completed | null | ((value: Completed | null) => Completed | null)) {
        completed = typeof next === "function" ? next(completed) : next;
      },
      checkoutApi: {
        getPrintJob,
        getTransaction: async () => ({ transactionId: job.transactionId, publicReferenceDisplay: "00000-00000", printJob: { jobId: job.jobId } }),
      },
    };
    const render = () => {
      context.serverDraft = draftRef.current;
      const current = completed?.transactionId === draftRef.current.completedTransactionId ? completed : null;
      context.printJobId = current?.job?.jobId ?? current?.printJob?.jobId;
      runInNewContext(effect, context);
    };
    const shownJob = () => completed?.job ?? null;

    render();
    await vi.waitFor(() => expect(completed).toMatchObject({ transactionId: job.transactionId }));
    render();
    await vi.waitFor(() => expect(shownJob()).toEqual(original));
    render();
    tick();
    context.setCompletedTransaction((current) => ({ ...current!, job: reprint }));
    expect(formatPrintStatus(shownJob()).label).toBe("待機");
    resolveOriginal(original);
    await setImmediate();
    expect(shownJob()).toEqual(reprint);
    render();
    await vi.waitFor(() => expect(shownJob()).toMatchObject({ jobId: reprint.jobId, state: "sending" }));
    expect(formatPrintStatus(shownJob()).label).toBe("送信中");
    tick();
    await vi.waitFor(() => expect(shownJob()).toMatchObject({ jobId: reprint.jobId, state: "completed" }));
    expect(formatPrintStatus(shownJob()).label).toBe("送信完了");
    tick();
    draftRef.current = { completedTransactionId: "next-transaction" };
    render();
    resolveReprint({ ...reprint, state: "sending" });
    await setImmediate();
    expect(shownJob()).toMatchObject({ jobId: reprint.jobId, state: "completed" });
    expect(getPrintJob.mock.calls.flat()).toEqual([job.jobId, job.jobId, reprint.jobId, reprint.jobId, reprint.jobId]);
    cleanup?.();
  });
});

const unknown = { support: "unknown", reason: "未取得" } as const;
const observation = (overrides: Partial<PrinterStatusObservation> = {}): PrinterStatusObservation => ({
  observedAt: "2026-08-02T00:00:00.000Z",
  reachable: { support: "supported", value: true },
  online: { support: "supported", value: true },
  coverOpen: { support: "supported", value: false },
  drawerOpen: unknown,
  paper: { support: "supported", value: "ok" },
  error: { support: "supported", value: "none" },
  raw: null,
  ...overrides,
});

describe("printer alert (F-057)", () => {
  it("カバーオープンと用紙切れで、理由の分かるアラートを返す", () => {
    expect(printerAlert(observation({ coverOpen: { support: "supported", value: true } }))).toEqual({ kind: "cover_open", message: "プリンターカバーが開いています。閉めてから印刷してください。" });
    expect(printerAlert(observation({ paper: { support: "supported", value: "empty" } }))).toEqual({ kind: "paper_out", message: "プリンターの用紙切れです。用紙を補充してください。" });
  });

  it("正常時と状態未確認の間はアラートを出さない", () => {
    expect(printerAlert(observation())).toBeNull();
    expect(printerAlert(observation({ coverOpen: unknown, paper: unknown }))).toBeNull();
    expect(printerAlert(observation({ paper: { support: "supported", value: "near_end" } }))).toBeNull();
    expect(printerAlert(null)).toBeNull();
    expect(printerAlert(undefined)).toBeNull();
  });

  it("キュー停止中だけ、理由つきの再開案内を返す", () => {
    expect(printQueueBlockMessage({ blocked: true, blockReason: "device_fault", jobId: "job-1", errorMessage: "用紙切れのため送信できません", waitingJobs: 2 })).toBe("印刷キューが停止しています（用紙切れのため送信できません）。障害を取り除いてから「印刷を再開」を押してください。");
    expect(printQueueBlockMessage({ blocked: true, blockReason: "device_fault", jobId: "job-1", errorMessage: null, waitingJobs: 1 })).toBe("印刷キューが停止しています。障害を取り除いてから「印刷を再開」を押してください。");
    expect(printQueueBlockMessage({ blocked: false, blockReason: null, jobId: null, errorMessage: null, waitingJobs: 0 })).toBeNull();
    expect(printQueueBlockMessage(null)).toBeNull();
    expect(printQueueBlockMessage(undefined)).toBeNull();
  });

  it("接続待ち中は、接続後の自動再開を案内する", () => {
    const queue = { blocked: true, blockReason: "device_offline", jobId: "job-1", errorMessage: "オフライン", waitingJobs: 2 };
    expect(printQueueBlockMessage(queue)).toBe("プリンターが接続されていません。接続されると自動で印刷を再開します。");
  });

  it("印刷結果の保存待ちは自動再試行を案内する (F-117)", () => {
    const queue = { blocked: true, blockReason: "result_save_pending", jobId: "job-1", errorMessage: null, waitingJobs: 2 };
    expect(printQueueBlockMessage(queue)).toBe("印刷結果の保存を再試行しています。保存でき次第、後続の印刷を続けます。");
  });
});
