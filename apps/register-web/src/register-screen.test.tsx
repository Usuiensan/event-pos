import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.js";
import { openDatabase } from "../../server/src/db.js";
import { signInForTest } from "../../server/src/test-support.js";
import type { AuthActor } from "./checkout-api.js";

const hooks = vi.hoisted(() => ({
  states: new Map<number, unknown>(),
  cursor: 0,
  effects: [] as Array<{ run: () => void; deps: readonly unknown[] | undefined }>,
  root: undefined as unknown,
}));

vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: (root: unknown) => { hooks.root = root; },
  }),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: (run: () => void, deps?: readonly unknown[]) => { hooks.effects.push({ run, deps }); },
  useLayoutEffect: () => undefined,
  useRef: (current: unknown) => ({ current }),
  useMemo: (calculate: () => unknown) => calculate(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!hooks.states.has(index)) hooks.states.set(index, typeof initial === "function" ? initial() : initial);
    return [hooks.states.get(index), (value: unknown) => hooks.states.set(index, value)];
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

async function setup(responsibleNumber: string) {
  const app = buildApp({ database: openDatabase(), requireAuth: true });
  const eventId = "dashboard-permission";
  const registerId = "register-1";
  const businessDate = "2026-12-02";
  const catalog = {
    eventId,
    products: [],
    quickEntries: [],
    staffMembers: [
      { responsibleNumber: "001", displayName: "一般担当者", role: "operator" },
      { responsibleNumber: "002", displayName: "責任者", role: "manager" },
    ],
  };
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal("window", { location: { search: "?register=1&role=staff", port: "" }, setInterval: vi.fn() });
  vi.stubGlobal("localStorage", { getItem: () => null });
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
  return { app, actor, catalog, businessSession, cashSession, appNode };
}

function renderApp(appNode: { type: (props: unknown) => ReactNode; props: unknown }, seeds?: Map<number, unknown>) {
  if (seeds) hooks.states = new Map(seeds);
  hooks.cursor = 0;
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
