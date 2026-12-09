export const cashDenominations = [1, 5, 10, 50, 100, 500, 1000, 2000, 5000, 10000] as const;
export type CashDenomination = typeof cashDenominations[number];
export type CashCount = { denomination: CashDenomination; quantity: number };
export type CashCheckKind = "opening" | "interim" | "closing";
export type CashCheck = { sessionId: string; kind: CashCheckKind; counted: CashCount[]; theoreticalYen: number; carryoverYen?: number; countedYen: number; differenceYen: number; actorId?: string; terminalId?: string; createdAt: string };

export function calculateCashActual(counted: CashCount[]): number {
  const seen = new Set<number>();
  return counted.reduce((total, item) => {
    if (!cashDenominations.includes(item.denomination) || !Number.isSafeInteger(item.quantity) || item.quantity < 0 || seen.has(item.denomination)) throw new Error("現金実査の金種または枚数が不正です");
    seen.add(item.denomination);
    const nextTotal = total + item.denomination * item.quantity;
    if (!Number.isSafeInteger(nextTotal)) throw new Error("現金実査額が安全な整数の範囲を超えています");
    return nextTotal;
  }, 0);
}

export function createCashCheck(input: Omit<CashCheck, "countedYen" | "differenceYen" | "createdAt"> & { createdAt?: string }): CashCheck {
  if (!input.sessionId || !Number.isSafeInteger(input.theoreticalYen)) throw new Error("現金実査のセッションまたは理論有高が不正です");
  // 理論現金は出金・現金返品などで負になり得る。中間点検・精算では負の理論現金を過不足として記録できる。準備金登録（opening）は従来どおり負を拒否する。
  if (input.kind === "opening" && input.theoreticalYen < 0) throw new Error("現金実査のセッションまたは理論有高が不正です");
  const countedYen = calculateCashActual(input.counted);
  const carryoverYen = input.carryoverYen ?? 0;
  if (!Number.isSafeInteger(carryoverYen) || carryoverYen < 0) throw new Error("翌日残し額が不正です");
  if (input.kind === "closing" && carryoverYen > countedYen) throw new Error("翌日残し額が実査額を超えています");
  const differenceYen = countedYen - input.theoreticalYen;
  if (!Number.isSafeInteger(differenceYen)) throw new Error("現金過不足が安全な整数の範囲を超えています");
  return { ...input, carryoverYen, countedYen, differenceYen, createdAt: input.createdAt ?? new Date().toISOString() };
}
