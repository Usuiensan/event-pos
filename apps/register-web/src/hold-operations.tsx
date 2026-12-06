import { useEffect, useState } from "react";
import { apiUrl, checkoutApi, CheckoutApiError, type CheckoutDraft, type HoldDto } from "./checkout-api.js";
import { draftHasActiveLines, draftHasClaimedHoldLines } from "./draft-resolution.js";
import { DEFAULT_REASON, ReasonSelect } from "./reason-options.js";

export function HoldOperations({ eventId, registerId, terminalId, draft, isManager, onDraft, onClose, initialReference = "", ensureDraft }: { eventId: string; registerId: string; terminalId: string; draft: CheckoutDraft | null; isManager: boolean; onDraft: (draft: CheckoutDraft) => void; onClose: () => void; initialReference?: string; ensureDraft?: () => Promise<CheckoutDraft | null> }) {
  const [reference,setReference]=useState(""); const [hold,setHold]=useState<HoldDto|null>(null); const [reason,setReason]=useState(DEFAULT_REASON); const [busy,setBusy]=useState(false); const [error,setError]=useState(""); const [message,setMessage]=useState("");
  const storageKey = `event-pos-hold-creation:${JSON.stringify([apiUrl("/api/v1/holds"), eventId, registerId, terminalId])}`;
  useEffect(() => { if (!initialReference) return; setReference(initialReference); setBusy(true); void checkoutApi.findHold(eventId, initialReference).then((found) => { setHold(found); setError(""); }).catch(cause => setError(cause instanceof Error ? cause.message : "取り置きが見つかりません")).finally(() => setBusy(false)); }, [eventId, initialReference]);
  const fromCart = async () => {
    let pending: string | null = null;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      pending = sessionStorage.getItem(storageKey);
      if (!pending) {
        if (!draft || draft.state !== "editing" || draft.payments.length) return setError("支払前の登録明細からのみ取り置きを作成できます");
        if (draftHasClaimedHoldLines(draft)) return setError("受取会計の登録明細は取り置きにできません");
        if (!draftHasActiveLines(draft)) return setError("取り置きにする商品がありません");
        pending = JSON.stringify({ draftId: draft.draftId, version: draft.version });
        sessionStorage.setItem(storageKey, pending);
      }
      const source = JSON.parse(pending) as Pick<CheckoutDraft, "draftId" | "version">;
      const { draft: canceledDraft, ...created } = await checkoutApi.createHold({ eventId, registerId, terminalId, ...source });
      if (sessionStorage.getItem(storageKey) === pending) sessionStorage.removeItem(storageKey);
      setHold(created);
      setMessage(`取り置き票 ${created.publicReferenceDisplay} を発行しました`);
      onDraft(canceledDraft);
    } catch (cause) {
      if (cause instanceof CheckoutApiError && [400, 404, 409].includes(cause.status) && cause.code !== "CHECKOUT_API_ERROR"
        && sessionStorage.getItem(storageKey) === pending) sessionStorage.removeItem(storageKey);
      setError(cause instanceof Error ? cause.message : "取り置き作成に失敗しました");
    } finally {
      setBusy(false);
    }
  };
  const find=async()=>{if(!reference.trim())return;setBusy(true);try{setHold(await checkoutApi.findHold(eventId,reference.trim()));setError("");}catch(cause){setError(cause instanceof Error?cause.message:"取り置きが見つかりません");}finally{setBusy(false);}};
  const claim=async()=>{if(!hold)return setError("先に受取会計用の登録明細を開始してください");setBusy(true);try{const current=ensureDraft?await ensureDraft():draft;if(!current)return setError("先に受取会計用の登録明細を開始してください");onDraft(await checkoutApi.claimHold(hold.holdId,current.draftId,current.version));setHold({...hold,state:"claimed"});setMessage("取り置き明細を会計へ追加しました");}catch(cause){setError(cause instanceof Error?cause.message:"受取会計に追加できません");}finally{setBusy(false);}};
  const managerAction=async(kind:"release"|"reprint"|"carry")=>{if(!hold||!isManager)return;setBusy(true);try{if(kind==="release"){const result=await checkoutApi.releaseHold(hold.holdId,reason);setHold({...hold,state:result.state});}else if(kind==="reprint")await checkoutApi.reprintHold(hold.holdId,terminalId,reason); else if(hold.state==="active") {const result=await checkoutApi.requestHoldCarryover(hold.holdId,terminalId);setHold({...hold,state:result.state});} else { const current=await checkoutApi.getCurrentBusinessSession(eventId);if(!current.session)throw new Error("繰越先の営業を開局してください");const result=await checkoutApi.carryHold(hold.holdId,current.session.businessSessionId,terminalId);setHold({...hold,state:result.state});}setMessage(kind==="release"?"取り置きを解除しました":kind==="reprint"?"同じ番号で再印刷しました":hold.state==="active"?"翌営業への繰越を予約しました。閉局後に新営業で有効化してください":"現在の営業へ繰り越しました");}catch(cause){setError(cause instanceof Error?cause.message:"操作に失敗しました");}finally{setBusy(false);}};
  return <div className="modal-backdrop"><section className="return-operations"><header><div><h2>取り置き</h2><p>票の印刷失敗・結果不明でも予約と受付番号は保持されます。</p></div><button onClick={onClose}>閉じる</button></header><div><button disabled={busy} onClick={()=>void fromCart()}>{sessionStorage.getItem(storageKey) ? "取り置き結果を確認" : "現在の登録明細を取り置き"}</button></div><div className="return-search"><label>受付番号／Code 128<input value={reference} onChange={event=>setReference(event.target.value)} /></label><button disabled={busy} onClick={()=>void find()}>検索・読取</button></div>{hold&&<div className="return-confirm"><h3>{hold.publicReferenceDisplay}</h3><p>{hold.lines.map(line=>`${line.name} × ${line.quantity}`).join("、")}</p><button disabled={busy||hold.state!=="active"} onClick={()=>void claim()}>受取会計へ追加</button>{isManager&&<><label>責任者理由<ReasonSelect value={reason} onChange={setReason} /></label><button disabled={busy} onClick={()=>void managerAction("reprint")}>同じ番号で再印刷</button><button disabled={busy||hold.state!=="active"} onClick={()=>void managerAction("release")}>取り置きを解除</button><button disabled={busy||!(hold.state==="active"||hold.state==="carried")} onClick={()=>void managerAction("carry")}>{hold.state==="carried"?"現在の営業へ繰越を有効化":"翌営業へ繰越予約"}</button></>}</div>}{message&&<p>{message}</p>}{error&&<p role="alert" className="return-error">{error}</p>}</section></div>;
}
