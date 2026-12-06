import { Children, isValidElement, type ReactNode } from "react";
import { expect, beforeEach, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { openRegisterForTest } from "../../server/src/test-support.js";
import { checkoutApi, type CheckoutDraft } from "./checkout-api.js";
import { HoldOperations } from "./hold-operations.js";

// F-153: 下書きのないレジで取り置きの受取会計を始められない欠陥の回帰テスト。
// 既存の hold-operations.test.tsx と同様、描画の間でフックの状態を保持する。
const hooks = vi.hoisted(() => ({ cursor: 0, states: [] as unknown[] }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<object>();
  return {
    ...react,
    useEffect: () => undefined,
    useState(initial: unknown) {
      const index = hooks.cursor++;
      if (!(index in hooks.states)) hooks.states[index] = initial;
      return [hooks.states[index], (value: unknown) => { hooks.states[index] = value; }];
    },
  };
});

type ElementProps = {
  children?: ReactNode;
  disabled?: boolean;
  role?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};

// フックの状態はテスト間で共有されるため、各テストの開始時に初期化する。
// （初期化しないと前テストの message が残り、成功メッセージの待機が誤って通る）
beforeEach(() => {
  hooks.cursor = 0;
  hooks.states.length = 0;
});

function find(nodes: ReactNode, match: (tag: unknown, props: ElementProps) => boolean): ElementProps | undefined {
  for (const node of Children.toArray(nodes)) {
    if (!isValidElement<ElementProps>(node)) continue;
    if (match(node.type, node.props)) return node.props;
    const inside = find(node.props.children, match);
    if (inside) return inside;
  }
}

async function setupHold() {
  const db = openDatabase();
  const app = buildApp({ database: db });
  const eventId = "hold-pickup-empty-register";
  const businessDate = "2026-12-04";
  const sourceRegister = "register-1";
  const registerId = "register-2";
  const productCode = "BOOK";
  vi.stubGlobal("sessionStorage", { getItem: () => null });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await app.inject({ url, method: (init.method ?? "GET") as "GET" | "POST" | "PUT", headers: init.headers as Record<string, string>, payload: init.body as string });
    return new Response(response.body, { status: response.statusCode });
  });
  await checkoutApi.saveCatalog(eventId, {
    eventId, quickEntries: [], products: [
      { productCode, name: "予約商品", priceInclTax: 500, taxRate: 10, saleState: "on_sale", inventory: { openingQuantity: 3 } },
    ],
  });
  await openRegisterForTest(app, eventId, businessDate, sourceRegister);
  const empty = await checkoutApi.createDraft(sourceRegister, { eventId, businessDate, terminalId: sourceRegister, staffId: "001" });
  const source = await checkoutApi.addLine(empty.draftId, empty.version, productCode, 1);
  const hold = await checkoutApi.createHold({ eventId, registerId: sourceRegister, terminalId: sourceRegister, draftId: source.draftId, version: source.version });
  await openRegisterForTest(app, eventId, businessDate, registerId);
  return { app, db, eventId, businessDate, registerId, productCode, hold };
}

function searchAndClaim(view: () => ReactNode, reference: string) {
  find(view(), (tag) => tag === "input")!.onChange!({ target: { value: reference } });
  find(view(), (tag, props) => tag === "button" && props.children === "検索・読取")!.onClick!();
}

it("下書きのないレジでも取り置きを受取会計へ追加できる（F-153）", async () => {
  const { app, db, eventId, businessDate, registerId, hold } = await setupHold();
  try {
    expect(db.prepare("SELECT count(*) AS count FROM sale_drafts WHERE register_id=?").get(registerId)?.count).toBe(0);
    const onDraft = vi.fn();
    const ensureDraft = async () => checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const view = () => {
      hooks.cursor = 0;
      return HoldOperations({ eventId, registerId, terminalId: registerId, draft: null, isManager: true, onDraft, onClose: vi.fn(), ensureDraft });
    };
    const button = (label: string) => find(view(), (tag, props) => tag === "button" && props.children === label)!;

    searchAndClaim(view, hold.publicReferenceDisplay);
    await vi.waitFor(() => expect(button("受取会計へ追加").disabled).toBe(false));
    button("受取会計へ追加").onClick!();
    await vi.waitFor(() => expect(onDraft).toHaveBeenCalledOnce());
    const accepted = onDraft.mock.calls[0]![0] as CheckoutDraft;
    expect(accepted.lines).toMatchObject([{ productCode: "BOOK", quantity: 1, source: "hold" }]);
    expect(accepted.calculation.totalYen).toBe(500);
    expect((await checkoutApi.findHold(eventId, hold.publicReferenceDisplay)).state).toBe("claimed");
    expect(db.prepare("SELECT count(*) AS count FROM sale_drafts WHERE register_id=?").get(registerId)?.count).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("既存の下書きがある場合はそれを再利用し、新しい下書きを作らない（F-153）", async () => {
  const { app, db, eventId, businessDate, registerId, hold } = await setupHold();
  try {
    const pickup = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const onDraft = vi.fn();
    const ensureDraft = async () => pickup;
    const view = () => {
      hooks.cursor = 0;
      return HoldOperations({ eventId, registerId, terminalId: registerId, draft: pickup, isManager: true, onDraft, onClose: vi.fn(), ensureDraft });
    };
    const button = (label: string) => find(view(), (tag, props) => tag === "button" && props.children === label)!;

    searchAndClaim(view, hold.publicReferenceDisplay);
    await vi.waitFor(() => expect(button("受取会計へ追加").disabled).toBe(false));
    button("受取会計へ追加").onClick!();
    await vi.waitFor(() => expect(onDraft).toHaveBeenCalledOnce());
    expect((onDraft.mock.calls[0]![0] as CheckoutDraft).draftId).toBe(pickup.draftId);
    expect(db.prepare("SELECT count(*) AS count FROM sale_drafts WHERE register_id=?").get(registerId)?.count).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

// F-174: 受取成功直後に受取・解除・繰越予約のボタンが有効なまま残る欠陥の回帰テスト。
it("受取成功直後に受取・解除・繰越予約が無効になる（F-174）", async () => {
  const { app, eventId, businessDate, registerId, hold } = await setupHold();
  try {
    const pickup = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const onDraft = vi.fn();
    const view = () => {
      hooks.cursor = 0;
      return HoldOperations({ eventId, registerId, terminalId: registerId, draft: pickup, isManager: true, onDraft, onClose: vi.fn() });
    };
    const button = (label: string) => find(view(), (tag, props) => tag === "button" && props.children === label)!;

    searchAndClaim(view, hold.publicReferenceDisplay);
    await vi.waitFor(() => expect(button("受取会計へ追加").disabled).toBe(false));
    button("受取会計へ追加").onClick!();
    await vi.waitFor(() => expect(find(view(), (tag, props) => tag === "p" && props.children === "取り置き明細を会計へ追加しました")).toBeDefined());
    expect(onDraft).toHaveBeenCalledOnce();
    const accepted = onDraft.mock.calls[0]![0] as CheckoutDraft;
    expect(accepted.lines).toMatchObject([{ productCode: "BOOK", quantity: 1, source: "hold" }]);
    expect((await checkoutApi.findHold(eventId, hold.publicReferenceDisplay)).state).toBe("claimed");
    const { remaining, reserved, available } = (await checkoutApi.getInventory(eventId)).products[0]!;
    expect({ remaining, reserved, available }).toEqual({ remaining: 3, reserved: 1, available: 2 });
    expect(button("受取会計へ追加").disabled).toBe(true);
    expect(button("取り置きを解除").disabled).toBe(true);
    expect(button("翌営業へ繰越予約").disabled).toBe(true);
    // 再印刷は既存の権限に従って操作できる
    expect(button("同じ番号で再印刷").disabled).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("受取が拒否されたときは成功扱いにせず操作ボタンは有効なままになる（F-174）", async () => {
  const { app, eventId, businessDate, registerId, hold } = await setupHold();
  try {
    await checkoutApi.saveCatalog(eventId, { eventId, quickEntries: [], products: [
      { productCode: "BOOK", name: "予約商品", priceInclTax: 500, taxRate: 10, saleState: "off_sale", inventory: { openingQuantity: 3 } },
    ] });
    const pickup = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const onDraft = vi.fn();
    const view = () => {
      hooks.cursor = 0;
      return HoldOperations({ eventId, registerId, terminalId: registerId, draft: pickup, isManager: true, onDraft, onClose: vi.fn() });
    };
    const button = (label: string) => find(view(), (tag, props) => tag === "button" && props.children === label)!;

    searchAndClaim(view, hold.publicReferenceDisplay);
    await vi.waitFor(() => expect(button("受取会計へ追加").disabled).toBe(false));
    button("受取会計へ追加").onClick!();
    await vi.waitFor(() => expect(find(view(), (tag, props) => tag === "p" && props.role === "alert")).toBeDefined());
    expect(onDraft).not.toHaveBeenCalled();
    expect((await checkoutApi.findHold(eventId, hold.publicReferenceDisplay)).state).toBe("active");
    expect(button("受取会計へ追加").disabled).toBe(false);
    expect(button("取り置きを解除").disabled).toBe(false);
    expect(button("翌営業へ繰越予約").disabled).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("受取会計を中止して再検索すると有効な取り置きが表示される（F-174）", async () => {
  const { app, eventId, businessDate, registerId, hold } = await setupHold();
  try {
    const pickup = await checkoutApi.createDraft(registerId, { eventId, businessDate, terminalId: registerId, staffId: "001" });
    const onDraft = vi.fn();
    const view = () => {
      hooks.cursor = 0;
      return HoldOperations({ eventId, registerId, terminalId: registerId, draft: pickup, isManager: true, onDraft, onClose: vi.fn() });
    };
    const button = (label: string) => find(view(), (tag, props) => tag === "button" && props.children === label)!;

    searchAndClaim(view, hold.publicReferenceDisplay);
    await vi.waitFor(() => expect(button("受取会計へ追加").disabled).toBe(false));
    button("受取会計へ追加").onClick!();
    await vi.waitFor(() => expect(find(view(), (tag, props) => tag === "p" && props.children === "取り置き明細を会計へ追加しました")).toBeDefined());
    expect(button("受取会計へ追加").disabled).toBe(true);
    const accepted = onDraft.mock.calls[0]![0] as CheckoutDraft;
    await checkoutApi.cancelDraft(accepted.draftId, accepted.version);
    expect((await checkoutApi.findHold(eventId, hold.publicReferenceDisplay)).state).toBe("active");
    find(view(), (tag) => tag === "input")!.onChange!({ target: { value: hold.publicReferenceDisplay } });
    find(view(), (tag, props) => tag === "button" && props.children === "検索・読取")!.onClick!();
    await vi.waitFor(() => expect(button("受取会計へ追加").disabled).toBe(false));
    expect(button("取り置きを解除").disabled).toBe(false);
    expect(button("翌営業へ繰越予約").disabled).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
