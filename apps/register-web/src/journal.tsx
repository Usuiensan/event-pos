import { useEffect, useRef, useState } from "react";
import { parseDatedPublicReference } from "@event-pos/contracts";
import { checkoutApi, type JournalDetailDto, type JournalEntryDto, type PrintJobDto } from "./checkout-api.js";

const yen = (value: number) => `${value.toLocaleString("ja-JP")}円`;
const typeLabel = (type: string) => type === "return" ? "返品" : "売上";
const printJobLabel = (job: { documentType: string; kind?: string }) => {
  if (!job.kind) return job.documentType;
  const base = job.documentType === "receipt" ? "レシート" : job.documentType;
  return `${base}${job.kind === "original" ? "（初回）" : job.kind === "reprint" ? "（再印刷）" : ""}`;
};
// 送信中（PrinterHost への応答待ち）は送信結果がまだ判定できないため、
// 未送信とは区別して「送信中（結果判定中）」と表示する（F-150）。
const printJobStateLabel = (job: { state: string; deliveryCertainty?: string | null }) =>
  job.state === "sending" ? "送信中（結果判定中）" : `${job.state}${job.deliveryCertainty ? `（${job.deliveryCertainty}）` : ""}`;

export function Journal({ eventId, initialDate, initialReference = "", onClose, onReprint, onReceipt, onReturn }: { eventId: string; initialDate: string; initialReference?: string; onClose: () => void; onReprint: (transactionId: string, reference: string, printJob: PrintJobDto | null) => void; onReceipt: (transactionId: string) => void; onReturn: (reference: string) => void }) {
  const [date, setDate] = useState(initialDate); const [entries, setEntries] = useState<JournalEntryDto[]>([]); const [selected, setSelected] = useState<JournalEntryDto | null>(null); const [detail, setDetail] = useState<JournalDetailDto | null>(null); const [reference, setReference] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const dateRef = useRef<HTMLInputElement>(null); const listRef = useRef<HTMLDivElement>(null); const detailRequestRef = useRef(0);
  const detailTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopDetailRefresh = () => {
    detailRequestRef.current += 1;
    clearTimeout(detailTimerRef.current);
    detailTimerRef.current = undefined;
  };
  const closeDetail = () => { stopDetailRefresh(); setDetail(null); setSelected(null); };
  const close = () => { stopDetailRefresh(); onClose(); };
  const load = async () => {
    closeDetail();
    const request = detailRequestRef.current;
    setBusy(true);
    setError("");
    try {
      const result = await checkoutApi.getJournal(eventId, date);
      setEntries(result.transactions);
    } catch (cause) {
      if (detailRequestRef.current === request) setError(cause instanceof Error ? cause.message : "ジャーナルを取得できません");
    } finally {
      if (detailRequestRef.current === request) setBusy(false);
    }
  };
  const open = async (entry: JournalEntryDto) => {
    stopDetailRefresh();
    const request = detailRequestRef.current;
    const { transactionId } = entry;
    const isCurrent = () => detailRequestRef.current === request;
    const refresh = async () => {
      detailTimerRef.current = undefined;
      try {
        const result = await checkoutApi.getJournalDetail(transactionId);
        if (isCurrent() && result.header.transactionId === transactionId) setDetail(result);
      } catch {
        // 前回の詳細を表示したまま、次の取得を待つ。
      }
      if (isCurrent()) detailTimerRef.current = setTimeout(refresh, 2_000);
    };

    setSelected(entry);
    setBusy(true);
    setError("");
    try {
      const result = await checkoutApi.getJournalDetail(transactionId);
      if (!isCurrent() || result.header.transactionId !== transactionId) return;
      setDetail(result);
      detailTimerRef.current = setTimeout(refresh, 2_000);
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : "取引詳細を取得できません");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  const lookup = async (input = reference) => {
    const scanned = input.trim().replace(/^PS14/, "");
    if (!scanned) return;
    const request = detailRequestRef.current;
    const dated = parseDatedPublicReference(scanned);
    const normalized = dated ? dated.publicReference : scanned;
    setReference(normalized);
    setBusy(true);
    setError("");
    try {
      const result = await checkoutApi.lookupJournal(eventId, scanned);
      if (detailRequestRef.current !== request) return;
      const found = entries.find((entry) => entry.transactionId === result.transactionId);
      await open(found ?? { transactionId: result.transactionId, publicReference: normalized, type: "sale", createdAt: "", registerId: "", staffId: "", lineCount: 0, itemCount: 0, totalYen: 0, paymentKind: null });
    } catch (cause) {
      if (detailRequestRef.current === request) setError(cause instanceof Error ? cause.message : "受付番号を検索できません");
    } finally {
      if (detailRequestRef.current === request) setBusy(false);
    }
  };
  useEffect(() => {
    dateRef.current?.focus();
    void load();
    if (initialReference) {
      setReference(initialReference);
      void lookup(initialReference);
    }
    return stopDetailRefresh;
  }, []);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); if (detail) { closeDetail(); } else close(); return; } if (detail || document.activeElement?.tagName === "INPUT") return; if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); const next = Math.max(0, Math.min(entries.length - 1, (selected ? entries.findIndex((item) => item.transactionId === selected.transactionId) : -1) + (event.key === "ArrowDown" ? 1 : -1))); if (entries[next]) { setSelected(entries[next]); listRef.current?.querySelectorAll<HTMLElement>("[data-journal-entry]")[next]?.focus(); } } if (event.key === "Enter" && selected) { event.preventDefault(); void open(selected); } }; window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey); }, [detail, entries, selected]);
  return <div className="modal-backdrop journal-layer"><section className="journal-modal" aria-label="ジャーナル参照"><header><h2>ジャーナル参照</h2><button type="button" onClick={close}>閉じる</button></header>{!detail ? <><div className="journal-search"><label>日付<input ref={dateRef} type="date" value={date} onChange={(event) => setDate(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void load(); } }} /></label><label>受付番号<input value={reference} onChange={(event) => setReference(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void lookup(); } }} placeholder="スキャンまたは入力" /></label><button type="button" disabled={busy} onClick={() => void load()}>再読込</button></div><p className="journal-hint">日付でEnter：再読込 ／ 受付番号でEnter：検索 ／ ↑↓：移動 ／ Enter：詳細 ／ Esc：閉じる</p><div ref={listRef} className="journal-list" role="listbox" aria-label="取引一覧">{entries.map((entry) => <button type="button" key={entry.transactionId} data-journal-entry tabIndex={selected?.transactionId === entry.transactionId ? 0 : -1} className={selected?.transactionId === entry.transactionId ? "journal-selected" : ""} onClick={() => void open(entry)}><span>{entry.createdAt ? new Date(entry.createdAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }) : "—"}</span><strong>{entry.publicReference}</strong><span>{typeLabel(entry.type)}</span><span>{entry.itemCount}点</span><span>{yen(entry.totalYen)}</span><span>{entry.registerId}</span></button>)}{!entries.length && !busy && <p>該当する取引はありません。</p>}</div></> : <><div className="journal-detail"><h3>{detail.header.publicReference}（{typeLabel(detail.header.type)}）</h3><p>時刻 {new Date(detail.header.createdAt).toLocaleString("ja-JP")} ／ レジ {detail.header.registerId} ／ 担当 {detail.header.staffId}</p>{detail.header.reasonText && <p>理由：{detail.header.reasonText}</p>}<h4>明細</h4>{detail.lines.map((line, index) => <p key={index}>{line.name}　{line.quantity}点 × {yen(line.priceInclTax)} = {yen(line.netYen)}</p>)}<h4>値引・支払・税</h4><p>{detail.discounts.length ? detail.discounts.map((discount) => `${discount.label} ${discount.amountYen < 0 ? "+" : "-"}${yen(Math.abs(discount.amountYen))}`).join("／") : "値引なし"}</p><p>{detail.payments.map((payment) => `${payment.methodName} ${yen(payment.amountYen)}`).join("／") || "支払情報なし"}</p><p>{detail.taxSummaries.map((tax) => `${tax.taxRateBps / 100}%税 ${yen(tax.taxAmountYen)}`).join("／") || "税情報なし"}</p><h4>印刷状態</h4>{detail.printJobs.map((job) => <p key={job.jobId}>{printJobLabel(job)}：{printJobStateLabel(job)}</p>)}<p>発行済み領収書：{detail.hasOfficialReceipt ? "あり" : "なし"}</p></div><div className="journal-actions"><button type="button" onClick={() => onReprint(detail.header.transactionId, detail.header.publicReference, (detail.printJobs.find((job) => job.documentType === "receipt") as PrintJobDto | undefined) ?? null)}>再印刷</button><button type="button" onClick={() => onReceipt(detail.header.transactionId)}>領収書を発行</button><button type="button" onClick={() => onReturn(detail.header.publicReference)}>返品へ</button><button type="button" onClick={() => closeDetail()}>一覧へ</button></div></>}</section></div>;
}
