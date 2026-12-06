import { describe, expect, it } from "vitest";
import type { CheckoutDraft } from "./checkout-api.js";
import { draftMatchesBusiness, projectionSessionSwitch, shouldApplyDraft, shouldApplyProjection } from "./state-version.js";

describe("REST状態の巻き戻り防止", () => {
  it("開局中の同じイベント・営業日・セッション番号の下書きだけを引き継ぐ", () => {
    const draft = { eventId: "event", businessDate: "2026-08-03", sessionNo: 1 };
    const business = { ...draft, state: "open" } as const;
    expect(draftMatchesBusiness(draft, business)).toBe(true);
    for (const change of [{ eventId: "other" }, { businessDate: "2026-08-04" }, { sessionNo: 2 }, { state: "closed" }] as const) {
      expect(draftMatchesBusiness(draft, { ...business, ...change })).toBe(false);
    }
    expect(draftMatchesBusiness(draft, null)).toBe(false);
  });
  it("終端状態から古いアクティブdraftへの呼戻しを適用する", () => {
    const current = { draftId: "draft-current", state: "canceled", createdAt: "2026-08-03T00:00:00.000Z" } as never;
    const incoming = { draftId: "draft-parked", state: "editing", createdAt: "2026-08-02T00:00:00.000Z" } as never;
    expect(shouldApplyDraft(current, incoming)).toBe(true);
  });

  it("古い別draftは従来どおり拒否する", () => {
    const current = { draftId: "draft-current", state: "editing", createdAt: "2026-08-03T00:00:00.000Z" } as never;
    const incoming = { draftId: "draft-old", state: "editing", createdAt: "2026-08-02T00:00:00.000Z" } as never;
    expect(shouldApplyDraft(current, incoming)).toBe(false);
  });

  it.each(["editing", "payment", "finalizing"] as const)("保留表示中に届いた別のアクティブな会計 (%s) は更新時刻で比較する（F-171）", (state) => {
    const parked = { draftId: "B", state: "parked", version: 3, createdAt: "2026-08-02T00:02:00.000Z", updatedAt: "2026-08-02T00:03:00.000Z" } as CheckoutDraft;
    const recalled = { draftId: "A", state, version: 4, createdAt: "2026-08-02T00:00:00.000Z", updatedAt: "2026-08-02T00:04:00.000Z" } as CheckoutDraft;

    expect(shouldApplyDraft(parked, recalled)).toBe(true);
    expect(shouldApplyDraft(parked, { ...recalled, updatedAt: parked.updatedAt })).toBe(true);
    expect(shouldApplyDraft(parked, { ...recalled, updatedAt: "2026-08-02T00:01:00.000Z" })).toBe(false);
    expect(shouldApplyDraft(recalled, parked)).toBe(false);
    expect(shouldApplyDraft(recalled, { ...recalled, state: "parked", version: 3 })).toBe(false);
  });

  it("遅れて届いた古いdraft versionを拒否する", () => {
    const current = { draftId: "draft-1", state: "editing", version: 5, createdAt: "2026-08-02T00:00:00.000Z" } as never;
    expect(shouldApplyDraft(current, { draftId: "draft-1", state: "editing", version: 4, createdAt: "2026-08-02T00:00:00.000Z" } as never)).toBe(false);
    expect(shouldApplyDraft(current, { draftId: "draft-1", state: "editing", version: 6, createdAt: "2026-08-02T00:00:00.000Z" } as never)).toBe(true);
  });

  it.each(["canceled", "completed"] as const)("呼戻した会計の確定前後に別下書き (%s) が届いても表示を維持する", (state) => {
    const payment = { draftId: "recalled", state: "payment", version: 6, createdAt: "2026-08-02T00:00:00.000Z" } as CheckoutDraft;
    const completed = { ...payment, state: "completed", version: 7, updatedAt: "2026-08-04T00:00:00.000Z" } as const;
    const other = { draftId: "other", state, version: 3, createdAt: "2026-08-03T00:00:00.000Z", updatedAt: "2026-08-03T00:00:00.000Z" } as CheckoutDraft;

    expect(shouldApplyDraft(payment, other)).toBe(false);
    expect(shouldApplyDraft(payment, completed)).toBe(true);
    expect(shouldApplyDraft(completed, other)).toBe(false);
  });

  it("別の完了会計は作成日時やversionにかかわらず確定日時で比較する（F-112）", () => {
    const displayed = { draftId: "first-sale", state: "completed", version: 8, createdAt: "2026-08-02T00:02:00.000Z", updatedAt: "2026-08-02T00:03:00.000Z" } as CheckoutDraft;
    const incoming = { draftId: "second-sale", state: "completed", version: 4, createdAt: "2026-08-02T00:01:00.000Z", updatedAt: "2026-08-02T00:04:00.000Z" } as CheckoutDraft;

    expect(shouldApplyDraft(displayed, incoming)).toBe(true);
    expect(shouldApplyDraft(incoming, displayed)).toBe(false);
    expect(shouldApplyDraft(displayed, { ...incoming, updatedAt: displayed.updatedAt })).toBe(true);
  });

  it("完了表示中でも確定時刻以降の別会計の保留・中止はサーバーの最新状態として適用する（F-156）", () => {
    const displayed = { draftId: "first-sale", state: "completed", version: 8, createdAt: "2026-08-02T00:02:00.000Z", updatedAt: "2026-08-02T00:03:00.000Z" } as CheckoutDraft;
    const parked = { draftId: "second-sale", state: "parked", version: 3, createdAt: "2026-08-02T00:04:00.000Z", updatedAt: "2026-08-02T00:05:00.000Z" } as CheckoutDraft;
    const canceled = { ...parked, state: "canceled" } as CheckoutDraft;

    expect(shouldApplyDraft(displayed, parked)).toBe(true);
    expect(shouldApplyDraft(displayed, canceled)).toBe(true);
    // 同等時刻はサーバー側の選択順（保留・中止優先）に従う。
    expect(shouldApplyDraft(displayed, { ...parked, updatedAt: displayed.updatedAt })).toBe(true);
    // 確定より古い別会計は遅れて届いた応答として捨てる。
    expect(shouldApplyDraft(displayed, { ...parked, updatedAt: "2026-08-02T00:02:30.000Z" })).toBe(false);
    expect(shouldApplyDraft(displayed, { ...canceled, updatedAt: "2026-08-02T00:02:30.000Z" })).toBe(false);
  });

  it("会計完了後に届いた同じ下書きの支払中応答を拒否する", () => {
    const payment = { draftId: "recalled", state: "payment", version: 6, createdAt: "2026-08-02T00:00:00.000Z" } as CheckoutDraft;
    const completed = { ...payment, state: "completed", version: 7 } as const;

    expect(shouldApplyDraft(completed, payment)).toBe(false);
  });

  it("低帯域で前後した顧客projectionをversionで拒否する", () => {
    expect(shouldApplyProjection(8, { version: 7 })).toBe(false);
    expect(shouldApplyProjection(8, { version: 8 })).toBe(true);
    expect(shouldApplyProjection(8, { version: 9 })).toBe(true);
  });

  it("顧客projectionは営業の切り替えで基準をリセットし、遅れた前営業の応答を捨てる (F-087)", () => {
    const first = { cashSessionId: "checkout:event:2026-08-02:register-1", sessionOrder: "000001:2026-08-02" };
    const second = { cashSessionId: "checkout:event:2026-08-02:2:register-1", sessionOrder: "000002:2026-08-02" };
    expect(projectionSessionSwitch(null, first)).toBe("newer");
    expect(projectionSessionSwitch(first, first)).toBe("same");
    expect(projectionSessionSwitch(first, second)).toBe("newer");
    expect(projectionSessionSwitch(second, first)).toBe("older");
    expect(projectionSessionSwitch(first, {})).toBe("unknown");
    expect(projectionSessionSwitch(null, {})).toBe("unknown");
  });

  it("顧客projectionは営業日が前へ戻る再開局でも新しい営業を新しいと判定する (F-131)", () => {
    const first = { cashSessionId: "checkout:event:2026-12-02:register-1", sessionOrder: "000001:2026-12-02" };
    const second = { cashSessionId: "checkout:event:2026-12-01:2:register-1", sessionOrder: "000002:2026-12-01" };
    expect(projectionSessionSwitch(first, second)).toBe("newer");
    expect(projectionSessionSwitch(second, first)).toBe("older");
  });
});
