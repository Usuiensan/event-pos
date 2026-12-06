export type AutoDiscountRule = {
  id: string;
  label: string;
  requiredProducts: Array<{ productCode: string; quantity: number }>;
  discountYen: number;
  priority?: number;
};

type AutoDiscountLine = { productCode: string; priceInclTax: number; quantity: number };
type Candidate = { rule: AutoDiscountRule; applications: number };
export type AppliedAutoDiscount = Candidate & {
  discountYen: number;
  targets: Array<{ lineIndex: number; quantity: number; grossYen: number }>;
};

function canApply(remaining: Map<string, number>, rule: AutoDiscountRule): boolean {
  return rule.requiredProducts.every((item) => (remaining.get(item.productCode) ?? 0) >= item.quantity);
}

function apply(remaining: Map<string, number>, rule: AutoDiscountRule): Map<string, number> {
  const next = new Map(remaining);
  for (const item of rule.requiredProducts) next.set(item.productCode, (next.get(item.productCode) ?? 0) - item.quantity);
  return next;
}

function signature(candidates: Candidate[]): string {
  return candidates.map((candidate) => `${candidate.rule.priority ?? 0}:${candidate.rule.id}:${candidate.applications}`).join("|");
}

function evaluateCandidate(lines: readonly AutoDiscountLine[], candidates: Candidate[]): AppliedAutoDiscount[] {
  const unallocatedQuantities = lines.map((line) => line.quantity);
  // ルールの初出順で、そのルールの全適用回数分をまとめて割り当てる。
  return candidates.map(({ rule, applications }) => {
    const required = new Map(rule.requiredProducts.map((item) => [item.productCode, item.quantity * applications]));
    const targets: AppliedAutoDiscount["targets"] = [];
    let targetYen = 0;
    for (const [lineIndex, line] of lines.entries()) {
      const needed = required.get(line.productCode) ?? 0;
      const available = unallocatedQuantities[lineIndex]!;
      const quantity = Math.min(available, needed);
      if (quantity === 0) continue;
      required.set(line.productCode, needed - quantity);
      unallocatedQuantities[lineIndex] = available - quantity;
      const grossYen = line.priceInclTax * quantity;
      targets.push({ lineIndex, quantity, grossYen });
      targetYen += grossYen;
    }
    return { rule, applications, discountYen: Math.min(rule.discountYen * applications, targetYen), targets };
  });
}

/** Finds the largest effective discount by assigning quantities in the supplied line order. */
export function calculateAutoDiscounts(lines: readonly AutoDiscountLine[], rules: readonly AutoDiscountRule[]): AppliedAutoDiscount[] {
  if (rules.length === 0 || lines.length === 0) return [];
  const quantities = lines.reduce((map, line) => map.set(line.productCode, (map.get(line.productCode) ?? 0) + line.quantity), new Map<string, number>());
  const sortedRules = [...rules].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id));
  let best: AppliedAutoDiscount[] = [];
  let bestYen = 0;
  const search = (remaining: Map<string, number>, candidates: Candidate[], configuredYen: number) => {
    if (configuredYen >= bestYen) {
      const applied = evaluateCandidate(lines, candidates);
      const effectiveYen = applied.reduce((sum, discount) => sum + discount.discountYen, 0);
      if (effectiveYen > bestYen || (effectiveYen === bestYen && signature(candidates) < signature(best))) {
        bestYen = effectiveYen;
        best = applied;
      }
    }
    for (const rule of sortedRules) {
      if (!canApply(remaining, rule)) continue;
      const next = candidates.map((candidate) => candidate.rule.id === rule.id ? { ...candidate, applications: candidate.applications + 1 } : candidate);
      if (!next.some((candidate) => candidate.rule.id === rule.id)) next.push({ rule, applications: 1 });
      search(apply(remaining, rule), next, configuredYen + rule.discountYen);
    }
  };
  search(quantities, [], 0);
  return best;
}
