import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { openRegisterForTest } from "../../server/src/test-support.js";
import { checkoutApi, type CheckoutDraft } from "./checkout-api.js";
import { HoldOperations } from "./hold-operations.js";

const stateWrites = vi.hoisted(() => [] as unknown[]);
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: () => undefined,
    useState: (value: unknown) => [typeof value === "function" ? value() : value, (next: unknown) => stateWrites.push(next)],
  };
});

function findButton(nodes: ReactNode, label: string): { onClick: () => void; disabled: boolean } | undefined {
  for (const node of Children.toArray(nodes)) {
    if (!isValidElement<{ children: ReactNode; onClick: () => void; disabled: boolean }>(node)) continue;
    if (node.type === "button" && node.props.children === label) return node.props;
    const nested = findButton(node.props.children, label);
    if (nested) return nested;
  }
}

it("取り置き作成の応答を失い、画面を開き直しても同じ受付番号と初回票を回収できる", async () => {
  const db = openDatabase();
  const app = buildApp({ database: db });
  const eventId = "hold-retry";
  const registerId = "register-1";
  const businessDate = "2026-12-01";
  const productCode = "BOOK";
  const lost = "取り置き作成の応答を喪失";
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const creations: Array<{ publicReferenceDisplay: string; printJobId: string }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = (init.method ?? "GET") as "GET" | "POST" | "DELETE" | "PUT";
    const response = await app.inject({ url, method, headers: init.headers as Record<string, string>, payload: init.body as string });
    if (method === "POST" && url === "/api/v1/holds" && response.statusCode === 201) {
      creations.push(response.json());
      if (creations.length === 1) throw new Error(lost);
    }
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
    const onDraft = vi.fn();
    const view = (current: CheckoutDraft) => HoldOperations({ eventId, registerId, terminalId: registerId, draft: current, isManager: true, onDraft, onClose: vi.fn() });
    const create = findButton(view(draft), "現在の登録明細を取り置き");
    expect(create?.disabled).toBe(false);
    create!.onClick();
    await vi.waitFor(() => expect(stateWrites).toContain(lost));

    const refreshed = await checkoutApi.getDraft(draft.draftId);
    const reopened = view(refreshed);
    const retry = findButton(reopened, "取り置き結果を確認") ?? findButton(reopened, "現在の登録明細を取り置き");
    expect(retry?.disabled).toBe(false);
    retry!.onClick();
    await vi.waitFor(() => expect(onDraft).toHaveBeenCalledOnce());

    expect(creations).toHaveLength(2);
    expect(creations[1]).toMatchObject({
      publicReferenceDisplay: creations[0]!.publicReferenceDisplay,
      printJobId: creations[0]!.printJobId,
    });
    expect(findButton(reopened, "取り置き結果を確認")).toBeDefined();
    expect(stateWrites).toContain(`取り置き票 ${creations[0]!.publicReferenceDisplay} を発行しました`);
    expect(refreshed.state).toBe("canceled");
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ draftId: draft.draftId, state: "canceled" }));
    expect(storage.size).toBe(0);
    expect(db.prepare("SELECT state FROM holds").all()).toEqual([{ state: "active" }]);
    expect(db.prepare("SELECT count(*) AS count FROM print_jobs WHERE document_type='hold_ticket'").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT count(*) AS count FROM audit_log WHERE action='hold_created'").get()).toEqual({ count: 1 });
    expect((await checkoutApi.getInventory(eventId)).products).toMatchObject([{ remaining: 3, reserved: 1, available: 2 }]);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
