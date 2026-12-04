import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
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
