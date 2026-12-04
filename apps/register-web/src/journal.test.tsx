import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { openRegisterForTest } from "../../server/src/test-support.js";
import { checkoutApi } from "./checkout-api.js";
import { Journal } from "./journal.js";

// F-152: 取引詳細の応答が逆順に届いても、表示中の会計と領収書の発行先が
// 食い違う欠陥の回帰テスト。useRef も useState と同じく描画をまたいで保持する
// モックにし、古い詳細応答の破棄まで検証する。
const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0, effects: [] as Array<() => void> }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: (effect: () => void) => { hooks.effects.push(effect); },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.states)) hooks.states[index] = { current: initial };
      return hooks.states[index] as { current: unknown };
    },
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.states)) hooks.states[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const setState = (next: unknown) => { hooks.states[index] = typeof next === "function" ? (next as (prev: unknown) => unknown)(hooks.states[index]) : next; };
      return [hooks.states[index], setState];
    },
  };
});

type Button = { children: ReactNode; onClick: () => void; disabled?: boolean; "data-journal-entry"?: boolean };
function buttons(nodes: ReactNode): Button[] {
  return Children.toArray(nodes).flatMap((node) => {
    if (!isValidElement<Button>(node)) return [];
    return node.type === "button" ? [node.props] : buttons(node.props.children);
  });
}

beforeEach(() => {
  hooks.states.length = 0;
  hooks.cursor = 0;
  hooks.effects.length = 0;
});

async function setupTwoSales() {
  const db = openDatabase();
  const app = buildApp({ database: db });
  const eventId = "journal-receipt-selection";
  const businessDate = "2026-12-04";
  const registerId = "register-1";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const result = await app.inject({ url, method: (init.method ?? "GET") as "GET" | "POST" | "PUT", headers: init.headers as Record<string, string>, payload: init.body as string });
    return new Response(result.body, { status: result.statusCode });
  });
  await checkoutApi.saveCatalog(eventId, {
    eventId, quickEntries: [], products: [
      { productCode: "BOOK-A", name: "商品A", priceInclTax: 110, taxRate: 10, saleState: "on_sale" },
      { productCode: "BOOK-B", name: "商品B", priceInclTax: 330, taxRate: 10, saleState: "on_sale" },
    ],
  });
  await openRegisterForTest(app, eventId, businessDate, registerId);
  const sale = async (productCode: string, amount: number) => {
    const draft = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const lined = await checkoutApi.addLine(draft.draftId, draft.version, productCode);
    const paid = await checkoutApi.addPayment(lined.draftId, lined.version, { kind: "cash", tenderedYen: amount });
    return checkoutApi.finalize(paid.draftId, paid.version, `sale-${productCode}`);
  };
  const first = await sale("BOOK-A", 110);
  const second = await sale("BOOK-B", 330);
  return { app, eventId, businessDate, first, second };
}

function openJournal(eventId: string, businessDate: string, onReceipt: (transactionId: string) => void) {
  const render = () => {
    hooks.cursor = 0;
    hooks.effects.length = 0;
    return Journal({ eventId, initialDate: businessDate, onClose: vi.fn(), onReceipt, onReprint: vi.fn(), onReturn: vi.fn() });
  };
  render();
  hooks.effects[0]!();
  return render;
}

function entryButtons(render: () => ReactNode) {
  return buttons(render()).filter((button) => button["data-journal-entry"] === true);
}

function entryByReference(render: () => ReactNode, reference: string) {
  return entryButtons(render).find((button) =>
    Children.toArray(button.children).some((child) => isValidElement<{ children: ReactNode }>(child)
      && child.type === "strong" && child.props.children === reference));
}

it("取引詳細の応答が逆順になっても、表示と領収書の発行先は同じ取引になる（F-152）", async () => {
  const { app, eventId, businessDate, first, second } = await setupTwoSales();
  const firstDetailUrl = `/api/v1/transactions/${first.transactionId}/journal`;
  const secondDetailUrl = `/api/v1/transactions/${second.transactionId}/journal`;
  let resolveFirstDetail!: () => void;
  const delayFirstDetail = new Promise<void>((resolve) => { resolveFirstDetail = resolve; });
  const fetchStub = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === firstDetailUrl) await delayFirstDetail;
    return fetchStub(url, init);
  });
  try {
    const onReceipt = vi.fn();
    const render = openJournal(eventId, businessDate, onReceipt);
    await vi.waitFor(() => expect(entryButtons(render)).toHaveLength(2));

    entryByReference(render, first.publicReferenceDisplay)!.onClick();
    entryByReference(render, second.publicReferenceDisplay)!.onClick();
    await vi.waitFor(() => expect(renderToStaticMarkup(render())).toContain("商品B"));
    resolveFirstDetail();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const detail = render();
    const markup = renderToStaticMarkup(detail);
    expect(markup).toContain(second.publicReferenceDisplay);
    expect(markup).toContain("330円");
    expect(markup).not.toContain("商品A");
    buttons(detail).find((button) => button.children === "領収書を発行")!.onClick();
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith(second.transactionId);
    const receipt = await checkoutApi.createOfficialReceipt(onReceipt.mock.calls[0]![0], { terminalId: "register-1" });
    expect(receipt.amountYen).toBe(330);
  } finally {
    resolveFirstDetail();
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("詳細の取得中に一覧を再読込すると、遅れて届いた古い詳細は表示されない（F-152）", async () => {
  const { app, eventId, businessDate, first } = await setupTwoSales();
  const firstDetailUrl = `/api/v1/transactions/${first.transactionId}/journal`;
  let resolveFirstDetail!: () => void;
  const delayFirstDetail = new Promise<void>((resolve) => { resolveFirstDetail = resolve; });
  const fetchStub = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === firstDetailUrl) await delayFirstDetail;
    return fetchStub(url, init);
  });
  try {
    const render = openJournal(eventId, businessDate, vi.fn());
    await vi.waitFor(() => expect(entryButtons(render)).toHaveLength(2));

    entryByReference(render, first.publicReferenceDisplay)!.onClick();
    buttons(render()).find((button) => button.children === "再読込")!.onClick();
    resolveFirstDetail();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(renderToStaticMarkup(render())).not.toContain("商品A");
    expect(entryButtons(render)).toHaveLength(2);
  } finally {
    resolveFirstDetail();
    vi.unstubAllGlobals();
    await app.close();
  }
});
