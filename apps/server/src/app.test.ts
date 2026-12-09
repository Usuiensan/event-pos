import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { createPrintJob, openDatabase } from "./db.js";
import { bytesSha256 } from "@event-pos/escpos";
import { calculateMod10CheckDigit } from "@event-pos/contracts";
import Fastify from "fastify";
import { HttpPrinterHostClient } from "./printer-host-client.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { signInForTest } from "./test-support.js";

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

function copyCommittedDemo(destination: string): void {
  const repository = resolve(import.meta.dirname, "../../..");
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "cf02719", "event-config/demo"], { cwd: repository, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  for (const file of files) {
    const path = join(destination, file.slice("event-config/demo/".length));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, execFileSync("git", ["show", `cf02719:${file}`], { cwd: repository, encoding: "utf8" }), "utf8");
  }
}

describe("server foundation", () => {
  it("営業日と現金箱から現金セッションを復元し、理論現金と履歴を返す", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const scope = { sessionId: "ui-cash-1", eventId: "event-ui", businessDate: "2026-08-03", cashboxId: "register-1" };
    expect((await app.inject({ method: "GET", url: "/api/v1/cash-sessions/current?eventId=event-ui&businessDate=2026-08-03&cashboxId=register-1" })).json()).toEqual({ session: null });
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: scope })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { ...scope, sessionId: "duplicate" } })).json()).toMatchObject({ sessionId: "ui-cash-1" });
    const openingRequest = { method: "POST" as const, url: "/api/v1/cash-sessions/ui-cash-1/checks/opening", headers: { "idempotency-key": "opening-ui-1" }, payload: { counted: [{ denomination: 1000, quantity: 2 }], actorId: "001", terminalId: "register-1" } };
    const firstOpening = await app.inject(openingRequest); const replayedOpening = await app.inject(openingRequest);
    expect(firstOpening.statusCode).toBe(201);
    expect(firstOpening.json().printJobId).toBeTruthy();
    expect(replayedOpening.statusCode).toBe(201);
    expect(replayedOpening.json()).toMatchObject({ printJobId: firstOpening.json().printJobId, countedYen: 2000 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM cash_checks").get()).toEqual({ count: 1 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM print_jobs WHERE kind='opening'").get()).toEqual({ count: 1 });
    const movement = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/ui-cash-1/movements", payload: { type: "pay_in", amountYen: 500, reason: "追加準備金", idempotencyKey: "ui-pay-in", actorId: "001", terminalId: "register-1" } });
    expect(movement.json()).toMatchObject({ sessionId: "ui-cash-1", openingYen: 2000, theoreticalYen: 2500, checks: [{ kind: "opening", countedYen: 2000 }], movements: [{ type: "pay_in", amountYen: 500 }] });
    const current = await app.inject({ method: "GET", url: "/api/v1/cash-sessions/current?eventId=event-ui&businessDate=2026-08-03&cashboxId=register-1" });
    expect(current.json().session).toMatchObject({ state: "open", theoreticalYen: 2500 });
  });

  it("同じミリ秒の中間点検を再送しても各点検の帳票と成果物を返す（F-147）", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const sessionId = "interim-retry";
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId, eventId: "event-ui", businessDate: "2026-08-03" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/opening`, payload: { counted: [{ denomination: 1000, quantity: 1 }] } })).statusCode).toBe(201);
    const submit = (key: string, quantity: number) => app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/interim`, headers: { "idempotency-key": key }, payload: { counted: [{ denomination: 100, quantity }] } });
    const checkAt = "2026-08-03T01:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(checkAt));
      const originals = [];
      for (const quantity of [1, 2]) {
        const response = await submit(`interim-${quantity}`, quantity);
        expect(response.statusCode).toBe(201);
        originals.push(response.json());
      }
      expect(originals.map((check) => check.createdAt)).toEqual([checkAt, checkAt]);
      expect(originals[0].printJobId).not.toBe(originals[1].printJobId);
      expect(originals[0].backupArtifact.artifactId).not.toBe(originals[1].backupArtifact.artifactId);

      for (const [index, original] of originals.entries()) {
        const quantity = index + 1;
        const countedYen = quantity * 100;
        const response = await submit(`interim-${quantity}`, quantity);
        expect(response.statusCode).toBe(201);
        const replayed = response.json();
        expect(replayed).toMatchObject({ countedYen, printJobId: original.printJobId, backupArtifact: { artifactId: original.backupArtifact.artifactId } });
        expect(database.prepare("SELECT canonical_ir, json_extract(payload_json, '$.cashCheck.countedYen') AS counted_yen FROM print_jobs WHERE job_id=?").get(replayed.printJobId)).toMatchObject({
          canonical_ir: expect.stringContaining(`!row {"left":"実在高","right":"¥${countedYen}"}`), counted_yen: countedYen,
        });
      }

      const mismatch = await submit("interim-2", 3);
      expect(mismatch.statusCode).toBe(400);
      expect(mismatch.json()).toMatchObject({ error: { code: "INVALID_CASH_CHECK", message: "idempotency key payload mismatch" } });
      expect(database.prepare("SELECT COUNT(*) AS count FROM cash_checks WHERE kind='interim'").get()).toEqual({ count: 2 });
      expect(database.prepare("SELECT COUNT(*) AS count FROM print_jobs WHERE document_type='cash-check' AND kind='interim'").get()).toEqual({ count: 2 });
      expect(database.prepare("SELECT COUNT(*) AS count FROM backup_artifacts WHERE trigger_kind='interim'").get()).toEqual({ count: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("理論現金が負になっても保存済み中間点検の同一キー再試行は記録済みの結果を返す（F-158）", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const sessionId = "negative-cash-retry";
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId, eventId: "event-ui", businessDate: "2026-08-03" } })).statusCode).toBe(201);
    const opening = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/opening`, headers: { "idempotency-key": "opening-zero" }, payload: { counted: [] } });
    expect(opening.statusCode).toBe(201);
    const interimRequest = { method: "POST" as const, url: `/api/v1/cash-sessions/${sessionId}/checks/interim`, headers: { "idempotency-key": "same-interim-check" }, payload: { counted: [] } };
    const saved = await app.inject(interimRequest);
    expect(saved.statusCode).toBe(201);
    expect(saved.json()).toMatchObject({ theoreticalYen: 0, countedYen: 0, differenceYen: 0 });
    expect(saved.json().printJobId).toBeTruthy();
    const movement = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/movements`, payload: { type: "pay_out", amountYen: 100, reason: "両替用の出金", idempotencyKey: "negative-balance-payout", actorId: "001", terminalId: "register-1" } });
    expect(movement.statusCode).toBe(201);
    const current = await app.inject({ method: "GET", url: `/api/v1/cash-sessions/${sessionId}` });
    expect(current.json().theoreticalYen).toBe(-100);
    // 同一キー・同一内容の再試行は、現在の理論現金が負でも検証で落とさず記録済みの結果を返す。
    const replayed = await app.inject(interimRequest);
    expect(replayed.statusCode).toBe(201);
    expect(replayed.json()).toMatchObject({ theoreticalYen: 0, countedYen: 0, differenceYen: 0, printJobId: saved.json().printJobId, backupArtifact: { artifactId: saved.json().backupArtifact.artifactId } });
    expect(database.prepare("SELECT COUNT(*) AS count FROM cash_checks WHERE kind='interim'").get()).toEqual({ count: 1 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM print_jobs WHERE document_type='cash-check' AND kind='interim'").get()).toEqual({ count: 1 });
    // 内容を変えた同一キーの再試行は 400 のまま。
    const mismatch = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/interim`, headers: { "idempotency-key": "same-interim-check" }, payload: { counted: [{ denomination: 100, quantity: 1 }] } });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json()).toMatchObject({ error: { code: "INVALID_CASH_CHECK", message: "idempotency key payload mismatch" } });
  });

  it("理論現金が負でも新規の中間点検と精算を記録できる（F-158）", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const sessionId = "negative-cash-new-checks";
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId, eventId: "event-ui", businessDate: "2026-08-03" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/opening`, payload: { counted: [] } })).statusCode).toBe(201);
    const movement = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/movements`, payload: { type: "pay_out", amountYen: 100, reason: "両替用の出金", idempotencyKey: "negative-balance-payout-2", actorId: "001", terminalId: "register-1" } });
    expect(movement.statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: `/api/v1/cash-sessions/${sessionId}` })).json().theoreticalYen).toBe(-100);
    // 新規の中間点検は負の理論現金を過不足として記録できる。
    const interim = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/interim`, headers: { "idempotency-key": "negative-interim-new" }, payload: { counted: [] } });
    expect(interim.statusCode).toBe(201);
    expect(interim.json()).toMatchObject({ theoreticalYen: -100, countedYen: 0, differenceYen: 100 });
    // 翌日残し額が実査額を超える精算は、理論現金が負でも従来どおり拒否する。
    const badClosing = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/closing`, payload: { counted: [], carryoverYen: 1 } });
    expect(badClosing.statusCode).toBe(400);
    expect(badClosing.json()).toMatchObject({ error: { code: "INVALID_CASH_CHECK", message: "翌日残し額が実査額を超えています" } });
    expect((await app.inject({ method: "GET", url: `/api/v1/cash-sessions/${sessionId}` })).json().state).toBe("open");
    // 精算は負の理論現金でも記録でき、セッションが閉じる。
    const closing = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/closing`, headers: { "idempotency-key": "negative-closing" }, payload: { counted: [] } });
    expect(closing.statusCode).toBe(201);
    expect(closing.json()).toMatchObject({ theoreticalYen: -100, countedYen: 0, differenceYen: 100 });
    const after = await app.inject({ method: "GET", url: `/api/v1/cash-sessions/${sessionId}` });
    expect(after.json().state).toBe("closed");
    expect(after.json().checks.filter((check: { kind: string }) => check.kind === "interim")).toHaveLength(1);
    expect(after.json().checks.filter((check: { kind: string }) => check.kind === "closing")).toHaveLength(1);
  });

  it("精算の再送で旧形式の帳票を返し、帳票が見つからなければジョブIDは空になる（F-147）", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const sessionId = "legacy-check-retry";
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId, eventId: "event-ui", businessDate: "2026-08-03" } })).statusCode).toBe(201);
    const counted = [{ denomination: 1000, quantity: 1 }];
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${sessionId}/checks/opening`, payload: { counted } })).statusCode).toBe(201);
    const request = { method: "POST" as const, url: `/api/v1/cash-sessions/${sessionId}/checks/closing`, headers: { "idempotency-key": "closing-legacy" }, payload: { counted, carryoverYen: 1000 } };
    const response = await app.inject(request);
    expect(response.statusCode).toBe(201);
    const saved = response.json();
    expect(saved.printJobId).toBeTruthy();
    const expected = { countedYen: 1000, carryoverYen: 1000, printJobId: saved.printJobId, backupArtifact: { artifactId: saved.backupArtifact.artifactId } };
    const replayed = await app.inject(request);
    expect(replayed.statusCode).toBe(201);
    expect(replayed.json()).toMatchObject(expected);

    // このテストのDBに旧形式の帳票と、対応する帳票がない状態を作る。
    const setTransactionId = database.prepare("UPDATE print_jobs SET transaction_id=? WHERE job_id=?");
    setTransactionId.run(`cash-check:${sessionId}:closing:${saved.createdAt}`, saved.printJobId);
    const legacy = await app.inject(request);
    expect(legacy.statusCode).toBe(201);
    expect(legacy.json()).toMatchObject(expected);
    setTransactionId.run("unrelated-check", saved.printJobId);
    const missing = await app.inject(request);
    expect(missing.statusCode).toBe(201);
    expect(missing.json()).toMatchObject({ ...expected, printJobId: "" });
    expect(database.prepare("SELECT COUNT(*) AS count FROM cash_checks WHERE kind='closing'").get()).toEqual({ count: 1 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM print_jobs WHERE kind='closing'").get()).toEqual({ count: 1 });
  });

  it("システムエラーレポートをError IDごとのtxtへ保存する", async () => {
    const reportDirectory = mkdtempSync(join(tmpdir(), "event-pos-error-report-"));
    try {
      const app = buildApp({ database: openDatabase(), errorReportDirectory: reportDirectory }); apps.push(app);
      const errorId = "019fc3fb-f939-7e30-8175-635f2866b280";
      const response = await app.inject({ method: "POST", url: "/api/v1/error-reports", payload: { errorId, content: "Error ID\n019fc3fb-f939-7e30-8175-635f2866b280\n\nStack Trace\ntest" } });
      expect(response.statusCode).toBe(201);
      expect(readFileSync(join(reportDirectory, `${errorId}.txt`), "utf8")).toContain("Stack Trace\ntest");
    } finally { rmSync(reportDirectory, { recursive: true, force: true }); }
  });

  it("calculates cash check theoretical amount from the server ledger", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "cash-1", eventId: "event-1", businessDate: "2026-08-02", cashboxId: "box-1" } })).json()).toMatchObject({ cashboxId: "box-1", state: "preparing" });
    const opening = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/cash-1/checks/opening", payload: { counted: [{ denomination: 1000, quantity: 1 }] } });
    expect(opening.json().printJobId).toEqual(expect.any(String));
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions/cash-1/movements", payload: { type: "pay_in", amountYen: 500, reason: "追加準備金", idempotencyKey: "pay-in-1" } });
    const interim = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/cash-1/checks/interim", payload: { counted: [{ denomination: 1000, quantity: 1 }, { denomination: 500, quantity: 1 }] } });
    expect(interim.statusCode).toBe(201); expect(interim.json()).toMatchObject({ theoreticalYen: 1500, countedYen: 1500, differenceYen: 0 });
    const closing = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/cash-1/checks/closing", payload: { counted: [{ denomination: 1000, quantity: 1 }, { denomination: 500, quantity: 1 }], carryoverYen: 1000 } });
    expect(closing.statusCode).toBe(201);
    expect(database.prepare("SELECT kind,document_type,state FROM print_jobs ORDER BY created_at,kind").all()).toEqual([
      { kind: "opening", document_type: "cash-check", state: "pending" }, { kind: "interim", document_type: "cash-check", state: "pending" }, { kind: "closing", document_type: "cash-check", state: "pending" },
    ]);
    const cashReceipts = database.prepare("SELECT canonical_ir,renderer_version,finishing_policy_id,finishing_policy_version FROM print_jobs ORDER BY created_at,kind").all() as Array<Record<string, unknown>>;
    expect(cashReceipts).toHaveLength(3);
    for (const receipt of cashReceipts) expect(receipt).toMatchObject({ renderer_version: "event-pos-cash-check-v3", finishing_policy_id: "receipt-partial-cut", finishing_policy_version: 2, canonical_ir: expect.stringContaining("!feed 8") });
    expect(cashReceipts[0]!.canonical_ir).not.toContain("記入欄");
    expect(cashReceipts[1]!.canonical_ir).toContain('!text "記入欄"');
    expect(cashReceipts[1]!.canonical_ir).toContain("!feed 2");
    expect(cashReceipts[2]!.canonical_ir).toContain('!text "記入欄"');
    expect(cashReceipts[1]!.canonical_ir).toEqual(expect.stringContaining("商品別"));
    expect((await app.inject({ method: "GET", url: "/api/v1/cash-sessions/cash-1/settlement-summary" })).json()).toMatchObject({ cashSessionId: "cash-1", salesCount: 0, products: [], staff: [], payments: [], timeBands: [] });
    expect(database.prepare("SELECT kind,sequence FROM printer_operations ORDER BY sequence").all()).toEqual([{ kind: "print", sequence: 1 }, { kind: "print", sequence: 2 }, { kind: "print", sequence: 3 }]);
  });
  it("rejects duplicate closing and idempotency payload changes", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "s1", eventId: "e1", businessDate: "2026-08-02" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s1/checks/opening", payload: { counted: [{ denomination: 1000, quantity: 1 }] } })).statusCode).toBe(201);
    const movement = { type: "pay_in", amountYen: 100, reason: "追加準備金", idempotencyKey: "same" };
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s1/movements", payload: movement })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s1/movements", payload: { ...movement, amountYen: 200 } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s1/checks/closing", payload: { counted: [{ denomination: 1000, quantity: 1 }], carryoverYen: 1000 } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s1/checks/closing", payload: { counted: [{ denomination: 1000, quantity: 1 }] } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s1/movements", payload: { ...movement, idempotencyKey: "after-close" } })).statusCode).toBe(400);
  });
  it("精算後の入出金の同キー再送は記録済み結果を返し、内容違いは拒否する（F-073）", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "s2", eventId: "e1", businessDate: "2026-08-02" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s2/checks/opening", payload: { counted: [{ denomination: 1000, quantity: 1 }] } })).statusCode).toBe(201);
    const movement = { type: "pay_in", amountYen: 100, reason: "追加準備金", idempotencyKey: "pay-in-after-close" };
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s2/movements", payload: movement })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s2/checks/closing", payload: { counted: [{ denomination: 1000, quantity: 1 }], carryoverYen: 1000 } })).statusCode).toBe(201);
    // 保存後の応答喪失→精算→同じキーで再送: 状態エラーではなく記録済みの結果が返る
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s2/movements", payload: movement })).statusCode).toBe(201);
    expect(database.prepare("SELECT COUNT(*) AS count FROM cash_movements WHERE session_id='s2'").get()).toEqual({ count: 1 });
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s2/movements", payload: { ...movement, amountYen: 200 } })).statusCode).toBe(409);
  });
  it("入出金の不正な種別を拒否し台帳と理論現金を変えない（F-183）", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "s3", eventId: "e1", businessDate: "2026-08-02" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s3/checks/opening", payload: { counted: [{ denomination: 1000, quantity: 1 }] } })).statusCode).toBe(201);
    for (const [index, type] of ["bogus", "sale", "return", null, undefined].entries()) {
      const response = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/s3/movements", payload: { type, amountYen: 100, reason: "不正種別", idempotencyKey: `bad-type-${index}` } });
      expect(response.statusCode).toBe(400);
    }
    expect(database.prepare("SELECT COUNT(*) AS count FROM cash_movements WHERE session_id='s3'").get()).toEqual({ count: 0 });
    expect((await app.inject({ method: "GET", url: "/api/v1/cash-sessions/s3" })).json()).toMatchObject({ theoreticalYen: 1000 });
  });
  it("restores cash session, ledger, check, and closed state after SQLite reopen", async () => {
    const databasePath = "./.cash-persistence-test.sqlite";
    rmSync(databasePath, { force: true }); rmSync(`${databasePath}-wal`, { force: true }); rmSync(`${databasePath}-shm`, { force: true });
    const database = openDatabase(databasePath); const app = buildApp({ database }); apps.push(app);
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "persist-1", eventId: "e1", businessDate: "2026-08-02" } });
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions/persist-1/checks/opening", payload: { counted: [{ denomination: 1000, quantity: 1 }], actorId: "staff-1", terminalId: "register-1" } });
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions/persist-1/movements", payload: { type: "pay_in", amountYen: 500, reason: "追加準備金", idempotencyKey: "persist-pay-in", actorId: "staff-1", terminalId: "register-1" } });
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions/persist-1/checks/closing", payload: { counted: [{ denomination: 1000, quantity: 1 }, { denomination: 500, quantity: 1 }], carryoverYen: 1000 } });
    await app.close(); apps.splice(apps.indexOf(app), 1);
    const reopenedDatabase = openDatabase(databasePath); const app2 = buildApp({ database: reopenedDatabase }); apps.push(app2);
    const replay = await app2.inject({ method: "POST", url: "/api/v1/cash-sessions/persist-1/movements", payload: { type: "pay_in", amountYen: 500, reason: "追加準備金", idempotencyKey: "persist-pay-in" } });
    // 精算後でも、同じキーの再送は記録済みの結果を返し二重記録しない（F-073。saveCashCheck と同じ照合順序）
    expect(replay.statusCode).toBe(201);
    expect(reopenedDatabase.prepare("SELECT COUNT(*) AS count FROM cash_movements WHERE session_id='persist-1'").get()).toEqual({ count: 1 });
    const migratedBusiness = (reopenedDatabase.prepare("SELECT business_session_id FROM business_sessions WHERE event_id='e1'").get() as { business_session_id: string }).business_session_id;
    expect((await app2.inject({ method: "POST", url: `/api/v1/business-sessions/${encodeURIComponent(migratedBusiness)}/reopen`, payload: { reason: "旧DB復旧確認", terminalId: "register-1" } })).statusCode).toBe(200);
    const reopen = await app2.inject({ method: "POST", url: "/api/v1/cash-sessions/persist-1/reopen", payload: { reason: "確認のため再開", actorId: "manager-1", terminalId: "register-1" } });
    expect(reopen.statusCode).toBe(200);
    await app2.close(); apps.splice(apps.indexOf(app2), 1);
    rmSync(databasePath, { force: true }); rmSync(`${databasePath}-wal`, { force: true }); rmSync(`${databasePath}-shm`, { force: true });
  });
  it("永続sessionとCSRFで現金操作の権限を検証する", async () => {
    const app = buildApp({ database: openDatabase(), requireAuth: true }); apps.push(app);
    const catalog = { eventId: "e1", products: [], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "担当", role: "operator" }, { responsibleNumber: "002", displayName: "責任者", role: "manager" }] };
    await app.inject({ method: "PUT", url: "/api/v1/events/e1/catalog", payload: catalog });
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "auth-1", eventId: "e1", businessDate: "2026-08-02" } })).statusCode).toBe(401);
    const operator = await signInForTest(app, { eventId: "e1", responsibleNumber: "001", terminalId: "register-1" });
    const business = await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers: operator, payload: { eventId: "e1", businessDate: "2026-08-02" } });
    const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${business.json().businessSessionId}/registers/register-1/prepare`, headers: operator, payload: {} });
    expect(prepared.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(prepared.json().sessionId)}/reopen`, headers: operator, payload: { reason: "no" } })).statusCode).toBe(403);
  });
  it("returns the same cash session for concurrent duplicate opening", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    const responses = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "concurrent-1", eventId: "e1", businessDate: "2026-08-02" } })));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 201]);
    expect(responses.map((response) => response.json().sessionId)).toEqual(["concurrent-1", "concurrent-1"]);
  });
  it("commits sale transaction and cash movement atomically", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions", payload: { sessionId: "tx-1", eventId: "e1", businessDate: "2026-08-02" } });
    await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/checks/opening", payload: { counted: [{ denomination: 1000, quantity: 1 }] } });
    const result = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/sale", payload: { transactionId: "T-1", amountYen: 300, idempotencyKey: "tx-key", reason: "商品売上" } });
    expect(result.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/sale", payload: { transactionId: "T-1", amountYen: 300, idempotencyKey: "tx-key" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/sale", payload: { transactionId: "T-2", amountYen: 400, idempotencyKey: "tx-key" } })).statusCode).toBe(409);
    // F-186: 同額でも別取引ID・別種別（返金）でのキー再利用は記録済み売上を返さず409
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/sale", payload: { transactionId: "T-2", amountYen: 300, idempotencyKey: "tx-key" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/return", payload: { transactionId: "R-1", amountYen: 300, idempotencyKey: "tx-key" } })).statusCode).toBe(409);
    const returned = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/return", payload: { transactionId: "R-1", amountYen: 300, idempotencyKey: "tx-return-key" } });
    expect(returned.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/transactions/sale", payload: { transactionId: "T-3", amountYen: 300, idempotencyKey: "tx-return-key" } })).statusCode).toBe(409);
    // F-187: 実査の金種順序・分割違いは同じ内容として記録済み点検を返す
    const interim = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/checks/interim", headers: { "idempotency-key": "tx-interim" }, payload: { counted: [{ denomination: 1000, quantity: 1 }, { denomination: 100, quantity: 2 }] } });
    expect(interim.statusCode).toBe(201);
    const reordered = await app.inject({ method: "POST", url: "/api/v1/cash-sessions/tx-1/checks/interim", headers: { "idempotency-key": "tx-interim" }, payload: { counted: [{ denomination: 100, quantity: 1 }, { denomination: 1000, quantity: 1 }, { denomination: 100, quantity: 1 }] } });
    expect(reordered.statusCode).toBe(201);
    expect(reordered.json().countedYen).toBe(interim.json().countedYen);
  });
  it("records returns as negative cash movement with manager authorization", async () => {
    const app = buildApp({ database: openDatabase(), requireAuth: true }); apps.push(app);
    await app.inject({ method: "PUT", url: "/api/v1/events/e1/catalog", payload: { eventId: "e1", products: [], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "担当", role: "operator" }, { responsibleNumber: "002", displayName: "責任者", role: "manager" }] } });
    const headers = await signInForTest(app, { eventId: "e1", responsibleNumber: "001", terminalId: "register-1" });
    const business = await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers, payload: { eventId: "e1", businessDate: "2026-08-02" } });
    const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${business.json().businessSessionId}/registers/register-1/prepare`, headers, payload: {} });
    const sessionId = prepared.json().sessionId as string;
    await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(sessionId)}/checks/opening`, headers, payload: { counted: [{ denomination: 1000, quantity: 1 }] } });
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(sessionId)}/transactions/return`, headers, payload: { transactionId: "R-1", amountYen: 100, idempotencyKey: "return-key" } })).statusCode).toBe(403);
    const managerHeaders = await signInForTest(app, { eventId: "e1", responsibleNumber: "002", terminalId: "register-1" });
    expect((await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(sessionId)}/transactions/return`, headers: managerHeaders, payload: { transactionId: "R-1", amountYen: 100, idempotencyKey: "return-key" } })).statusCode).toBe(201);
    const check = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${encodeURIComponent(sessionId)}/checks/interim`, headers, payload: { counted: [{ denomination: 1000, quantity: 1 }] } });
    expect(check.json()).toMatchObject({ theoreticalYen: 900 });
  });
  it("persists and restores an event catalog through the API", async () => {
    const databasePath = "./.catalog-persistence-test.sqlite";
    rmSync(databasePath, { force: true }); rmSync(`${databasePath}-wal`, { force: true }); rmSync(`${databasePath}-shm`, { force: true });
    const database = openDatabase(databasePath);
    const app = buildApp({ database });
    apps.push(app);
    const catalog = { eventId: "event-catalog", products: [{ productCode: "A001", name: "新刊", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", internalToken: "P1A001" }], quickEntries: [{ id: "set-1", label: "セット", components: [{ productCode: "A001", quantity: 2 }] }] };
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-catalog/catalog", payload: catalog })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/events/event-catalog/catalog" })).json().catalog).toEqual(catalog);
    await app.close(); apps.splice(apps.indexOf(app), 1);
    const app2 = buildApp({ database: openDatabase(databasePath) });
    apps.push(app2);
    expect((await app2.inject({ method: "GET", url: "/api/v1/events/event-catalog/catalog" })).json().catalog).toEqual(catalog);
    await app2.close(); apps.splice(apps.indexOf(app2), 1);
    rmSync(databasePath, { force: true }); rmSync(`${databasePath}-wal`, { force: true }); rmSync(`${databasePath}-shm`, { force: true });
  });

  it("開局前に分割YAMLからカタログを再読み込みする", async () => {
    const configDirectory = mkdtempSync(join(tmpdir(), "event-pos-app-config-"));
    copyCommittedDemo(configDirectory);
    const app = buildApp({ database: openDatabase(), eventConfigDirectory: configDirectory }); apps.push(app);
    const response = await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", payload: {} });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.source).toBe("yaml");
    expect(body.catalog.eventId).toBe("demo-event-large");
    expect(body.catalog.products).toEqual(expect.arrayContaining([expect.objectContaining({ productCode: "T0000121" })]));
    expect((await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers: { "x-pos-role": "admin" }, payload: { eventId: "demo-event-large", businessDate: "2026-08-03", terminalId: "register-1" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/api/v1/events/demo-event-large/catalog/reload", payload: {} })).statusCode).toBe(409);
    rmSync(configDirectory, { recursive: true, force: true });
  });

  it("管理画面向けにGS1事業者コード台帳を返す", async () => {
    const app = buildApp({ database: openDatabase(), eventConfigDirectory: resolve(import.meta.dirname, "../../../event-config/demo") }); apps.push(app);
    const response = await app.inject({ method: "GET", url: "/api/v1/events/demo-event-large/gs1-company-prefixes" });
    expect(response.statusCode).toBe(200);
    expect(response.json().registry).toMatchObject({ schemaVersion: 1, country: "JP", records: [] });
  });

  it("rejects invalid catalog references and duplicate product codes", async () => {
    const app = buildApp({ database: openDatabase() }); apps.push(app);
    const product = { productCode: "A", name: "A", priceInclTax: 100, taxRate: 10, saleState: "on_sale" } as const;
    const base = { eventId: "event-invalid", products: [product], quickEntries: [] };
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-invalid/catalog", payload: { ...base, products: [product, product] } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/v1/events/event-invalid/catalog", payload: { ...base, quickEntries: [{ id: "q", label: "bad", components: [{ productCode: "missing", quantity: 1 }] }] } })).statusCode).toBe(400);
  });

  it("serves live, ready, and info endpoints against SQLite", async () => {
    const app = buildApp({ database: openDatabase() });
    apps.push(app);
    expect((await app.inject("/health/live")).json()).toEqual({ status: "ok" });
    expect((await app.inject("/health/ready")).json()).toEqual({ status: "ok", database: "ok" });
    expect((await app.inject("/api/v1/info")).json()).toMatchObject({ name: "ぽすりん", schemaVersion: 1 });
  });

  it("代理収納票は収納せず、個人欄を印刷payloadへ残さないリマインダーjobだけを作る", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const first43 = `91${"123451"}${"123456789012345678901"}1${"260831"}0${"012340"}`;
    const code = `${first43}${calculateMod10CheckDigit(first43)}`;
    const response = await app.inject({ method: "POST", url: "/api/v1/payment-slip-reminders", payload: { code, terminalId: "register-1" } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ reminder: { amount: 12340, gs1CompanyPrefix7: "4123451", dueDate: { isoDate: "2026-08-31" } }, job: { documentType: "payment-slip-reminder" } });
    const stored = database.prepare("SELECT payload_json FROM print_jobs WHERE document_type='payment-slip-reminder'").get() as { payload_json: string };
    expect(stored.payload_json).not.toContain(code);
    expect(stored.payload_json).not.toContain("123456789012345678901");
  });

  it("persists a print job and drives its state through a fake printer host", async () => {
    const database = openDatabase();
    const accepted: string[] = [];
    const app = buildApp({ database, printerHost: { accept: async (job) => { accepted.push(job.jobId); return { jobId: job.jobId, acceptedBytes: job.expectedBytesLength!, payloadLength: job.expectedBytesLength!, bytesSha256: job.bytesSha256!, completionEvidence: "transport_accepted", duplicate: false }; } } });
    apps.push(app);
    const request = { jobId: "job-1", transactionId: "tx-1", printerId: "register-1", documentType: "disaster-notification", payload: { escposBase64: Buffer.from("test").toString("base64") }, createdAt: "2026-08-02T00:00:00.000Z", source: "test", rendererVersion: "test-v1" };
    const created = await app.inject({ method: "POST", url: "/api/v1/print-jobs", payload: request });
    expect(created.statusCode).toBe(201);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(accepted).toEqual(["job-1"]);
    expect(created.json()).toMatchObject({ jobId: "job-1", state: "pending" });
    const printing = await app.inject({ method: "PATCH", url: "/api/v1/print-jobs/job-1/state", payload: { state: "printing" } });
    expect(printing.json()).toMatchObject({ jobId: "job-1", state: "sending" });
    const completed = await app.inject({ method: "PATCH", url: "/api/v1/print-jobs/job-1/state", payload: { state: "completed" } });
    expect(completed.json()).toMatchObject({ jobId: "job-1", state: "completed" });
  });

  it("forwards a persisted job to an HTTP printer host", async () => {
    const host = Fastify({ logger: false });
    const received: unknown[] = [];
    host.post("/api/v1/print-jobs", async (request, reply) => { const job = request.body as { jobId: string; expectedBytesLength: number; bytesSha256: string }; received.push(request.body); return reply.code(201).send({ jobId: job.jobId, acceptedBytes: job.expectedBytesLength, payloadLength: job.expectedBytesLength, bytesSha256: job.bytesSha256, completionEvidence: "transport_accepted", duplicate: false }); });
    await host.listen({ host: "127.0.0.1", port: 0 });
    const address = host.server.address();
    if (!address || typeof address === "string") throw new Error("test host did not bind a TCP port");
    const app = buildApp({ database: openDatabase(), printerHost: new HttpPrinterHostClient(`http://127.0.0.1:${address.port}`) });
    apps.push(app);
    const response = await app.inject({ method: "POST", url: "/api/v1/print-jobs", payload: { jobId: "http-job", transactionId: "http-tx", printerId: "register-1", documentType: "disaster-notification", payload: { lines: ["速報"], escposBase64: Buffer.from("速報").toString("base64") }, createdAt: "2026-08-02T00:00:00.000Z", source: "kishou_server", sourceEventId: "event-1", rendererVersion: "kishou-v1" } });
    expect(response.statusCode).toBe(201);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({ jobId: "http-job", documentType: "disaster-notification", source: "kishou_server" });
    const latestAlert = await app.inject({ method: "GET", url: "/api/v1/emergency-alerts/latest" });
    expect(latestAlert.json().alert).toMatchObject({ id: "http-job", title: "緊急情報", message: "速報", source: "kishou_server" });
    await host.close();
  });

  it("起動時にSQLiteの未完了jobを取得してPrinterHostへ送る", async () => {
    const database = openDatabase(); const raw = Uint8Array.from([0x1b, 0x40, 0x0a, 0x1b, 0x69]);
    createPrintJob(database, { jobId: "restart-job", transactionId: "restart-tx", printerId: "register-1", documentType: "disaster-notification", payload: { escposBase64: Buffer.from(raw).toString("base64") }, createdAt: "2026-08-02T00:00:00.000Z", source: "test", rendererVersion: "test-v1", bytesSha256: bytesSha256(raw), expectedBytesLength: raw.length });
    const accepted: string[] = [];
    const app = buildApp({ database, printerHost: { accept: async (job) => { accepted.push(job.jobId); return { jobId: job.jobId, acceptedBytes: job.expectedBytesLength!, payloadLength: job.expectedBytesLength!, bytesSha256: job.bytesSha256!, completionEvidence: "transport_accepted", duplicate: false }; } } });
    apps.push(app);
    await vi.waitFor(() => expect(accepted).toEqual(["restart-job"]));
    expect((await app.inject("/api/v1/print-jobs/restart-job")).json()).toMatchObject({ state: "completed", deliveryCertainty: "accepted" });
  });
});

describe("event catalog listing", () => {
  it("DBに保存されたカタログのイベント一覧を更新順に返す", async () => {
    const database = openDatabase(); const app = buildApp({ database }); apps.push(app);
    const put = (eventId: string) => app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: { eventId, products: [], quickEntries: [], staffMembers: [{ responsibleNumber: "001", displayName: "担当", role: "operator" }] } });
    expect((await put("demo-event-large")).statusCode).toBe(200);
    expect((await put("real-event")).statusCode).toBe(200);
    database.prepare("UPDATE event_catalogs SET updated_at = ? WHERE event_id = ?").run("2026-01-01T00:00:00.000Z", "real-event");
    database.prepare("UPDATE event_catalogs SET updated_at = ? WHERE event_id = ?").run("2026-01-02T00:00:00.000Z", "demo-event-large");
    const response = await app.inject({ method: "GET", url: "/api/v1/event-catalogs" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ events: [
      { eventId: "demo-event-large", updatedAt: "2026-01-02T00:00:00.000Z" },
      { eventId: "real-event", updatedAt: "2026-01-01T00:00:00.000Z" },
    ] });
  });
});
