import { expect, it } from "vitest";
import { printerDispatchReadiness, type PrinterStatusObservation } from "./index.js";

const unknown = { support: "unknown", reason: "未確認" } as const;
const connected = { support: "supported", value: true } as const;
const disconnected = { support: "supported", value: false } as const;
const observation: PrinterStatusObservation = {
  observedAt: "2026-08-02T00:00:00.000Z",
  reachable: connected,
  online: unknown,
  coverOpen: unknown,
  drawerOpen: unknown,
  paper: unknown,
  error: unknown,
  raw: null,
};

it.each<[Partial<PrinterStatusObservation>, string]>([
  [{}, "ready"],
  [{ reachable: unknown, online: connected }, "unknown"],
  [{ reachable: disconnected }, "offline"],
  [{ online: disconnected }, "offline"],
  [{ reachable: disconnected, paper: { support: "supported", value: "empty" } }, "paper_out"],
  [{ online: disconnected, coverOpen: connected, paper: { support: "supported", value: "empty" } }, "cover_open"],
])("プリンターの観測値 %j を %s と判定する", (overrides, expected) => {
  expect(printerDispatchReadiness({ ...observation, ...overrides })).toBe(expected);
});
