import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { ProductDefinition, QuickEntry } from "@event-pos/contracts";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { signInForTest } from "../../server/src/test-support.js";
import { AgeConfirmationActions } from "./age-confirmation-actions.js";
import { checkoutApi, type AuthActor, type CheckoutDraft } from "./checkout-api.js";

const hooks = vi.hoisted(() => ({
  states: new Map<number, unknown>(),
  cursor: 0,
  refCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  layouts: [] as Array<{ run: () => void | (() => void); deps: readonly unknown[] | undefined }>,
  effects: [] as Array<{ run: () => void | (() => void); deps: readonly unknown[] | undefined }>,
  root: undefined as unknown,
}));

vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: (root: unknown) => { hooks.root = root; },
  }),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => { hooks.effects.push({ run, deps }); },
  useLayoutEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => { hooks.layouts.push({ run, deps }); },
  useRef: (current: unknown) => hooks.refs[hooks.refCursor++] ??= { current },
  useMemo: (calculate: () => unknown) => calculate(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!hooks.states.has(index)) hooks.states.set(index, typeof initial === "function" ? initial() : initial);
    return [hooks.states.get(index), (value: unknown) => {
      hooks.states.set(index, typeof value === "function" ? value(hooks.states.get(index)) : value);
    }];
  },
}));

function allElements(nodes: ReactNode): Array<{ type: unknown; props: Record<string, unknown> }> {
  return Children.toArray(nodes).flatMap((node) => {
    if (!isValidElement<Record<string, unknown>>(node)) return [];
    return [node, ...allElements(node.props.children as ReactNode)];
  });
}

function findBusinessTabDashboard(screen: ReactNode) {
  return allElements(screen).find((element) =>
    element.type === "button" && allElements(element.props.children as ReactNode).some((child) =>
      child.type === "strong" && child.props.children === "運用ダッシュボード"));
}

function findButton(screen: ReactNode, label: string) {
  return allElements(screen).find((element) =>
    element.type === "button" && Children.toArray(element.props.children as ReactNode).join("") === label);
}

async function setup(responsibleNumber: string, products: ProductDefinition[] = [], quickEntries: QuickEntry[] = []) {
  const app = buildApp({ database: openDatabase(), requireAuth: true });
  const eventId = "dashboard-permission";
  const registerId = "register-1";
  const businessDate = "2026-12-02";
  const catalog = {
    eventId,
    products,
    quickEntries,
    staffMembers: [
      { responsibleNumber: "001", displayName: "一般担当者", role: "operator" },
      { responsibleNumber: "002", displayName: "責任者", role: "manager", permissions: ["reprint"] },
    ],
  };
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal("window", { location: { search: "?register=1&role=staff", port: "" }, setInterval: vi.fn(), clearInterval: vi.fn() });
  const tabStorage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => tabStorage.get(key) ?? null,
    setItem: (key: string, value: string) => tabStorage.set(key, value),
    removeItem: (key: string) => tabStorage.delete(key),
  });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog });
  expect(saved.statusCode, saved.body).toBe(200);
  const headers = await signInForTest(app, { eventId, responsibleNumber, terminalId: registerId });
  const actor = (await app.inject({ url: "/api/v1/auth/session", headers })).json().actor as AuthActor;
  const business = await app.inject({ method: "POST", url: "/api/v1/business-sessions", headers, payload: { eventId, businessDate, terminalId: registerId } });
  expect(business.statusCode, business.body).toBe(201);
  const businessSession = business.json();
  const prepared = await app.inject({ method: "POST", url: `/api/v1/business-sessions/${businessSession.businessSessionId}/registers/${registerId}/prepare`, headers, payload: { terminalId: registerId } });
  expect(prepared.statusCode, prepared.body).toBe(201);
  const opened = await app.inject({ method: "POST", url: `/api/v1/cash-sessions/${prepared.json().sessionId}/checks/opening`, headers: { ...headers, "idempotency-key": `dashboard-permission-${responsibleNumber}` }, payload: { counted: [], terminalId: registerId } });
  expect(opened.statusCode, opened.body).toBe(201);
  const snapshot = await app.inject({ url: `/api/v1/business-sessions/${businessSession.businessSessionId}/register-state?registerId=${registerId}`, headers });
  expect(snapshot.statusCode, snapshot.body).toBe(200);
  const { cashSession } = snapshot.json();

  await import("./main.js");
  const strictMode = hooks.root as { props: { children: { type: () => ReactNode } } };
  const appNode = strictMode.props.children.type() as { type: (props: unknown) => ReactNode; props: unknown };
  return { app, actor, catalog, businessSession, cashSession, appNode, headers };
}

function renderApp(appNode: { type: (props: unknown) => ReactNode; props: unknown }, seeds?: Map<number, unknown>) {
  if (seeds) { hooks.states = new Map(seeds); hooks.refs = []; }
  hooks.cursor = 0;
  hooks.refCursor = 0;
  hooks.layouts = [];
  hooks.effects = [];
  return appNode.type(appNode.props);
}

function baseSeeds(actor: AuthActor, catalog: unknown, businessSession: unknown, cashSession: unknown, extra: Array<[number, unknown]> = []) {
  return new Map<number, unknown>([
    [0, catalog], [1, "ready"], [9, actor.responsibleNumber], [11, actor],
    [12, businessSession], [13, cashSession], [22, "products"], [23, "business"],
    ...extra,
  ]);
}

it("サインオン前のカタログに担当者情報がなくてもサインオン後に個別権限を反映する（F-175）", async () => {
  const { app, actor, catalog, businessSession, cashSession, appNode } = await setup("002");
  try {
    const publicCatalog = (await app.inject(`/api/v1/events/${catalog.eventId}/catalog`)).json().catalog;
    expect(publicCatalog).not.toHaveProperty("staffMembers");
    let cookie: string | undefined;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const response = await app.inject({
        url,
        method: init?.method === "POST" ? "POST" : "GET",
        headers: { ...Object.fromEntries(new Headers(init?.headers)), ...(cookie ? { cookie } : {}) },
        ...(typeof init?.body === "string" ? { payload: init.body } : {}),
      });
      const session = response.cookies.find(({ name }) => name === "event_pos_session");
      if (session) cookie = `${session.name}=${session.value}`;
      return new Response(response.body, { status: response.statusCode });
    });

    const signedOut = renderApp(appNode, baseSeeds(actor, publicCatalog, businessSession, cashSession, [
      [5, true], [8, actor.responsibleNumber], [9, "---"], [11, null],
    ]));
    const form = allElements(signedOut).find(({ type }) => type === "form");
    const submit = form!.props.onSubmit as (event: { preventDefault: () => void }) => void;
    submit({ preventDefault() {} });

    await vi.waitFor(() => {
      const header = allElements(renderApp(appNode)).find(({ props }) => "canOpenDrawer" in props);
      const renderHeader = header?.type as ((props: Record<string, unknown>) => ReactNode) | undefined;
      const drawer = renderHeader && header ? findButton(renderHeader(header.props), "ドロアーを開く") : undefined;
      expect(drawer?.props.disabled).toBe(false);
    });
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("定期刊行物のスキャン後はレジの明細・値引きと確定後の顧客画面が会計明細に従う（F-159）", async () => {
  const magazineCode = "491217631016501000";
  const provisionalCode = "4901234567894";
  const magazine = { productCode: magazineCode, name: "マスタの雑誌名", priceInclTax: 550, taxRate: 8, taxCategory: "inclusive_8", saleState: "on_sale" } satisfies ProductDefinition;
  const ordinary = { ...magazine, productCode: "00000001", name: "通常商品", priceInclTax: 500 };
  const { app, actor, catalog, businessSession, cashSession, appNode, headers } = await setup("002", [magazine, ordinary]);
  const registerId = "register-1";
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const response = await app.inject({
      url,
      method: init?.method === "POST" ? "POST" : "GET",
      headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    return new Response(response.body, { status: response.statusCode });
  });
  const screen = () => renderApp(appNode);
  const row = (view: ReactNode, code: string) => allElements(view).find(({ props }) => props["data-product-code"] === code);
  const text = (children: unknown) => Children.toArray(children as ReactNode).join("");
  const cells = (view: ReactNode, code: string) =>
    allElements(row(view, code)?.props.children as ReactNode).map(({ props }) => text(props.children));
  const click = ({ props }: { props: Record<string, unknown> }) => (props.onClick as () => void)();
  let stopStaff: void | (() => void) = undefined;
  let stopCustomer: void | (() => void) = undefined;
  try {
    const draft = await checkoutApi.createDraft(registerId, {
      eventId: catalog.eventId, businessDate: businessSession.businessDate,
      staffId: actor.responsibleNumber, terminalId: registerId,
    });
    const scanned = await checkoutApi.addPeriodicalLine(draft.draftId, draft.version, magazineCode);
    expect(scanned.lines[0]).toMatchObject({ productCode: magazineCode, priceInclTax: 1_100, taxCategory: "exclusive_10" });
    const withOrdinary = await checkoutApi.addLine(draft.draftId, scanned.version, ordinary.productCode);
    const withProvisional = await checkoutApi.addUnregisteredLine(draft.draftId, withOrdinary.version, {
      productCode: provisionalCode, priceInclTax: 300, taxRate: 10,
    });

    renderApp(appNode, baseSeeds(actor, catalog, businessSession, cashSession));
    stopStaff = hooks.layouts.find(({ deps }) => deps?.[0] === actor && deps.includes(cashSession.session_id))!.run();
    click(findButton(screen(), "登録明細へ")!);
    await vi.waitFor(() => expect(row(screen(), provisionalCode)).toBeDefined());
    expect.soft(cells(screen(), magazineCode).slice(1, 7)).toEqual(["税抜10%", magazine.name, "1", "1,100円", "-0円", "1,100円"]);
    expect(cells(screen(), ordinary.productCode).slice(1, 5)).toEqual(["税込8%", ordinary.name, "1", "500円"]);
    expect(cells(screen(), provisionalCode).slice(1, 5)).toEqual(["税込10%", `未登録商品 ${provisionalCode}`, "1", "300円"]);

    click(row(screen(), magazineCode)!);
    click(findButton(screen(), "値引き")!);
    click(findButton(screen(), "金額値引き")!);
    const priceChange = () => allElements(screen()).find(({ props }) => props.className === "price-change-modal")!.props.children as ReactNode;
    const preview = () => text(allElements(priceChange()).find(({ type }) => type === "small")?.props.children);
    for (const { amount, unit, disabled } of [
      { amount: "1000", unit: "100円", disabled: false },
      { amount: "1100", unit: "0円", disabled: false },
      { amount: "1101", unit: "—", disabled: true },
    ]) {
      click(findButton(priceChange(), "C")!);
      for (const key of amount) click(findButton(priceChange(), key)!);
      expect.soft(preview(), `値引額 ${amount}円`).toBe(`変更後単価　${unit}`);
      expect.soft(findButton(priceChange(), "確定")?.props.disabled, `値引額 ${amount}円`).toBe(disabled);
    }

    const paid = await checkoutApi.addPayment(draft.draftId, withProvisional.version, { kind: "cash", tenderedYen: 1_900 });
    const finalized = await checkoutApi.finalize(draft.draftId, paid.version, "periodical-display-f159");
    expect(finalized.totalYen).toBe(1_900);
    const [pollStaff] = vi.mocked(window.setInterval).mock.calls[0]!;
    (pollStaff as () => void)();
    await vi.waitFor(() => expect(findButton(screen(), "次の取引")).toBeDefined());
    expect(cells(screen(), magazineCode)[2]).toBe(scanned.lines[0]!.name);

    vi.stubGlobal("localStorage", { getItem: () => "customer-f159" });
    const customer = { ...appNode, props: { role: "customer", registerNumber: 1 } };
    renderApp(customer, new Map<number, unknown>([[0, catalog], [1, "ready"]]));
    stopCustomer = hooks.effects.find(({ deps }) => deps?.includes(catalog.products) && deps.includes("customer"))!.run();
    await vi.waitFor(() => expect(row(renderApp(customer), magazineCode)).toBeDefined());
    expect.soft(cells(renderApp(customer), magazineCode)[1]).toBe("税抜10%");
  } finally {
    stopCustomer?.();
    stopStaff?.();
    vi.unstubAllGlobals();
    await app.close();
  }
}, 15_000);

it("別端末から呼び戻した保留会計を再読込せず表示し、ローカルの呼戻しからも商品を追加できる（F-171・F-012・F-013）", async () => {
  const first = { productCode: "00000001", name: "確認用商品A", priceInclTax: 100, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" } satisfies ProductDefinition;
  const second = { ...first, productCode: "00000002", name: "確認用商品B", priceInclTax: 150 };
  const now = Date.now();
  vi.setSystemTime(now - 3_000);
  const { app, actor, catalog, businessSession, cashSession, appNode, headers } = await setup("002", [first, second]);
  vi.useRealTimers();
  const { eventId } = catalog;
  const registerId = "register-1";
  const openDraft = () => checkoutApi.createDraft(registerId, {
    eventId, businessDate: businessSession.businessDate, staffId: actor.responsibleNumber, terminalId: registerId,
  });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const response = await app.inject({
      url, method: init?.method === "POST" ? "POST" : "GET",
      headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    return new Response(response.body, { status: response.statusCode });
  });
  Object.assign(window, { requestAnimationFrame: vi.fn(), setTimeout: vi.fn() });
  const elements = () => allElements(renderApp(appNode));
  const cartItems = () => elements().filter(({ props }) => props.className === "mini-cart-item-name")
    .map(({ props }) => allElements(props.children as ReactNode).find(({ type }) => type === "strong")?.props.children);
  const total = () => allElements(elements().find(({ props }) => props.className === "checkout-total-main")?.props.children as ReactNode)
    .find(({ type }) => type === "strong")?.props.children;
  const click = (button: { props: Record<string, unknown> }) => (button.props.onClick as () => void)();
  const button = (label: string) => findButton(renderApp(appNode), label);
  let stop: void | (() => void) = undefined;
  try {
    vi.setSystemTime(now - 2_000);
    const draftA = await openDraft();
    const lineA = await checkoutApi.addLine(draftA.draftId, draftA.version, first.productCode);
    const parkedA = await checkoutApi.parkDraft(lineA.draftId, lineA.version, registerId);
    vi.setSystemTime(now - 1_000);
    const draftB = await openDraft();
    const lineB = await checkoutApi.addLine(draftB.draftId, draftB.version, second.productCode);
    vi.useRealTimers();

    renderApp(appNode, baseSeeds(actor, catalog, businessSession, cashSession));
    stop = hooks.layouts.find(({ deps }) => deps?.[0] === actor && deps.includes(cashSession.session_id))!.run();
    const [poll] = vi.mocked(window.setInterval).mock.calls[0]!;
    await vi.waitFor(() => expect(cartItems()).toEqual([second.name]));
    const parkedB = await checkoutApi.parkDraft(lineB.draftId, lineB.version, registerId);
    (poll as () => void)();
    await vi.waitFor(() => expect(cartItems()).toEqual([]));
    expect(total()).toEqual(["0", "円"]);

    const resumed = await checkoutApi.resumeParkedDraft(registerId, parkedA.parkReference, "register-1-secondary", eventId);
    (poll as () => void)();
    await vi.waitFor(() => expect(cartItems()).toEqual([first.name]));
    expect(total()).toEqual(["100", "円"]);

    const paid = await checkoutApi.addPayment(resumed.draftId, resumed.version, { kind: "cash", tenderedYen: 100 });
    await checkoutApi.finalize(paid.draftId, paid.version, "parked-recall-f171");
    (poll as () => void)();
    await vi.waitFor(() => expect(button("次の取引")).toBeDefined());
    click(button("次の取引")!);
    const empty = await vi.waitFor(async () => {
      const current = await checkoutApi.getRegisterDraft(registerId, eventId);
      expect(current).toMatchObject({ state: "editing", lines: [] });
      return current;
    });

    click(elements().find(({ type, props }) => type === "button" && allElements(props.children as ReactNode)
      .some((child) => child.type === "strong" && child.props.children === "保留／呼戻"))!);
    await vi.waitFor(() => expect(elements().some(({ type, props }) => type === "strong" && props.children === parkedB.parkReferenceDisplay)).toBe(true));
    click(button("呼び戻す")!);
    await vi.waitFor(() => expect(cartItems()).toEqual([second.name]));
    expect(total()).toEqual(["150", "円"]);
    expect(await checkoutApi.getDraft(empty.draftId)).toMatchObject({ state: "canceled" });
    expect(await checkoutApi.getRegisterDraft(registerId, eventId)).toMatchObject({ draftId: draftB.draftId, state: "editing" });

    (poll as () => void)();
    click(button("すべて")!);
    click(elements().find(({ type, props }) => type === "button" && allElements(props.children as ReactNode)
      .some((child) => child.props.className === "product-card-name-text" && child.props.children === first.name))!);
    await vi.waitFor(() => expect(cartItems()).toEqual([second.name, first.name]));
    expect(total()).toEqual(["250", "円"]);
  } finally {
    stop?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await app.close();
  }
}, 15_000);

it("一般担当者の業務タブでは運用ダッシュボードが無効表示になり、取得要求は発生しない（F-137）", async () => {
  const { app, actor, catalog, businessSession, cashSession, appNode } = await setup("001");
  expect(actor.role).toBe("operator");
  let dashboardRequested = false;
  vi.stubGlobal("fetch", async (url: string) => {
    if (typeof url === "string" && url.startsWith("/api/v1/operations/dashboard?")) dashboardRequested = true;
    return new Response(null, { status: 404 });
  });
  try {
    const screen = renderApp(appNode, baseSeeds(actor, catalog, businessSession, cashSession));
    const entry = findBusinessTabDashboard(screen);
    expect(entry).toBeDefined();
    expect(entry!.props.disabled).toBe(true);
    const description = allElements(entry!.props.children as ReactNode).find((item) => item.type === "span")?.props.children;
    expect(description).toBe("責任者以上の権限が必要です");
    expect(dashboardRequested).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("責任者の業務タブでは運用ダッシュボードが押せる（F-137）", async () => {
  const { app, actor, catalog, businessSession, cashSession, appNode } = await setup("002");
  expect(actor.role).toBe("manager");
  try {
    const screen = renderApp(appNode, baseSeeds(actor, catalog, businessSession, cashSession));
    const entry = findBusinessTabDashboard(screen);
    expect(entry).toBeDefined();
    expect(entry!.props.disabled).toBe(false);
    const description = allElements(entry!.props.children as ReactNode).find((item) => item.type === "span")?.props.children;
    expect(description).toBe("開局・点検・精算と閉局の阻害要因を確認する");
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("業務メニューの運用ダッシュボードも権限で無効表示が変わる（F-137）", async () => {
  const operatorSetup = await setup("001");
  try {
    const operatorScreen = renderApp(operatorSetup.appNode, baseSeeds(operatorSetup.actor, operatorSetup.catalog, operatorSetup.businessSession, operatorSetup.cashSession, [[25, true]]));
    const operatorEntry = findButton(operatorScreen, "運用ダッシュボード（責任者以上の権限が必要です）");
    expect(operatorEntry).toBeDefined();
    expect(operatorEntry!.props.disabled).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    await operatorSetup.app.close();
  }
  const managerSetup = await setup("002");
  try {
    const managerScreen = renderApp(managerSetup.appNode, baseSeeds(managerSetup.actor, managerSetup.catalog, managerSetup.businessSession, managerSetup.cashSession, [[25, true]]));
    const managerEntry = findButton(managerScreen, "運用ダッシュボード");
    expect(managerEntry).toBeDefined();
    expect(managerEntry!.props.disabled).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await managerSetup.app.close();
  }
});

function findReprintButton(screen: ReactNode) {
  return allElements(screen).find((element) =>
    element.type === "button" && allElements(element.props.children as ReactNode).some((child) =>
      child.type === "strong" && child.props.children === "再印刷"));
}

function buttonReason(button: { props: Record<string, unknown> }) {
  return allElements(button.props.children as ReactNode).find((item) => item.type === "span")?.props.children;
}

async function reprintScenario(staffMember: Record<string, unknown>) {
  const app = buildApp({ database: openDatabase(), requireAuth: true });
  const eventId = "reprint-permission";
  const registerId = "register-1";
  const businessDate = "2026-12-03";
  const product = { productCode: "00000001", name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale", inventory: { openingQuantity: 5 } };
  const catalog = { eventId, products: [product], quickEntries: [], staffMembers: [staffMember] };
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal("window", { location: { search: "?register=1&role=staff", port: "" }, setInterval: vi.fn(), clearInterval: vi.fn() });
  vi.stubGlobal("localStorage", { getItem: () => null });
  const saved = await app.inject({ method: "PUT", url: `/api/v1/events/${eventId}/catalog`, payload: catalog });
  expect(saved.statusCode, saved.body).toBe(200);
  const responsibleNumber = String(staffMember.responsibleNumber);
  const headers = await signInForTest(app, { eventId, responsibleNumber, terminalId: registerId });
  const actor = (await app.inject({ url: "/api/v1/auth/session", headers })).json().actor as AuthActor;
  const api = async (method: "GET" | "POST", url: string, expected: number, payload?: object, extraHeaders?: Record<string, string>) => {
    const response = payload === undefined
      ? await app.inject({ method, url, headers: { ...headers, ...extraHeaders } })
      : await app.inject({ method, url, payload, headers: { ...headers, ...extraHeaders } });
    expect(response.statusCode, response.body).toBe(expected);
    return response.json();
  };
  const business = await api("POST", "/api/v1/business-sessions", 201, { eventId, businessDate, terminalId: registerId });
  const base = `/api/v1/business-sessions/${business.businessSessionId}`;
  const { sessionId } = await api("POST", `${base}/registers/${registerId}/prepare`, 201, { terminalId: registerId });
  await api("POST", `/api/v1/cash-sessions/${sessionId}/checks/opening`, 201, { counted: [], terminalId: registerId });
  const { cashSession } = await api("GET", `${base}/register-state?registerId=${registerId}`, 200);
  const draft = await api("POST", `/api/v1/registers/${registerId}/sale-drafts`, 201, { eventId, businessDate, staffId: responsibleNumber, terminalId: registerId });
  const draftUrl = `/api/v1/sale-drafts/${draft.draftId}`;
  const added = await api("POST", `${draftUrl}/lines`, 201, { productCode: product.productCode }, { "if-match": String(draft.version) });
  const paid = await api("POST", `${draftUrl}/payments`, 201, { kind: "credit" }, { "if-match": String(added.version) });
  const finalized = await api("POST", `${draftUrl}/finalize`, 201, { version: paid.version }, { "idempotency-key": "reprint-permission-sale" });
  const completed = await api("GET", draftUrl, 200);
  const canceled = await api("POST", `/api/v1/print-jobs/${finalized.printJobId}/cancel`, 200);
  const transaction = await api("GET", `/api/v1/transactions/${finalized.transactionId}`, 200);
  await import("./main.js");
  const strictMode = hooks.root as { props: { children: { type: () => ReactNode } } };
  const appNode = strictMode.props.children.type() as { type: (props: unknown) => ReactNode; props: unknown };
  const seeds = new Map<number, unknown>([
    [0, catalog], [1, "ready"], [4, completed], [9, responsibleNumber], [11, actor],
    [12, business], [13, cashSession], [22, "products"], [23, "business"],
    [68, { ...transaction, job: canceled }],
  ]);
  return { app, api, actor, appNode, seeds, transaction, canceled };
}

it("再印刷ボタンは認証済みの実効役割で判定し、カタログの個別権限に左右されない（F-145）", async () => {
  const scenarios: Array<{ member: Record<string, unknown>; role: string }> = [
    { member: { responsibleNumber: "001", displayName: "管理者", role: "admin" }, role: "admin" },
    { member: { responsibleNumber: "002", displayName: "責任者", role: "manager" }, role: "manager" },
    { member: { responsibleNumber: "003", displayName: "権限のみ", permissions: ["reprint"] }, role: "manager" },
  ];
  for (const { member, role } of scenarios) {
    const scenario = await reprintScenario(member);
    try {
      expect(scenario.actor.role).toBe(role);
      const screen = renderApp(scenario.appNode, scenario.seeds);
      const reprint = findReprintButton(screen);
      expect(reprint).toBeDefined();
      expect(reprint!.props.disabled).toBe(false);
      expect(buttonReason(reprint!)).toBe("確定済みの取引を再印刷");
      const queued = await scenario.api("POST", `/api/v1/transactions/${scenario.transaction.transactionId}/reprints`, 201,
        { sourcePrintJobId: scenario.canceled.jobId, reason: "印刷前に取消済み", physicalOutcome: "not_printed", riskAccepted: false });
      expect(queued.kind).toBe("reprint");
      expect(queued.state).toBe("pending");
    } finally {
      vi.unstubAllGlobals();
      await scenario.app.close();
    }
  }
});

it("明示operatorにreprint権限があっても再印刷ボタンは無効で、サーバーも拒否する（F-145）", async () => {
  const scenario = await reprintScenario({ responsibleNumber: "004", displayName: "一般担当者", role: "operator", permissions: ["reprint"] });
  try {
    expect(scenario.actor.role).toBe("operator");
    const screen = renderApp(scenario.appNode, scenario.seeds);
    const reprint = findReprintButton(screen);
    expect(reprint).toBeDefined();
    expect(reprint!.props.disabled).toBe(true);
    expect(buttonReason(reprint!)).toBe("権限が必要です");
    await scenario.api("POST", `/api/v1/transactions/${scenario.transaction.transactionId}/reprints`, 403,
      { sourcePrintJobId: scenario.canceled.jobId, reason: "印刷前に取消済み", physicalOutcome: "not_printed", riskAccepted: false });
  } finally {
    vi.unstubAllGlobals();
    await scenario.app.close();
  }
});

it("印刷処理中は責任者でも再印刷ボタンが無効になる（F-145）", async () => {
  const scenario = await reprintScenario({ responsibleNumber: "001", displayName: "管理者", role: "admin" });
  try {
    const seeds = new Map(scenario.seeds);
    const completedTransaction = seeds.get(68) as { job: Record<string, unknown> };
    seeds.set(68, { ...completedTransaction, job: { ...completedTransaction.job, state: "sending" } });
    const screen = renderApp(scenario.appNode, seeds);
    const reprint = findReprintButton(screen);
    expect(reprint).toBeDefined();
    expect(reprint!.props.disabled).toBe(true);
    expect(buttonReason(reprint!)).toBe("印刷を処理中です");
  } finally {
    vi.unstubAllGlobals();
    await scenario.app.close();
  }
});

it("営業終了の409拒否理由は同じ営業・レジの定期取得に成功しても表示される（F-139）", async () => {
  const { app, actor, catalog, businessSession, cashSession, appNode } = await setup("002");
  const settled = { ...cashSession, state: "closed" };
  const rejection = { code: "ACTIVE_DRAFTS_EXIST", message: "未確定の会計が残っています" };
  const retryRejection = { code: "REGISTER_NOT_CLOSED", message: "精算されていないレジがあります" };
  const snapshot = vi.fn(() => Response.json({ business: businessSession, cashSession: settled }));
  const close = vi.fn(() => Response.json({ error: retryRejection }, { status: 409 }))
    .mockImplementationOnce(() => Response.json({ error: rejection }, { status: 409 }));
  const intervals = vi.spyOn(window, "setInterval");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/v1/business-sessions/current?")) return Response.json({ session: businessSession });
    if (url.includes("/register-state?")) return snapshot();
    if (url.endsWith("/close")) return close();
    throw new Error(`Unexpected request: ${url}`);
  }));

  try {
    const screen = () => renderApp(appNode);
    const closeButton = () => findButton(screen(), "営業を終了する")!.props;
    const alerts = () => allElements(screen()).filter((item) => item.props.role === "alert" && item.props.className === "lifecycle-error").map((item) => item.props.children);
    renderApp(appNode, baseSeeds(actor, catalog, businessSession, settled));
    hooks.effects.find(({ deps }) => deps?.[0] === actor && deps[1] === catalog.eventId)!.run();
    const [poll, interval] = intervals.mock.calls[0]!;
    expect(interval).toBe(2_000);
    await vi.waitFor(() => expect(closeButton().disabled).toBe(false));

    (closeButton().onClick as () => void)();
    await vi.waitFor(() => expect(alerts()).toContain(rejection.message));
    (poll as () => void)();
    await vi.waitFor(() => {
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(closeButton().disabled).toBe(false);
    });
    expect(alerts()).toContain(rejection.message);

    (closeButton().onClick as () => void)();
    expect(alerts()).not.toContain(rejection.message);
    await vi.waitFor(() => expect(alerts()).toContain(retryRejection.message));
  } finally {
    intervals.mockRestore();
    vi.unstubAllGlobals();
    await app.close();
  }
});

it.each([
  { title: "同じ会計の最新版を表示する", switchDraft: false },
  { title: "別の会計に切り替わったら再取得の応答を反映しない", switchDraft: true },
])("保留が競合したら$title（F-141）", async ({ switchDraft }) => {
  const { app, actor, catalog, businessSession, cashSession, appNode } = await setup("001");
  const displayed = {
    draftId: "park-draft", eventId: catalog.eventId, registerId: "register-1",
    businessDate: businessSession.businessDate, sessionNo: businessSession.sessionNo, state: "editing", version: 2,
    lines: [{ lineId: "line-1", productCode: "00000001", name: "試験商品", priceInclTax: 500, taxRate: 10, taxCategory: "inclusive_10", quantity: 1, status: "active" }],
    calculation: { discounts: [], lines: [], totalYen: 500 }, payments: [], ageVerifications: [],
    createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z",
  } as unknown as CheckoutDraft;
  const latest = {
    ...displayed, version: 3, lines: [{ ...displayed.lines[0], quantity: 2 }],
    calculation: { ...displayed.calculation, totalYen: 1_000 },
  };
  const draftUrl = `/api/v1/sale-drafts/${displayed.draftId}`;
  let resolveRecovery!: (response: Response) => void;
  const recovery = new Promise<Response>((resolve) => { resolveRecovery = resolve; });
  let registerDraft = displayed;
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.includes("/sale-draft?")) return Response.json(registerDraft);
    if (url === `${draftUrl}/park`) return Response.json({ error: { code: "DRAFT_VERSION_CONFLICT" } }, { status: 409 });
    if (url === draftUrl) return recovery;
    throw new Error(`想定外のリクエスト: ${url}`);
  });
  vi.stubGlobal("fetch", fetch);

  try {
    const screen = () => renderApp(appNode);
    renderApp(appNode, baseSeeds(actor, catalog, businessSession, cashSession, [[38, true]]));
    const stop = hooks.layouts.find(({ deps }) => deps?.[0] === actor && deps.includes(cashSession.session_id))!.run();
    try {
      const parkButton = () => findButton(screen(), "この会計を保留する");
      await vi.waitFor(() => expect(parkButton()).toBeDefined());
      const containsText = (text: string) => allElements(screen()).some(({ props }) => Children.toArray(props.children as ReactNode).join("") === text);
      expect(containsText("500円")).toBe(true);

      const park = (parkButton()!.props.onClick as () => Promise<void>)();
      await vi.waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === draftUrl)).toHaveLength(1));
      const [, init] = fetch.mock.calls.find(([url]) => url === `${draftUrl}/park`)!;
      expect(new Headers(init?.headers).get("if-match")).toBe("2");
      expect(containsText("500円")).toBe(true);
      expect(allElements(screen()).map(({ props }) => props.error)).toContainEqual({
        kind: "operation", message: "別端末で会計が更新されました。明細を確認してから保留してください",
      });

      if (switchDraft) {
        registerDraft = {
          ...displayed, draftId: "next-draft", createdAt: "2026-12-02T00:01:00.000Z", calculation: { ...displayed.calculation, totalYen: 750 },
        };
        const [poll] = vi.mocked(window.setInterval).mock.calls[0]!;
        (poll as () => void)();
        await vi.waitFor(() => expect(containsText("750円")).toBe(true));
      }

      resolveRecovery(Response.json(latest));
      await park;
      expect(containsText(switchDraft ? "750円" : "1,000円")).toBe(true);
      expect(parkButton()).toBeDefined();
      expect(fetch.mock.calls.filter(([url]) => url === `${draftUrl}/park`)).toHaveLength(1);
    } finally {
      stop?.();
    }
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it("営業終了後の精算完了画面は、認証失効を返す定期取得でもサインオン画面へ切り替わらない（F-162）", async () => {
  const { app, actor, catalog, businessSession, cashSession, appNode } = await setup("002");
  const settled = { ...cashSession, state: "closed" };
  const closedBusiness = { ...businessSession, state: "closed" };
  let closed = false;
  const unauthorized = () => Response.json({ error: { code: "AUTHENTICATION_REQUIRED", message: "認証が必要です" } }, { status: 401 });
  const intervals = vi.spyOn(window, "setInterval");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/close")) { closed = true; return Response.json(closedBusiness); }
    if (closed) return unauthorized();
    if (url.startsWith("/api/v1/business-sessions/current?")) return Response.json({ session: businessSession });
    if (url.includes("/register-state?")) return Response.json({ business: businessSession, cashSession: settled });
    throw new Error(`Unexpected request: ${url}`);
  }));

  try {
    const screen = () => renderApp(appNode);
    const containsText = (text: string) => allElements(screen()).some(({ props }) => Children.toArray(props.children as ReactNode).join("") === text);
    const completedText = "精算が全レジで終了しました。お疲れ様でした。気をつけてお帰りください";
    renderApp(appNode, baseSeeds(actor, catalog, businessSession, settled));
    hooks.effects.find(({ deps }) => deps?.[0] === actor && deps[1] === catalog.eventId)!.run();
    const [poll] = intervals.mock.calls[0]!;
    const closeButton = () => findButton(screen(), "営業を終了する")!.props;
    await vi.waitFor(() => expect(closeButton().disabled).toBe(false));

    (closeButton().onClick as () => void)();
    await vi.waitFor(() => expect(containsText(completedText)).toBe(true));

    // 営業終了でサーバー側の認証セッションは失効するため、次の定期取得は401になる。
    // それでも完了画面は残り、サインオンモーダルは出ないこと。
    (poll as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(containsText(completedText)).toBe(true);
    expect(containsText("サインオン（責任者入力）")).toBe(false);
  } finally {
    intervals.mockRestore();
    vi.unstubAllGlobals();
    await app.close();
  }
});

it.each([
  { label: "18歳商品", quantity: 1, needsCheck: true, reuseDraft: false },
  { label: "18歳商品3点", quantity: 3, needsCheck: true, reuseDraft: false },
  { label: "通常商品", quantity: 1, needsCheck: false, reuseDraft: false },
  { label: "18歳商品", quantity: 1, needsCheck: false, reuseDraft: true },
  { label: "18歳商品", quantity: 1, needsCheck: true, reuseDraft: true },
])("完了画面から $label を選ぶと次の下書きで年齢確認を判定する（既存下書き $reuseDraft）", async ({ label, quantity, needsCheck, reuseDraft }) => {
  const base = { priceInclTax: 100, taxRate: 10, taxCategory: "inclusive_10", saleState: "on_sale" } as const;
  const adult = { ...base, productCode: "00000018", name: "18歳商品", ageCheck: "18" } as const;
  const ordinary = { ...base, productCode: "00000001", name: "通常商品" };
  const { app, actor, catalog, businessSession, cashSession, appNode, headers } = await setup("002", [adult, ordinary], [
    { id: "adult-3", label: "18歳商品3点", productCode: adult.productCode, quantity: 3 },
  ]);
  const registerId = "register-1";
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const response = await app.inject({
      url, method: init?.method === "POST" ? "POST" : init?.method === "DELETE" ? "DELETE" : "GET",
      headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode });
  });
  Object.assign(window, { requestAnimationFrame: vi.fn(), setTimeout: vi.fn(), clearTimeout: vi.fn() });
  const screen = () => renderApp(appNode);
  const modal = () => allElements(screen()).find(({ props }) => props.className === "modal age-modal");
  const click = (button: { props: Record<string, unknown> }) => (button.props.onClick as () => void)();
  const status = () => checkoutApi.getCustomerDisplayStatus(registerId, catalog.eventId);
  const getDraft = () => checkoutApi.getRegisterDraft(registerId, catalog.eventId);
  const createDraft = () => checkoutApi.createDraft(registerId, {
    eventId: catalog.eventId, businessDate: businessSession.businessDate,
    staffId: actor.responsibleNumber, terminalId: registerId,
  });
  const verify20 = (draft: CheckoutDraft) => checkoutApi.addAgeVerification(draft.draftId, draft.version, {
    minimumAge: 20, method: "id_visual", result: "passed", confirmerId: actor.responsibleNumber, terminalId: registerId,
  });
  let stopRestore: void | (() => void) = undefined;
  let stopAgeStatus: void | (() => void) = undefined;
  try {
    const initial = await createDraft();
    const prior = reuseDraft && !needsCheck ? initial : await verify20(initial);
    const line = await checkoutApi.addLine(prior.draftId, prior.version, reuseDraft && !needsCheck ? ordinary.productCode : adult.productCode, 1);
    const payment = await checkoutApi.addPayment(line.draftId, line.version, { kind: "cash", tenderedYen: 100 });
    await checkoutApi.finalize(payment.draftId, payment.version, "f165-first-customer");

    renderApp(appNode, baseSeeds(actor, catalog, businessSession, cashSession, [[23, "all"]]));
    const restore = hooks.layouts.find(({ deps }) => deps?.[0] === actor && deps.includes(cashSession.session_id))!;
    const ageStatus = hooks.layouts.find(({ deps }) => deps?.length === 3 && deps.includes("staff"))!;
    stopRestore = restore.run();
    stopAgeStatus = ageStatus.run();
    await vi.waitFor(() => expect(findButton(screen(), "次の取引")).toBeDefined());
    if (reuseDraft && needsCheck) vi.setSystemTime(Date.now() + 2_000);
    let existing = reuseDraft ? await verify20(await createDraft()) : null;
    if (existing && needsCheck) {
      // 時計が戻っても、後から登録された18歳の不合格で再確認が必要になる。
      vi.setSystemTime(new Date(Date.parse(existing.ageVerifications[0]!.verifiedAt) - 1_000));
      try {
        const response = await app.inject({
          method: "POST", url: `/api/v1/sale-drafts/${existing.draftId}/age-verifications`,
          headers: { ...headers, "if-match": String(existing.version) },
          payload: { minimumAge: 18, method: "id_visual", result: "failed", confirmerId: actor.responsibleNumber, terminalId: registerId },
        });
        expect(response.statusCode, response.body).toBe(201);
        existing = response.json<CheckoutDraft>();
      } finally {
        vi.useRealTimers();
      }
    }
    const productButton = allElements(screen()).find(({ type, props }) =>
      type === "button" && allElements(props.children as ReactNode).some((child) => child.props.children === label));
    expect(productButton).toBeDefined();
    click(productButton!);

    let next!: CheckoutDraft;
    await vi.waitFor(async () => {
      next = await getDraft();
      expect(next.draftId).not.toBe(prior.draftId);
      if (needsCheck) expect(next.lines).toEqual([]);
      else expect(next.lines).toHaveLength(1);
    });
    if (needsCheck) {
      expect(next.ageVerifications).toEqual(existing?.ageVerifications ?? []);
      await vi.waitFor(async () => {
        expect((await status()).ageConfirmation).toMatchObject({ draftId: next.draftId, state: "requested", minimumAge: 18 });
        expect(modal()).toBeDefined();
      });
      const actions = () => {
        const element = allElements(modal()?.props.children as ReactNode).find(({ type }) => type === AgeConfirmationActions)!;
        return AgeConfirmationActions(element.props as Parameters<typeof AgeConfirmationActions>[0]);
      };
      const press = (label: string) => (findButton(actions(), label)!.props.onPointerUp as () => void)();
      press("客側スキップ");
      const confirm = findButton(actions(), "確認できた")!.props.onPointerUp as () => void;
      confirm();
      confirm();
    }
    await vi.waitFor(async () => {
      const updated = await getDraft();
      expect(updated.draftId).toBe(existing?.draftId ?? next.draftId);
      expect(updated.lines).toMatchObject([{ productCode: label === ordinary.name ? ordinary.productCode : adult.productCode, quantity }]);
      expect(updated.ageVerifications).toHaveLength((existing?.ageVerifications.length ?? 0) + Number(needsCheck));
      if (needsCheck) expect(updated.ageVerifications.at(-1)).toMatchObject({ minimumAge: 18, result: "passed", confirmerId: actor.responsibleNumber });
      expect(modal()).toBeUndefined();
    });
  } finally {
    stopAgeStatus?.();
    stopRestore?.();
    vi.unstubAllGlobals();
    await app.close();
  }
});
