import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { bytesSha256 } from "@event-pos/escpos";
import type { PrinterDispatchFailure, PrinterDispatchResult, PrinterStatusObservation, PrintJob } from "@event-pos/contracts";
import { buildPrinterHost } from "@event-pos/printer-host/app";
import { FakeTransport, TransportSendError, type PrinterTransport } from "@event-pos/printer-host/transport";
import { buildApp } from "./app.js";
import { createPrintJob, getPrintJob, openDatabase, type PosDatabase } from "./db.js";
import { getPrintQueueStatus, PersistentPrintQueue, PrinterHostFailure } from "./print-queue.js";
import { registerPrintingRoutes } from "./printing-routes.js";
import { openRegisterForTest } from "./test-support.js";

const databases: PosDatabase[] = [];
const queues: PersistentPrintQueue[] = [];

afterEach(async () => {
  for (const queue of queues.splice(0)) await queue.stop();
  for (const database of databases.splice(0)) database.close();
});

function database(): PosDatabase {
  const value = openDatabase();
  databases.push(value);
  return value;
}

function enqueueRaw(db: PosDatabase, jobId: string): PrintJob {
  const bytes = Uint8Array.from(Buffer.from(`payload:${jobId}`));
  return createPrintJob(db, {
    jobId,
    transactionId: `tx:${jobId}`,
    printerId: "register-1",
    documentType: "disaster-notification",
    payload: { escposBase64: Buffer.from(bytes).toString("base64") },
    createdAt: "2026-08-02T00:00:00.000Z",
    source: "test",
    rendererVersion: "test-renderer-v1",
    bytesSha256: bytesSha256(bytes),
    expectedBytesLength: bytes.length,
  });
}

function accepted(job: PrintJob): PrinterDispatchResult {
  return {
    jobId: job.jobId,
    acceptedBytes: job.expectedBytesLength!,
    payloadLength: job.expectedBytesLength!,
    bytesSha256: job.bytesSha256!,
    completionEvidence: "transport_accepted",
    duplicate: false,
  };
}

function failure(overrides: Partial<PrinterDispatchFailure> = {}): PrinterHostFailure {
  return new PrinterHostFailure({ code: "USB_NOT_SENT", message: "送信前に失敗", acceptedBytes: 0, notSentProven: true, retryable: true, deviceFault: false, ...overrides });
}

describe("persistent print queue", () => {
  it("4件を同時通知してもsequence順に1件ずつ送信し、bytesを混在させない", async () => {
    const db = database();
    for (const id of ["job-1", "job-2", "job-3", "job-4"]) enqueueRaw(db, id);
    const active: string[] = [];
    const order: string[] = [];
    const host = { accept: async (job: PrintJob) => {
      active.push(job.jobId);
      expect(active).toHaveLength(1);
      await Promise.resolve();
      order.push(job.jobId);
      active.pop();
      return accepted(job);
    } };
    const queue = new PersistentPrintQueue(db, host); queues.push(queue);
    queue.trigger(); queue.trigger(); queue.trigger(); queue.trigger();
    await queue.waitForIdle();

    expect(order).toEqual(["job-1", "job-2", "job-3", "job-4"]);
    expect(db.prepare("SELECT payload_ref,state FROM printer_operations ORDER BY sequence").all()).toEqual([
      { payload_ref: "job-1", state: "completed" },
      { payload_ref: "job-2", state: "completed" },
      { payload_ref: "job-3", state: "completed" },
      { payload_ref: "job-4", state: "completed" },
    ]);
    const attempts = db.prepare("SELECT phase,compiler_bytes_sha256 AS compilerHash,adapter_bytes_sha256 AS adapterHash,write_bytes_sha256 AS writeHash,accepted_bytes AS acceptedBytes FROM print_attempts ORDER BY job_id").all() as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(4);
    for (const attempt of attempts) {
      expect(attempt.phase).toBe("postcheck_completed");
      expect(attempt.adapterHash).toBe(attempt.compilerHash);
      expect(attempt.writeHash).toBe(attempt.compilerHash);
      expect(Number(attempt.acceptedBytes)).toBeGreaterThan(0);
    }
  });

  it("0 byte確定失敗だけを2/5/15秒後に最大4回再試行し、headが後続を止める", async () => {
    const db = database();
    enqueueRaw(db, "head"); enqueueRaw(db, "tail");
    let nowMs = Date.parse("2026-08-02T00:00:00.000Z");
    const calls: string[] = [];
    const host = { accept: async (job: PrintJob) => {
      calls.push(job.jobId);
      if (job.jobId === "head") throw failure();
      return accepted(job);
    } };
    const queue = new PersistentPrintQueue(db, host, () => new Date(nowMs)); queues.push(queue);

    expect(await queue.runOnce()).toBe("processed");
    expect(await queue.runOnce()).toBe("blocked");
    expect(calls).toEqual(["head"]);
    expect(db.prepare("SELECT available_at FROM printer_operations WHERE payload_ref='head'").get()).toEqual({ available_at: "2026-08-02T00:00:02.000Z" });

    nowMs += 2_000; expect(await queue.runOnce()).toBe("processed");
    expect(db.prepare("SELECT available_at FROM printer_operations WHERE payload_ref='head'").get()).toEqual({ available_at: "2026-08-02T00:00:07.000Z" });
    nowMs += 5_000; expect(await queue.runOnce()).toBe("processed");
    expect(db.prepare("SELECT available_at FROM printer_operations WHERE payload_ref='head'").get()).toEqual({ available_at: "2026-08-02T00:00:22.000Z" });
    nowMs += 15_000; expect(await queue.runOnce()).toBe("processed");
    expect(getPrintJob(db, "head")).toMatchObject({ state: "failed", deliveryCertainty: "not_sent" });
    expect(await queue.runOnce()).toBe("processed");
    expect(calls).toEqual(["head", "head", "head", "head", "tail"]);
    expect(db.prepare("SELECT attempt_no,result FROM print_attempts WHERE job_id='head' ORDER BY attempt_no").all()).toEqual([
      { attempt_no: 1, result: "retry_wait" }, { attempt_no: 2, result: "retry_wait" }, { attempt_no: 3, result: "retry_wait" }, { attempt_no: 4, result: "failed" },
    ]);
  });

  it("デバイスを開けるようになったら先頭を一度だけ送信してから後続へ進む", async () => {
    const db = database();
    enqueueRaw(db, "head"); enqueueRaw(db, "tail");
    const transport = new FakeTransport();
    vi.spyOn(transport, "send").mockRejectedValueOnce(new TransportSendError("デバイスを開けません", 0, true));
    const getStatus = vi.spyOn(transport, "getStatus");
    const app = buildPrinterHost({ transport, statusPollIntervalMs: 60_000 });
    let nowMs = Date.parse("2026-08-02T00:00:00.000Z");
    const queue = new PersistentPrintQueue(db, { accept: async (job) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/print-jobs", payload: job });
      if (response.statusCode === 409) throw new PrinterHostFailure(response.json().failure);
      expect(response.statusCode).toBe(201);
      return response.json<PrinterDispatchResult>();
    } }, () => new Date(nowMs));
    try {
      expect(await queue.runOnce()).toBe("processed");
      expect(getPrintJob(db, "head")).toMatchObject({ state: "retry_wait", deliveryCertainty: "not_sent" });
      expect(await queue.runOnce()).toBe("blocked");
      expect(getPrintJob(db, "tail")?.state).toBe("pending");
      expect(transport.sent).toHaveLength(0);

      const statusReadsBeforeRetry = getStatus.mock.calls.length;
      nowMs += 2_000;
      expect(await queue.runOnce()).toBe("processed");
      expect(getPrintJob(db, "head")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(getStatus).toHaveBeenCalledTimes(statusReadsBeforeRetry + 1);
      expect(transport.sent.map((bytes) => Buffer.from(bytes).toString())).toEqual(["payload:head"]);

      expect(await queue.runOnce()).toBe("processed");
      expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(await queue.runOnce()).toBe("idle");
      expect(transport.sent.map((bytes) => Buffer.from(bytes).toString())).toEqual(["payload:head", "payload:tail"]);
    } finally {
      await queue.stop();
      await app.close();
    }
  });

  it("short write・timeout・host crashはunknownとして失敗し、自動再送しない", async () => {
    for (const [jobId, thrown, acceptedBytes, errorCode] of [
      ["short", failure({ code: "SHORT_WRITE", acceptedBytes: 3, notSentProven: false }), 3, "SHORT_WRITE"],
      ["offline-unknown", failure({ code: "PRINTER_OFFLINE", notSentProven: false, deviceFault: true }), 0, "PRINTER_OFFLINE"],
      ["timeout", failure({ code: "TIMEOUT", acceptedBytes: 0, notSentProven: false }), 0, "TIMEOUT"],
      ["crash", new Error("connection reset"), 0, "PRINTER_HOST_RESULT_UNKNOWN"],
    ] as const) {
      const db = database(); enqueueRaw(db, jobId);
      let calls = 0;
      const host = { accept: async () => { calls += 1; throw thrown; } };
      const queue = new PersistentPrintQueue(db, host); queues.push(queue);
      expect(await queue.runOnce()).toBe("processed");
      expect(await queue.runOnce()).toBe("idle");
      await queue.stop();
      const restarted = new PersistentPrintQueue(db, host); queues.push(restarted);
      expect(await restarted.runOnce()).toBe("idle");
      expect(calls).toBe(1);
      expect(getPrintJob(db, jobId)).toMatchObject({ state: "failed", deliveryCertainty: "unknown" });
      expect(db.prepare("SELECT result,accepted_bytes,error_code FROM print_attempts WHERE job_id=?").get(jobId))
        .toEqual({ result: "unknown", accepted_bytes: acceptedBytes, error_code: errorCode });
    }
  });

  it("部分送信の結果保存を再試行し、先頭を再送せず後続へ進む (F-117)", async ({ onTestFinished }) => {
    const db = database(); enqueueRaw(db, "head"); enqueueRaw(db, "tail");
    db.exec(`CREATE TRIGGER fail_partial_result BEFORE UPDATE OF accepted_bytes ON print_attempts
      WHEN NEW.accepted_bytes=2 BEGIN SELECT RAISE(ABORT, '送信結果の記録障害'); END`);
    const order: string[] = [];
    const queue = new PersistentPrintQueue(db, { accept: async (job) => {
      order.push(job.jobId);
      if (job.jobId === "head") throw failure({ code: "SHORT_WRITE", acceptedBytes: 2, notSentProven: false });
      return accepted(job);
    } }); queues.push(queue);
    const attempt = () => db.prepare("SELECT accepted_bytes, result FROM print_attempts WHERE job_id='head'").get();
    const app = Fastify();
    onTestFinished(() => app.close());
    registerPrintingRoutes(app, { database: db, queue });
    const status = async () => (await app.inject({ method: "GET", url: "/api/v1/printer/status" })).json().queue;

    queue.trigger();
    await queue.waitForIdle();
    expect(await status()).toMatchObject({ blocked: true, blockReason: "result_save_pending", jobId: "head", waitingJobs: 2 });
    expect(getPrintJob(db, "head")?.state).toBe("sending");
    expect(getPrintJob(db, "tail")?.state).toBe("pending");
    expect(attempt()).toEqual({ accepted_bytes: null, result: null });
    expect((await app.inject({ method: "POST", url: "/api/v1/printer/resume", payload: { actorId: "manager-1" } })).statusCode).toBe(409);

    db.exec("DROP TRIGGER fail_partial_result");
    await vi.waitFor(() => expect(getPrintJob(db, "tail")?.state).toBe("completed"), { timeout: 2_000 });
    expect(attempt()).toEqual({ accepted_bytes: 2, result: "unknown" });
    expect(getPrintJob(db, "head")).toMatchObject({ state: "failed", deliveryCertainty: "unknown" });
    expect(order).toEqual(["head", "tail"]);
    expect(await status()).toMatchObject({ blocked: false, waitingJobs: 0 });
  });

  it("device faultでheadを止め、責任者の再開操作後に同じjobを送る", async () => {
    const db = database(); enqueueRaw(db, "paper-out"); enqueueRaw(db, "later");
    let first = true; const order: string[] = [];
    const getStatus = vi.fn(() => new FakeTransport().getStatus());
    const queue = new PersistentPrintQueue(db, { getStatus, accept: async (job) => {
      if (first) { first = false; throw failure({ code: "PAPER_OUT", message: "用紙切れ", deviceFault: true }); }
      order.push(job.jobId); return accepted(job);
    } }); queues.push(queue);
    expect(await queue.runOnce()).toBe("processed");
    expect(await queue.runOnce()).toBe("blocked");
    expect(queue.resumeDeviceFault("manager-1")).toBe(true);
    await queue.waitForIdle();
    expect(order).toEqual(["paper-out", "later"]);
    expect(getStatus).not.toHaveBeenCalled();
    expect(db.prepare("SELECT action,detail_json FROM audit_log WHERE action='printer_resume'").get()).toMatchObject({ action: "printer_resume" });
  });

  describe("接続待ち (F-109)", () => {
    it("Linux RAWのデバイスが戻り、状態を確認できたら先頭から一度ずつ送る (F-170)", async () => {
      const { LinuxRawTransport } = await vi.importActual<{
        LinuxRawTransport: new (path: string, statusProbe: undefined, onWrite: undefined, timeoutMs: number) => PrinterTransport;
      }>("../../printer-host/src/linux-raw-transport.js");
      const db = database();
      enqueueRaw(db, "head"); enqueueRaw(db, "tail");
      const dir = await mkdtemp(join(tmpdir(), "event-pos-printer-"));
      const devicePath = join(dir, "lp0");
      const start = Date.parse("2026-08-02T00:00:00.000Z");
      const realNow = Date.now;
      let elapsedMs = 0;
      const hostClock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsedMs);
      const app = buildPrinterHost({ transport: new LinuxRawTransport(devicePath, undefined, undefined, 10) });
      const acceptedJobs: string[] = [];
      const accept = vi.fn(async (job: PrintJob) => {
        const response = await app.inject({ method: "POST", url: "/api/v1/print-jobs", payload: job });
        if (response.statusCode === 409) throw new PrinterHostFailure(response.json().failure);
        expect(response.statusCode).toBe(201);
        const result = response.json<PrinterDispatchResult>();
        acceptedJobs.push(result.jobId);
        return result;
      });
      const getStatus = vi.fn(async () => {
        const response = await app.inject("/api/v1/printer/status");
        expect(response.statusCode).toBe(200);
        return response.json<{ observation: PrinterStatusObservation }>().observation;
      });
      const queue = new PersistentPrintQueue(db, { accept, getStatus }, () => new Date(start + elapsedMs));
      try {
        await queue.runOnce();
        // 旧方式の再試行時刻と接続待ちの確認時刻を進め、22秒を越える。
        for (const time of [2_000, 5_000, 7_000, 10_000, 15_000, 20_000, 22_000, 25_000]) {
          elapsedMs = time;
          await queue.runOnce();
        }
        expect(getPrintJob(db, "head")).toMatchObject({ state: "retry_wait", deliveryCertainty: "not_sent" });
        expect(queue.getStatus()).toMatchObject({ blockReason: "device_offline", jobId: "head", waitingJobs: 2 });
        expect(getStatus).toHaveBeenCalledTimes(5);
        expect(accept).toHaveBeenCalledTimes(1);
        expect(acceptedJobs).toEqual([]);
        expect(db.prepare("SELECT job_id, accepted_bytes, error_code FROM print_attempts").all()).toEqual([
          { job_id: "head", accepted_bytes: 0, error_code: "PRINTER_OFFLINE" },
        ]);

        await writeFile(devicePath, Buffer.alloc(0));
        elapsedMs = 30_000;
        expect(await queue.runOnce()).toBe("blocked");
        expect(accept).toHaveBeenCalledTimes(1);

        // 状態APIと先頭ジョブの再要求で、DLE EOTの4応答を2回読む。
        await writeFile(devicePath, Buffer.alloc(32));
        elapsedMs = 40_000;
        expect(await queue.runOnce()).toBe("processed");
        expect(acceptedJobs).toEqual(["head"]);
        expect(await queue.runOnce()).toBe("processed");
        expect(await queue.runOnce()).toBe("idle");
        expect(acceptedJobs).toEqual(["head", "tail"]);
        expect(accept.mock.calls.map(([job]) => job.jobId)).toEqual(["head", "head", "tail"]);
        for (const jobId of ["head", "tail"]) {
          expect(getPrintJob(db, jobId)).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
        }
      } finally {
        await queue.stop();
        await app.close();
        hostClock.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    });

    async function waitForConnection() {
      const db = database();
      enqueueRaw(db, "head"); enqueueRaw(db, "tail");
      const ready = await new FakeTransport().getStatus();
      const getStatus = vi.fn().mockResolvedValue(ready);
      const accept = vi.fn(async (job: PrintJob) => accepted(job))
        .mockRejectedValueOnce(failure({ code: "PRINTER_OFFLINE", deviceFault: true }));
      let now = Date.parse("2026-08-02T00:00:00.000Z");
      const queue = new PersistentPrintQueue(db, { accept, getStatus }, () => new Date(now));
      queues.push(queue);
      expect(await queue.runOnce()).toBe("processed");
      return {
        db, queue, ready, getStatus, accept,
        advance: (ms: number) => { now += ms; },
        operation: () => db.prepare("SELECT block_reason, available_at, attempt_count FROM printer_operations WHERE payload_ref='head'").get(),
      };
    }

    it("5秒後に送信可能なら先頭から順に印刷し、自動再開を一度だけ記録する", async () => {
      const { db, queue, getStatus, accept, advance, operation } = await waitForConnection();
      expect(getPrintQueueStatus(db)).toMatchObject({ blocked: true, blockReason: "device_offline", jobId: "head", waitingJobs: 2 });
      expect(getPrintJob(db, "head")).toMatchObject({ state: "retry_wait", deliveryCertainty: "not_sent" });
      expect(operation()).toEqual({ block_reason: "device_offline", available_at: "2026-08-02T00:00:05.000Z", attempt_count: 1 });
      advance(4_999);
      expect(await queue.runOnce()).toBe("blocked");
      expect(accept).toHaveBeenCalledTimes(1);
      expect(getStatus).not.toHaveBeenCalled();
      advance(1);
      expect(await queue.runOnce()).toBe("processed");
      expect(await queue.runOnce()).toBe("processed");
      expect(await queue.runOnce()).toBe("idle");
      expect(accept.mock.calls.map(([job]) => job.jobId)).toEqual(["head", "head", "tail"]);
      expect(operation()).toMatchObject({ block_reason: null, attempt_count: 2 });
      expect(db.prepare("SELECT entity_type, detail_json FROM audit_log WHERE action='printer_auto_resume'").all()).toEqual([
        { entity_type: "printer_operation", detail_json: JSON.stringify({ actorId: "system", reason: "printer_offline_recovered" }) },
      ]);
    });

    it("オフラインや状態取得の失敗が続く間は、送信せずに次の確認を待つ", async () => {
      const { queue, ready, getStatus, accept, advance, operation } = await waitForConnection();
      getStatus.mockResolvedValueOnce({ ...ready, reachable: { support: "supported", value: false } });
      getStatus.mockRejectedValueOnce(new Error("状態取得に失敗しました"));
      advance(5_000);
      expect(await queue.runOnce()).toBe("blocked");
      expect(operation()).toEqual({ block_reason: "device_offline", available_at: "2026-08-02T00:00:10.000Z", attempt_count: 1 });
      advance(5_000);
      expect(await queue.runOnce()).toBe("blocked");
      expect(operation()).toEqual({ block_reason: "device_offline", available_at: "2026-08-02T00:00:15.000Z", attempt_count: 1 });
      expect(accept).toHaveBeenCalledTimes(1);
    });

    it("接続待ち中に用紙切れを検知したら、責任者の再開を待つ", async () => {
      const { db, queue, ready, getStatus, accept, advance } = await waitForConnection();
      getStatus.mockResolvedValueOnce({ ...ready, paper: { support: "supported", value: "empty" } });
      advance(5_000);
      expect(await queue.runOnce()).toBe("blocked");
      expect(getPrintQueueStatus(db)).toMatchObject({ blockReason: "device_fault", errorMessage: "用紙切れのため送信できません" });
      advance(5_000);
      expect(await queue.runOnce()).toBe("blocked");
      expect(getStatus).toHaveBeenCalledTimes(1);
      expect(accept).toHaveBeenCalledTimes(1);
      expect(queue.resumeDeviceFault("manager-1")).toBe(true);
      await queue.waitForIdle();
      expect(getPrintJob(db, "head")).toMatchObject({ state: "completed" });
    });

    it("再起動後も接続待ちが残り、接続されれば自動で先頭から送る（起動時未接続）", async () => {
      const db = database();
      enqueueRaw(db, "head"); enqueueRaw(db, "tail");
      const ready = await new FakeTransport().getStatus();
      const getStatus = vi.fn().mockResolvedValue(ready);
      const accept = vi.fn(async (job: PrintJob) => accepted(job))
        .mockRejectedValueOnce(failure({ code: "PRINTER_OFFLINE", deviceFault: true }));
      let now = Date.parse("2026-08-02T00:00:00.000Z");
      const first = new PersistentPrintQueue(db, { accept, getStatus }, () => new Date(now));
      expect(await first.runOnce()).toBe("processed");
      expect(getPrintQueueStatus(db)).toMatchObject({ blocked: true, blockReason: "device_offline" });
      await first.stop();

      // サーバー再起動に相当する新しいキューでも、接続待ちのままでは送信しない。
      const restarted = new PersistentPrintQueue(db, { accept, getStatus }, () => new Date(now));
      queues.push(restarted);
      expect(await restarted.runOnce()).toBe("blocked");
      expect(accept).toHaveBeenCalledTimes(1);

      now += 5_000;
      expect(await restarted.runOnce()).toBe("processed");
      expect(await restarted.runOnce()).toBe("processed");
      expect(accept.mock.calls.map(([job]) => job.jobId)).toEqual(["head", "head", "tail"]);
      expect(getPrintJob(db, "head")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='printer_auto_resume'").get()).toEqual({ count: 1 });
    });

    it("状態確認中に手動で再開しても、解除も送信も重複しない", async () => {
      const { db, queue, ready, getStatus, accept, advance } = await waitForConnection();
      advance(5_000);
      getStatus.mockImplementationOnce(async () => {
        await Promise.resolve();
        expect(queue.resumeDeviceFault("manager-1")).toBe(true);
        return ready;
      });
      queue.trigger();
      await queue.waitForIdle();
      expect(accept.mock.calls.map(([job]) => job.jobId)).toEqual(["head", "head", "tail"]);
      expect(db.prepare("SELECT action FROM audit_log WHERE entity_type='printer_operation'").all()).toEqual([{ action: "printer_resume" }]);
    });

    it.each(["ready", "paper_out", "cover_open", "offline"] as const)("接続確認中に取り消すと、応答が %s でも後続だけを送る（F-133）", async (status) => {
      const { db, queue, ready, getStatus, accept, advance, operation } = await waitForConnection();
      const app = Fastify();
      registerPrintingRoutes(app, { database: db, queue });
      let startProbe!: () => void;
      let finishProbe!: (observation: typeof ready) => void;
      const probeStarted = new Promise<void>((resolve) => { startProbe = resolve; });
      const probeResult = new Promise<typeof ready>((resolve) => { finishProbe = resolve; });
      getStatus.mockImplementationOnce(() => {
        startProbe();
        return probeResult;
      });
      const observations: Record<typeof status, typeof ready> = {
        ready,
        paper_out: { ...ready, paper: { support: "supported", value: "empty" } },
        cover_open: { ...ready, coverOpen: { support: "supported", value: true } },
        offline: { ...ready, reachable: { support: "supported", value: false } },
      };
      advance(5_000);
      queue.trigger();
      try {
        await probeStarted;
        const response = await app.inject({ method: "POST", url: "/api/v1/print-jobs/head/cancel" });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ state: "canceled", deliveryCertainty: "not_sent" });
        const canceledOperation = operation();
        finishProbe(observations[status]);
        await queue.waitForIdle();

        expect(getPrintJob(db, "head")).toEqual(response.json());
        expect(db.prepare("SELECT state FROM printer_operations WHERE payload_ref='head'").get()).toEqual({ state: "canceled" });
        expect(operation()).toEqual(canceledOperation);
        expect(accept.mock.calls.map(([job]) => job.jobId)).toEqual(["head", "tail"]);
        expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
        expect(db.prepare("SELECT action FROM audit_log WHERE action='printer_auto_resume'").all()).toEqual([]);
      } finally {
        finishProbe(ready);
        await app.close();
      }
    });
  });

  it("送信開始の記録に失敗すると未送信で停止し、責任者の再開後に先頭から送る", async () => {
    const db = database(); enqueueRaw(db, "head"); enqueueRaw(db, "tail");
    db.exec(`CREATE TRIGGER fail_dispatch_start BEFORE UPDATE OF phase ON print_attempts
      WHEN NEW.phase = 'dispatch_started'
      BEGIN SELECT RAISE(ABORT, '送信開始の記録障害'); END`);
    const order: string[] = [];
    const queue = new PersistentPrintQueue(db, { accept: async (job) => {
      order.push(job.jobId); return accepted(job);
    } }); queues.push(queue);

    queue.trigger();
    await queue.waitForIdle();
    expect(order).toEqual([]);
    expect(getPrintQueueStatus(db)).toEqual({
      blocked: true, blockReason: "device_fault", jobId: "head",
      errorMessage: "印刷送信前の処理に失敗しました", waitingJobs: 2,
    });
    expect(getPrintJob(db, "head")).toMatchObject({ state: "retry_wait", deliveryCertainty: "not_sent" });
    expect(getPrintJob(db, "tail")).toMatchObject({ state: "pending" });
    expect(db.prepare("SELECT phase,ended_at,result,accepted_bytes,error_message FROM print_attempts WHERE job_id='head' AND attempt_no=1").get())
      .toEqual({ phase: "prepared", ended_at: expect.any(String), result: "device_fault", accepted_bytes: 0, error_message: "印刷送信前の処理に失敗しました" });

    db.exec("DROP TRIGGER fail_dispatch_start");
    queue.trigger();
    await queue.waitForIdle();
    expect(order).toEqual([]);
    expect(queue.resumeDeviceFault("manager-1")).toBe(true);
    await queue.waitForIdle();
    expect(order).toEqual(["head", "tail"]);
    expect(getPrintJob(db, "head")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
    expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
    expect(getPrintQueueStatus(db)).toMatchObject({ blocked: false, waitingJobs: 0 });
  });

  it("device faultは4回目以降もFIFO headを解除せず、責任者resumeまで待機する", async () => {
    const db = database(); enqueueRaw(db, "blocked"); enqueueRaw(db, "later");
    const queue = new PersistentPrintQueue(db, { accept: async () => { throw failure({ code: "PAPER_OUT", deviceFault: true }); } }); queues.push(queue);
    expect(await queue.runOnce()).toBe("processed");
    expect(await queue.runOnce()).toBe("blocked");
    for (let index = 0; index < 3; index += 1) {
      expect(queue.resumeDeviceFault("manager-1")).toBe(true);
      await queue.waitForIdle();
      expect(await queue.runOnce()).toBe("blocked");
    }
    expect(getPrintJob(db, "blocked")).toMatchObject({ state: "retry_wait", deliveryCertainty: "not_sent" });
    expect(db.prepare("SELECT state,block_reason FROM printer_operations WHERE payload_ref='blocked'").get()).toEqual({ state: "retry_wait", block_reason: "device_fault" });
    expect(db.prepare("SELECT state FROM printer_operations WHERE payload_ref='later'").get()).toEqual({ state: "pending" });
  });

  it("prepared中断は未送信に戻し、受理結果の記録がないdispatch_started中断はunknownにする", async () => {
    const pending = { state: "pending", certainty: "not_sent", result: "recovered_before_dispatch" };
    const unknown = { state: "failed", certainty: "unknown", result: "unknown" };
    for (const [phase, recordedFullLength, expected] of [
      ["prepared", false, pending],
      ["dispatch_started", false, unknown],
      ["dispatch_started", true, unknown],
    ] as const) {
      const db = database(); const job = enqueueRaw(db, "interrupted"); const now = "2026-08-02T00:00:00.000Z";
      db.prepare("UPDATE printer_operations SET state='sending',attempt_count=1 WHERE payload_ref=?").run(job.jobId);
      db.prepare("UPDATE print_jobs SET state='sending' WHERE job_id=?").run(job.jobId);
      const acceptedBytes = recordedFullLength ? job.expectedBytesLength! : null;
      db.prepare("INSERT INTO print_attempts (attempt_id,job_id,attempt_no,phase,started_at,compiler_bytes_sha256,accepted_bytes) VALUES (?,?,?,?,?,?,?)")
        .run("attempt-interrupted", job.jobId, 1, phase, now, job.bytesSha256!, acceptedBytes);
      const queue = new PersistentPrintQueue(db, { accept: async (value) => accepted(value) }, () => new Date(now)); queues.push(queue);
      expect(getPrintJob(db, job.jobId)).toMatchObject({ state: expected.state, deliveryCertainty: expected.certainty });
      expect(db.prepare("SELECT result,accepted_bytes FROM print_attempts WHERE job_id=?").get(job.jobId))
        .toEqual({ result: expected.result, accepted_bytes: acceptedBytes });
    }
  });

  it("完了保存に失敗しても再起動後のジャーナルは受理済みになり、後続だけを送る（F-154）", async ({ onTestFinished }) => {
    const db = openDatabase();
    const app = buildApp({ database: db });
    onTestFinished(() => app.close());
    const eventId = "print-restart-test";
    const businessDate = "2026-12-04";
    const registerId = "register-1";
    const productCode = "00000001";
    const catalog = await app.inject({
      method: "PUT", url: `/api/v1/events/${eventId}/catalog`,
      payload: {
        eventId, quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "試験管理者", role: "admin" }],
        products: [{ productCode, name: "試験商品", priceInclTax: 110, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" }],
      },
    });
    expect(catalog.statusCode).toBe(200);
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const draft = await app.inject({ method: "POST", url: `/api/v1/registers/${registerId}/sale-drafts`, payload: { eventId, businessDate, staffId: "001", terminalId: registerId } });
    const draftUrl = `/api/v1/sale-drafts/${draft.json().draftId}`;
    const lined = await app.inject({ method: "POST", url: `${draftUrl}/lines`, headers: { "if-match": String(draft.json().version) }, payload: { productCode } });
    const paid = await app.inject({ method: "POST", url: `${draftUrl}/payments`, headers: { "if-match": String(lined.json().version) }, payload: { kind: "cash", tenderedYen: 110 } });
    const finalized = await app.inject({ method: "POST", url: `${draftUrl}/finalize`, headers: { "idempotency-key": "print-restart-sale" }, payload: { version: paid.json().version } });
    expect(finalized.statusCode).toBe(201);
    const { printJobId, transactionId } = finalized.json<{ printJobId: string; transactionId: string }>();
    enqueueRaw(db, "tail");

    db.exec(`CREATE TRIGGER fail_receipt_completion BEFORE UPDATE OF state ON print_jobs
      WHEN NEW.document_type='receipt' AND NEW.state='completed'
      BEGIN SELECT RAISE(ABORT, '試験用の完了保存失敗'); END`);
    const accept = vi.fn(async (job: PrintJob): Promise<PrinterDispatchResult> => ({
      ...accepted(job), completionEvidence: "device_postcheck_ok", transportEvidence: { adapter: "test" },
    }));
    const queue = new PersistentPrintQueue(db, { accept }); queues.push(queue);
    queue.trigger();
    await queue.waitForIdle();
    expect(queue.getStatus()).toMatchObject({ blockReason: "result_save_pending", jobId: printJobId });
    expect(accept.mock.calls.filter(([job]) => job.jobId === printJobId)).toHaveLength(1);
    const readAttempt = () => db.prepare("SELECT phase,result,accepted_bytes,ended_at,error_code,transport_evidence_json FROM print_attempts WHERE job_id=?").get(printJobId);
    const before = readAttempt();
    expect(before).toEqual({
      phase: "transport_accepted", result: "transport_accepted",
      accepted_bytes: getPrintJob(db, printJobId)?.expectedBytesLength, ended_at: null, error_code: null,
      transport_evidence_json: '{"adapter":"test"}',
    });
    await queue.stop();
    db.exec("DROP TRIGGER fail_receipt_completion");

    const acceptAfterRestart = vi.fn(async (job: PrintJob) => accepted(job));
    const restarted = new PersistentPrintQueue(db, { accept: acceptAfterRestart }); queues.push(restarted);
    expect(readAttempt()).toEqual({ ...before, ended_at: expect.any(String) });
    expect(getPrintJob(db, printJobId)).toMatchObject({ completionEvidence: "transport_accepted" });
    expect(db.prepare("SELECT state FROM printer_operations WHERE payload_ref=?").get(printJobId)).toEqual({ state: "completed" });
    const journal = await app.inject({ method: "GET", url: `/api/v1/transactions/${transactionId}/journal` });
    expect(journal.statusCode).toBe(200);
    expect(journal.json().printJobs).toContainEqual(expect.objectContaining({
      jobId: printJobId, state: "completed", deliveryCertainty: "accepted", errorMessage: null,
    }));
    expect(await restarted.runOnce()).toBe("processed");
    expect(await restarted.runOnce()).toBe("idle");
    expect(acceptAfterRestart.mock.calls.map(([job]) => job.jobId)).toEqual(["tail"]);
    expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
  });

  it("状態不明（STATUS_UNKNOWN）はキューを止めず、状態が読めるようになれば自動で送る（F-057）", async () => {
    const db = database();
    enqueueRaw(db, "head"); enqueueRaw(db, "tail");
    const transport = new FakeTransport();
    let statusName: "unknown" | "ready" = "unknown";
    const baseStatus = transport.getStatus.bind(transport);
    transport.getStatus = async () => statusName === "unknown"
      ? { observedAt: new Date().toISOString(), reachable: { support: "unknown", reason: "状態取得不能" }, online: { support: "unknown", reason: "状態取得不能" }, coverOpen: { support: "unknown", reason: "状態取得不能" }, drawerOpen: { support: "unknown", reason: "状態取得不能" }, paper: { support: "unknown", reason: "状態取得不能" }, error: { support: "unknown", reason: "状態取得不能" }, raw: null }
      : baseStatus();
    const app = buildPrinterHost({ transport, statusPollIntervalMs: 60_000 });
    let nowMs = Date.parse("2026-08-02T00:00:00.000Z");
    const queue = new PersistentPrintQueue(db, { accept: async (job) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/print-jobs", payload: job });
      if (response.statusCode === 409) throw new PrinterHostFailure(response.json().failure);
      expect(response.statusCode).toBe(201);
      return response.json<PrinterDispatchResult>();
    } }, () => new Date(nowMs)); queues.push(queue);
    try {
      expect(getPrintQueueStatus(db)).toMatchObject({ blocked: false, waitingJobs: 2 });
      expect(await queue.runOnce()).toBe("processed");
      // STATUS_UNKNOWN は retry_wait になるが、device_fault のブロックにはならない。
      expect(getPrintJob(db, "head")).toMatchObject({ state: "retry_wait", deliveryCertainty: "not_sent" });
      expect(db.prepare("SELECT block_reason FROM printer_operations WHERE payload_ref='head'").get()).toEqual({ block_reason: null });
      expect(db.prepare("SELECT error_code FROM print_attempts WHERE job_id='head'").get()).toEqual({ error_code: "STATUS_UNKNOWN" });
      expect(getPrintQueueStatus(db)).toMatchObject({ blocked: false });
      expect(await queue.runOnce()).toBe("blocked");
      expect(transport.sent).toHaveLength(0);

      statusName = "ready";
      nowMs += 2_000;
      expect(await queue.runOnce()).toBe("processed");
      expect(getPrintJob(db, "head")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(await queue.runOnce()).toBe("processed");
      expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(transport.sent.map((bytes) => Buffer.from(bytes).toString())).toEqual(["payload:head", "payload:tail"]);
    } finally {
      await app.close();
    }
  });

  it("実測異常（用紙切れ）は従来どおりブロックし、状態表示と責任者再開で流れる（F-057）", async () => {
    const db = database();
    enqueueRaw(db, "head"); enqueueRaw(db, "tail");
    const transport = new FakeTransport();
    let paperOut = true;
    const baseStatus = transport.getStatus.bind(transport);
    transport.getStatus = async () => {
      const status = await baseStatus();
      return paperOut ? { ...status, paper: { support: "supported", value: "empty" } as const } : status;
    };
    const app = buildPrinterHost({ transport, statusPollIntervalMs: 60_000 });
    const queue = new PersistentPrintQueue(db, { accept: async (job) => {
      const response = await app.inject({ method: "POST", url: "/api/v1/print-jobs", payload: job });
      if (response.statusCode === 409) throw new PrinterHostFailure(response.json().failure);
      expect(response.statusCode).toBe(201);
      return response.json<PrinterDispatchResult>();
    } }); queues.push(queue);
    try {
      expect(await queue.runOnce()).toBe("processed");
      expect(await queue.runOnce()).toBe("blocked");
      // 画面表示用の状態には、停止とその理由（先頭ジョブの失敗メッセージ）が入る。
      expect(getPrintQueueStatus(db)).toEqual({ blocked: true, blockReason: "device_fault", jobId: "head", errorMessage: "用紙切れのため送信できません", waitingJobs: 2 });
      expect(transport.sent).toHaveLength(0);

      paperOut = false;
      expect(await queue.runOnce()).toBe("blocked");
      expect(queue.resumeDeviceFault("manager-1")).toBe(true);
      await queue.waitForIdle();
      expect(getPrintJob(db, "head")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(getPrintJob(db, "tail")).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
      expect(getPrintQueueStatus(db)).toMatchObject({ blocked: false, waitingJobs: 0 });
      expect(transport.sent.map((bytes) => Buffer.from(bytes).toString())).toEqual(["payload:head", "payload:tail"]);
    } finally {
      await app.close();
    }
  });
});
