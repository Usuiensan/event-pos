import type { BusinessSessionDto, CheckoutDraft, CustomerProjection } from "./checkout-api.js";

export function isActiveDraft(state: CheckoutDraft["state"]): boolean {
  return state === "editing" || state === "payment" || state === "finalizing";
}

export function draftMatchesBusiness(
  draft: Pick<CheckoutDraft, "eventId" | "businessDate" | "sessionNo">,
  business: Pick<BusinessSessionDto, "eventId" | "businessDate" | "sessionNo" | "state"> | null,
): boolean {
  return business?.state === "open" && draft.eventId === business.eventId
    && draft.businessDate === business.businessDate && draft.sessionNo === business.sessionNo;
}

export function shouldApplyDraft(current: CheckoutDraft | null, incoming: CheckoutDraft): boolean {
  if (!current) return true;
  if (current.draftId === incoming.draftId) return incoming.version >= current.version;
  if (current.state === "completed" && incoming.state === "completed") {
    // 同時刻ならレジ別GETが売上の登録順で選んだ会計を適用する。
    return incoming.updatedAt >= current.updatedAt;
  }
  const incomingActive = isActiveDraft(incoming.state);
  if (incomingActive && current.state === "parked") {
    // 同時刻ならレジ別GETが優先したアクティブな下書きを適用する。
    return incoming.updatedAt >= current.updatedAt;
  }
  if (!incomingActive && isActiveDraft(current.state)) return false;
  if (!incomingActive && current.state === "completed") {
    // サーバーが正（F-156）。完了表示中でも、レジ別取得が選んだ別会計の保留・中止は
    // サーバーの最新状態として即時に反映する。同等時刻はサーバー側の選択順
    // （保留・中止優先）に従い、それより古い別会計は遅れて届いた応答として捨てる。
    return incoming.updatedAt >= current.updatedAt;
  }
  if (incomingActive && (current.state === "canceled" || current.state === "completed")) return true;
  return incoming.createdAt >= current.createdAt;
}

export function shouldApplyProjection(currentVersion: number, incoming: Pick<CustomerProjection, "version">): boolean {
  return incoming.version >= currentVersion;
}

// 顧客表示の射影が属する営業の識別情報。sessionOrder は「営業番号
// （ゼロ埋め）:営業日」で、新しい営業ほど大きい。営業日が前へ戻る再開局でも
// 作成順を保つため、営業番号を主キーにする（F-131）。現金セッションIDだけでは新旧が分からない。
// exactOptionalPropertyTypes のため undefined の代入可を明示する。
export type ProjectionSession = { cashSessionId?: string | undefined; sessionOrder?: string | undefined };

export function projectionSessionSwitch(
  current: ProjectionSession | null,
  incoming: ProjectionSession,
): "same" | "newer" | "older" | "unknown" {
  if (!incoming.cashSessionId || !incoming.sessionOrder) return "unknown";
  if (!current?.cashSessionId || !current.sessionOrder) return "newer";
  if (incoming.cashSessionId === current.cashSessionId) return "same";
  return incoming.sessionOrder > current.sessionOrder ? "newer" : "older";
}
