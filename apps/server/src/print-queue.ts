import { printerDispatchReadiness, type PrinterDispatchFailure, type PrinterDispatchResult, type PrinterStatusObservation, type PrintJob } from "@event-pos/contracts";
import { bytesSha256 } from "@event-pos/escpos";
import { uuidV7 } from "./checkout-store.js";
import { getPrintJob, type PosDatabase } from "./db.js";

export type PrinterHost = { accept(job: PrintJob): Promise<PrinterDispatchResult>; getStatus?(): Promise<PrinterStatusObservation> };

export class PrinterHostFailure extends Error {
  constructor(public readonly failure: PrinterDispatchFailure) { super(failure.message); }
}

export type QueueRunResult = "idle" | "blocked" | "processed";
type Clock = () => Date;
const DEVICE_OFFLINE_RECHECK_MS = 5_000;

function transaction(db: PosDatabase, work: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try { work(); db.exec("COMMIT"); } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
}

function headOperation(db: PosDatabase): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM printer_operations WHERE printer_id='receipt-1' AND state IN ('pending','sending','retry_wait') ORDER BY sequence LIMIT 1").get() as Record<string, unknown> | undefined;
}

export type PrintQueueStatus = { blocked: boolean; blockReason: string | null; jobId: string | null; errorMessage: string | null; waitingJobs: number };

// キューの停止中や接続待ちには、先頭ジョブの失敗理由も返す。
export function getPrintQueueStatus(db: PosDatabase): PrintQueueStatus {
  const waitingJobs = Number((db.prepare("SELECT COUNT(*) AS count FROM printer_operations WHERE printer_id='receipt-1' AND state IN ('pending','sending','retry_wait')").get() as { count: number }).count);
  const head = headOperation(db);
  if (!head || (head.block_reason !== "device_fault" && head.block_reason !== "device_offline")) return { blocked: false, blockReason: null, jobId: null, errorMessage: null, waitingJobs };
  const job = getPrintJob(db, String(head.payload_ref));
  return { blocked: true, blockReason: head.block_reason, jobId: String(head.payload_ref), errorMessage: job?.errorMessage ?? null, waitingJobs };
}

function updateAttempt(db: PosDatabase, jobId: string, attemptNo: number, values: { phase?: string; endedAt?: string; adapterHash?: string; writeHash?: string; acceptedBytes?: number; result?: string; errorCode?: string; errorMessage?: string; transportEvidence?: unknown; statusObservation?: unknown }): void {
  db.prepare(`UPDATE print_attempts SET phase=COALESCE(?,phase),ended_at=COALESCE(?,ended_at),adapter_bytes_sha256=COALESCE(?,adapter_bytes_sha256),write_bytes_sha256=COALESCE(?,write_bytes_sha256),accepted_bytes=COALESCE(?,accepted_bytes),result=COALESCE(?,result),error_code=COALESCE(?,error_code),error_message=COALESCE(?,error_message),transport_evidence_json=COALESCE(?,transport_evidence_json),status_snapshot_json=COALESCE(?,status_snapshot_json) WHERE job_id=? AND attempt_no=?`)
    .run(values.phase ?? null, values.endedAt ?? null, values.adapterHash ?? null, values.writeHash ?? null, values.acceptedBytes ?? null, values.result ?? null, values.errorCode ?? null, values.errorMessage ?? null, values.transportEvidence === undefined ? null : JSON.stringify(values.transportEvidence), values.statusObservation === undefined ? null : JSON.stringify(values.statusObservation), jobId, attemptNo);
}

export function recoverInterruptedPrintAttempts(db: PosDatabase, now = new Date().toISOString()): void {
  transaction(db, () => {
    const rows = db.prepare(`SELECT o.operation_id,o.payload_ref,a.attempt_no,a.phase,a.result FROM printer_operations o LEFT JOIN print_attempts a ON a.job_id=o.payload_ref AND a.attempt_no=(SELECT MAX(x.attempt_no) FROM print_attempts x WHERE x.job_id=o.payload_ref) WHERE o.state='sending'`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const safe = row.phase === "prepared" || row.phase === null;
      if (row.result === "transport_accepted") {
        updateAttempt(db, String(row.payload_ref), Number(row.attempt_no), { endedAt: now });
        db.prepare("UPDATE printer_operations SET state='completed',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE operation_id=?").run(now, String(row.operation_id));
        db.prepare("UPDATE print_jobs SET state='completed',delivery_certainty='accepted',completion_evidence='transport_accepted',updated_at=?,error_message=NULL WHERE job_id=?").run(now, String(row.payload_ref));
      } else if (safe) {
        db.prepare("UPDATE printer_operations SET state='pending',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE operation_id=?").run(now, String(row.operation_id));
        db.prepare("UPDATE print_jobs SET state='pending',delivery_certainty='not_sent',updated_at=?,error_message=NULL WHERE job_id=?").run(now, String(row.payload_ref));
        if (row.attempt_no) updateAttempt(db, String(row.payload_ref), Number(row.attempt_no), { endedAt: now, result: "recovered_before_dispatch" });
      } else {
        db.prepare("UPDATE printer_operations SET state='failed',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE operation_id=?").run(now, String(row.operation_id));
        db.prepare("UPDATE print_jobs SET state='failed',delivery_certainty='unknown',updated_at=?,error_message='dispatch_started後にprocessが終了しました' WHERE job_id=?").run(now, String(row.payload_ref));
        if (row.attempt_no) updateAttempt(db, String(row.payload_ref), Number(row.attempt_no), { endedAt: now, result: "unknown", errorCode: "PROCESS_CRASH_AFTER_DISPATCH", errorMessage: "dispatch_started後にprocessが終了しました" });
      }
    }
  });
}

export class PersistentPrintQueue {
  private running: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private pendingResult: { jobId: string; attemptNo: number; save: () => void } | undefined;

  constructor(private readonly db: PosDatabase, private readonly host: PrinterHost, private readonly clock: Clock = () => new Date()) {
    recoverInterruptedPrintAttempts(db, clock().toISOString());
  }

  async stop(): Promise<void> { this.stopped = true; if (this.timer) clearTimeout(this.timer); await this.running; }

  trigger(): void {
    if (this.stopped || this.running) return;
    this.running = this.drain().catch((error) => { console.error("印刷キューの処理に失敗しました", error); }).finally(() => { this.running = undefined; });
  }

  async waitForIdle(): Promise<void> { await this.running; }

  getStatus(): PrintQueueStatus {
    const status = getPrintQueueStatus(this.db);
    const pending = this.pendingResult;
    if (!pending) return status;
    return { ...status, blocked: true, blockReason: "result_save_pending", jobId: pending.jobId, errorMessage: null };
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      const result = await this.runOnce();
      if (result !== "processed") return;
    }
  }

  private schedule(at: string): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(0, Date.parse(at) - this.clock().getTime());
    this.timer = setTimeout(() => { this.timer = undefined; this.trigger(); }, delay);
    this.timer.unref?.();
  }

  async runOnce(): Promise<QueueRunResult> {
    if (this.pendingResult) return this.savePendingResult();
    const operation = headOperation(this.db); if (!operation) return "idle";
    if (operation.state === "sending") return "blocked";
    if (operation.block_reason === "device_offline") {
      const availableAt = String(operation.available_at);
      if (Date.parse(availableAt) > this.clock().getTime()) {
        this.schedule(availableAt);
        return "blocked";
      }
      if (!this.host.getStatus) return "blocked";
      let observation: PrinterStatusObservation | undefined;
      try { observation = await this.host.getStatus(); } catch {
        // 状態を取得できなければ、次の確認まで接続待ちを続ける。
      }
      const result = this.applyOfflineStatus(operation, observation);
      if (result !== "ready") return result;
    }
    if (operation.block_reason === "device_fault") return "blocked";
    const now = this.clock();
    if (operation.state === "retry_wait" && Date.parse(String(operation.available_at)) > now.getTime()) { this.schedule(String(operation.available_at)); return "blocked"; }
    const job = getPrintJob(this.db, String(operation.payload_ref)); if (!job) throw new Error("print jobが見つかりません");
    const row = this.db.prepare("SELECT escpos_bytes,bytes_sha256,expected_bytes_length FROM print_jobs WHERE job_id=?").get(job.jobId) as { escpos_bytes: Uint8Array | null; bytes_sha256: string | null; expected_bytes_length: number | null };
    let compilerHash = row.bytes_sha256 ?? job.bytesSha256; let payloadLength = row.expected_bytes_length ?? job.expectedBytesLength;
    if (row.escpos_bytes) {
      const storedHash = bytesSha256(row.escpos_bytes);
      if (storedHash !== compilerHash || row.escpos_bytes.length !== payloadLength) return this.failBeforeSend(operation, job, "COMPILER_HASH_MISMATCH", "compiler出力hashが一致しません");
    }
    if (!compilerHash || !Number.isSafeInteger(payloadLength) || payloadLength! < 1) {
      const raw = job.payload as { escposBase64?: unknown };
      if (typeof raw?.escposBase64 !== "string") return this.failBeforeSend(operation, job, "PRINT_PAYLOAD_INVALID", "印刷payloadが不正です");
      const bytes = Uint8Array.from(Buffer.from(raw.escposBase64, "base64")); compilerHash = bytesSha256(bytes); payloadLength = bytes.length;
      this.db.prepare("UPDATE print_jobs SET bytes_sha256=?,expected_bytes_length=? WHERE job_id=?").run(compilerHash, payloadLength, job.jobId);
      job.bytesSha256 = compilerHash; job.expectedBytesLength = payloadLength;
    }
    const attemptNo = Number(operation.attempt_count) + 1; const startedAt = now.toISOString();
    transaction(this.db, () => {
      this.db.prepare("INSERT INTO print_attempts (attempt_id,job_id,attempt_no,phase,started_at,compiler_bytes_sha256) VALUES (?,?,?,'prepared',?,?)").run(uuidV7(), job.jobId, attemptNo, startedAt, compilerHash);
      this.db.prepare("UPDATE printer_operations SET state='sending',attempt_count=?,block_reason=NULL,updated_at=? WHERE operation_id=?").run(attemptNo, startedAt, String(operation.operation_id));
      this.db.prepare("UPDATE print_jobs SET state='sending',delivery_certainty='not_sent',updated_at=?,error_message=NULL WHERE job_id=?").run(startedAt, job.jobId);
    });
    let hostCalled = false;
    let outcome: PrinterDispatchResult | PrinterDispatchFailure;
    try {
      // 取り置き票は描画済みバイトを escpos_bytes 列にだけ持ち、payload には含まない。
      // Host の描画は payload.escposBase64 を必須とするため、送信時に保存済みバイト
      // （直上でハッシュと長さを照合済み）から補う。DB への二重保存はしない。
      const dispatchJob = job.documentType === "hold_ticket" && row.escpos_bytes
        ? { ...job, payload: { ...(job.payload as Record<string, unknown>), escposBase64: Buffer.from(row.escpos_bytes).toString("base64") } }
        : job;
      const sendingJob = { ...dispatchJob, state: "sending" as const, updatedAt: startedAt };
      transaction(this.db, () => {
        updateAttempt(this.db, job.jobId, attemptNo, { phase: "dispatch_started", adapterHash: compilerHash, writeHash: compilerHash });
      });
      hostCalled = true;
      outcome = await this.host.accept(sendingJob);
    } catch (error) {
      if (!hostCalled) {
        outcome = {
          code: "PRINT_DISPATCH_PREPARATION_FAILED",
          message: "印刷送信前の処理に失敗しました",
          acceptedBytes: 0, notSentProven: true, retryable: false, deviceFault: true,
        };
      } else {
        outcome = error instanceof PrinterHostFailure ? error.failure : { code: "PRINTER_HOST_RESULT_UNKNOWN", message: error instanceof Error ? error.message : "PrinterHost応答が不明です", acceptedBytes: 0, notSentProven: false, retryable: false, deviceFault: false };
      }
    }

    if (!("code" in outcome) && (outcome.bytesSha256 !== compilerHash || outcome.payloadLength !== payloadLength || outcome.acceptedBytes !== payloadLength)) {
      outcome = {
        code: "SHORT_WRITE_OR_HASH_MISMATCH", message: "acceptedBytesまたはbytes hashが一致しません",
        acceptedBytes: outcome.acceptedBytes, notSentProven: false, retryable: false, deviceFault: false,
        ...(outcome.transportEvidence ? { transportEvidence: outcome.transportEvidence } : {}),
        ...(outcome.statusObservation ? { statusObservation: outcome.statusObservation } : {}),
      };
    }
    const result = outcome;
    this.pendingResult = {
      jobId: job.jobId, attemptNo,
      save: () => {
        if ("code" in result) {
          this.finishFailure(operation, job, attemptNo, result);
          return;
        }
        transaction(this.db, () => {
          updateAttempt(this.db, job.jobId, attemptNo, { phase: "transport_accepted", acceptedBytes: result.acceptedBytes, result: "transport_accepted", transportEvidence: result.transportEvidence, statusObservation: result.statusObservation });
        });
        const endedAt = this.clock().toISOString();
        transaction(this.db, () => {
          updateAttempt(this.db, job.jobId, attemptNo, { phase: "postcheck_completed", endedAt, acceptedBytes: result.acceptedBytes, result: "completed" });
          this.db.prepare("UPDATE printer_operations SET state='completed',updated_at=? WHERE operation_id=?").run(endedAt, String(operation.operation_id));
          this.db.prepare("UPDATE print_jobs SET state='completed',delivery_certainty='accepted',completion_evidence=?,updated_at=?,error_message=NULL WHERE job_id=?").run(result.completionEvidence, endedAt, job.jobId);
        });
      },
    };
    return this.savePendingResult();
  }

  private applyOfflineStatus(operation: Record<string, unknown>, observation: PrinterStatusObservation | undefined): "ready" | "blocked" | "processed" {
    const readiness = observation ? printerDispatchReadiness(observation) : "unknown";
    const now = this.clock();
    const updatedAt = now.toISOString();
    const operationId = String(operation.operation_id);
    const jobId = String(operation.payload_ref);
    // 状態確認中に取消・手動再開・再試行があれば、古い応答を適用しない。
    const offlineCheck = "WHERE operation_id=? AND state IN ('pending','retry_wait') AND block_reason='device_offline' AND attempt_count=? AND available_at=?";
    const match = [operationId, Number(operation.attempt_count), String(operation.available_at)] as const;
    if (readiness === "ready") {
      let resumed = false;
      transaction(this.db, () => {
        const result = this.db.prepare(`UPDATE printer_operations SET state='pending',block_reason=NULL,available_at=?,updated_at=? ${offlineCheck}`).run(updatedAt, updatedAt, ...match);
        if (result.changes === 0) return;
        this.db.prepare("UPDATE print_jobs SET state='pending',updated_at=?,error_message=NULL WHERE job_id=?").run(updatedAt, jobId);
        this.db.prepare("INSERT INTO audit_log (action,entity_type,entity_id,detail_json,created_at) VALUES ('printer_auto_resume','printer_operation',?,?,?)")
          .run(operationId, JSON.stringify({ actorId: "system", reason: "printer_offline_recovered" }), updatedAt);
        resumed = true;
      });
      return resumed ? "ready" : "processed";
    }
    if (readiness === "cover_open" || readiness === "paper_out") {
      const message = readiness === "cover_open" ? "プリンターカバーが開いているため送信できません" : "用紙切れのため送信できません";
      let blocked = false;
      transaction(this.db, () => {
        const result = this.db.prepare(`UPDATE printer_operations SET block_reason='device_fault',updated_at=? ${offlineCheck}`).run(updatedAt, ...match);
        if (result.changes === 0) return;
        this.db.prepare("UPDATE print_jobs SET updated_at=?,error_message=? WHERE job_id=?").run(updatedAt, message, jobId);
        blocked = true;
      });
      return blocked ? "blocked" : "processed";
    }
    const nextCheckAt = new Date(now.getTime() + DEVICE_OFFLINE_RECHECK_MS).toISOString();
    const result = this.db.prepare(`UPDATE printer_operations SET available_at=?,updated_at=? ${offlineCheck}`).run(nextCheckAt, updatedAt, ...match);
    if (result.changes === 0) return "processed";
    this.schedule(nextCheckAt);
    return "blocked";
  }

  private savePendingResult(): QueueRunResult {
    const pending = this.pendingResult!;
    try {
      pending.save();
      this.pendingResult = undefined;
      return "processed";
    } catch (error) {
      console.error("印刷結果の保存に失敗しました", { jobId: pending.jobId, attemptNo: pending.attemptNo, error: error instanceof Error ? error.message : String(error) });
      this.schedule(new Date(this.clock().getTime() + 1_000).toISOString());
      return "blocked";
    }
  }

  private failBeforeSend(operation: Record<string, unknown>, job: PrintJob, code: string, message: string): QueueRunResult {
    const now = this.clock().toISOString();
    transaction(this.db, () => {
      this.db.prepare("UPDATE printer_operations SET state='failed',updated_at=? WHERE operation_id=?").run(now, String(operation.operation_id));
      this.db.prepare("UPDATE print_jobs SET state='failed',delivery_certainty='not_sent',updated_at=?,error_message=? WHERE job_id=?").run(now, message, job.jobId);
    });
    return "processed";
  }

  private finishFailure(operation: Record<string, unknown>, job: PrintJob, attemptNo: number, failure: PrinterDispatchFailure): void {
    const now = this.clock(); const endedAt = now.toISOString(); const maxAttempts = Number(operation.max_attempts ?? 4);
    const safeRetry = failure.retryable && failure.notSentProven && failure.acceptedBytes === 0 && !failure.deviceFault && attemptNo < maxAttempts;
    const deviceBlock = failure.deviceFault && failure.notSentProven && failure.acceptedBytes === 0;
    const deviceOffline = deviceBlock && failure.code === "PRINTER_OFFLINE";
    const delay = deviceOffline ? DEVICE_OFFLINE_RECHECK_MS : safeRetry ? ([2, 5, 15][attemptNo - 1] ?? 15) * 1_000 : 0;
    const availableAt = new Date(now.getTime() + delay).toISOString();
    transaction(this.db, () => {
      updateAttempt(this.db, job.jobId, attemptNo, { endedAt, acceptedBytes: failure.acceptedBytes, result: deviceBlock ? "device_fault" : safeRetry ? "retry_wait" : failure.notSentProven ? "failed" : "unknown", errorCode: failure.code, errorMessage: failure.message, transportEvidence: failure.transportEvidence, statusObservation: failure.statusObservation });
      if (deviceBlock || safeRetry) {
        const blockReason = deviceOffline ? "device_offline" : deviceBlock ? "device_fault" : null;
        this.db.prepare("UPDATE printer_operations SET state='retry_wait',block_reason=?,available_at=?,updated_at=? WHERE operation_id=?").run(blockReason, availableAt, endedAt, String(operation.operation_id));
        this.db.prepare("UPDATE print_jobs SET state='retry_wait',delivery_certainty='not_sent',updated_at=?,error_message=? WHERE job_id=?").run(endedAt, failure.message, job.jobId);
      } else {
        const certainty = failure.notSentProven && failure.acceptedBytes === 0 ? "not_sent" : "unknown";
        this.db.prepare("UPDATE printer_operations SET state='failed',updated_at=? WHERE operation_id=?").run(endedAt, String(operation.operation_id));
        this.db.prepare("UPDATE print_jobs SET state='failed',delivery_certainty=?,updated_at=?,error_message=? WHERE job_id=?").run(certainty, endedAt, failure.message, job.jobId);
      }
    });
    if (deviceOffline || safeRetry) this.schedule(availableAt);
  }

  resumeDeviceFault(actorId: string): boolean {
    if (!actorId.trim()) throw new Error("責任者IDが必要です");
    let resumed = false;
    const now = this.clock().toISOString();
    transaction(this.db, () => {
      const operation = headOperation(this.db);
      if (!operation || (operation.block_reason !== "device_fault" && operation.block_reason !== "device_offline")) return;
      this.db.prepare("UPDATE printer_operations SET state='pending',block_reason=NULL,available_at=?,updated_at=? WHERE operation_id=?").run(now, now, String(operation.operation_id));
      this.db.prepare("UPDATE print_jobs SET state='pending',updated_at=?,error_message=NULL WHERE job_id=?").run(now, String(operation.payload_ref));
      this.db.prepare("INSERT INTO audit_log (action,entity_type,entity_id,detail_json,created_at) VALUES ('printer_resume','printer_operation',?,?,?)").run(String(operation.operation_id), JSON.stringify({ actorId }), now);
      resumed = true;
    });
    if (resumed) this.trigger();
    return resumed;
  }
}
