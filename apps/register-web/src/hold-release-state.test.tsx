import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { openRegisterForTest } from "../../server/src/test-support.js";
import { checkoutApi, type CheckoutDraft } from "./checkout-api.js";
import { HoldOperations } from "./hold-operations.js";

// F-132: 解除などの成功後に表示中の取り置き状態が更新されず、終端状態への
// 再操作ボタンが有効なまま残る欠陥の回帰テスト。useState を状態保持モックにし、
// 操作のたびにコンポーネントを再描画してボタンの有効・無効を確認する。
const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0 }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: () => undefined,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.states)) hooks.states[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const setState = (next: unknown) => { hooks.states[index] = typeof next === "function" ? (next as (prev: unknown) => unknown)(hooks.states[index]) : next; };
      return [hooks.states[index], setState];
    },
  };
});

type ButtonProps = { children: ReactNode; onClick: () => void; disabled: boolean };
function findButton(nodes: ReactNode, label: string): ButtonProps | undefined {
  for (const node of Children.toArray(nodes)) {
    if (!isValidElement<ButtonProps>(node)) continue;
    if (node.type === "button" && node.props.children === label) return node.props;
    const nested = findButton(node.props.children, label);
    if (nested) return nested;
  }
  return undefined;
}
function findInput(nodes: ReactNode): { onChange: (event: { target: { value: string } }) => void } | undefined {
  for (const node of Children.toArray(nodes)) {
    if (!isValidElement<{ children: ReactNode; onChange: (event: { target: { value: string } }) => void }>(node)) continue;
    if (node.type === "input") return node.props;
    const nested = findInput(node.props.children);
    if (nested) return nested;
  }
  return undefined;
}

it("取り置きを解除すると表示中の状態が解除済みになり、終端操作ボタンが無効化される (F-132)", async () => {
  const db = openDatabase();
  const app = buildApp({ database: db });
  const eventId = "hold-release-state";
  const registerId = "register-1";
  const businessDate = "2026-12-02";
  const productCode = "BOOK";
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = (init.method ?? "GET") as "GET" | "POST" | "DELETE" | "PUT";
    const response = await app.inject({ url, method, headers: init.headers as Record<string, string>, payload: init.body as string });
    return new Response(response.body, { status: response.statusCode });
  });
  try {
    await checkoutApi.saveCatalog(eventId, {
      eventId, quickEntries: [],
      products: [{ productCode, name: "新刊", priceInclTax: 500, taxRate: 10, saleState: "on_sale", inventory: { openingQuantity: 3 } }],
    });
    await openRegisterForTest(app, eventId, businessDate, registerId);
    const empty = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const draft = await checkoutApi.addLine(empty.draftId, empty.version, productCode, 1);
    const created = await checkoutApi.createHold({ eventId, registerId, terminalId: registerId, draftId: draft.draftId, version: draft.version });

    const onDraft = vi.fn();
    const view = (current: CheckoutDraft | null) => { hooks.cursor = 0; return HoldOperations({ eventId, registerId, terminalId: registerId, draft: current, isManager: true, onDraft, onClose: vi.fn() }); };

    findInput(view(null))!.onChange({ target: { value: created.publicReference } });
    findButton(view(null), "検索・読取")!.onClick();
    await vi.waitFor(() => expect(findButton(view(null), "取り置きを解除")?.disabled).toBe(false));
    expect(findButton(view(null), "受取会計へ追加")?.disabled).toBe(false);

    findButton(view(null), "取り置きを解除")!.onClick();
    // busy の過渡状態ではなく、成功メッセージ（state 配列の message）が出るまで待つ
    await vi.waitFor(() => expect(hooks.states[5]).toBe("取り置きを解除しました"));
    expect(findButton(view(null), "取り置きを解除")?.disabled).toBe(true);
    expect(findButton(view(null), "受取会計へ追加")?.disabled).toBe(true);
    expect(db.prepare("SELECT state FROM holds").all()).toEqual([{ state: "released" }]);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
