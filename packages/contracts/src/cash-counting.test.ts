import { describe, expect, it } from "vitest";
import { createCashCheck } from "./cash-counting.js";

describe("cash counting", () => {
  it("calculates actual cash and shortage/overage", () => {
    const check = createCashCheck({ sessionId: "s1", kind: "opening", theoreticalYen: 1000, counted: [{ denomination: 500, quantity: 1 }, { denomination: 100, quantity: 4 }] });
    expect(check.countedYen).toBe(900); expect(check.differenceYen).toBe(-100);
  });
  it("rejects duplicate denominations and negative quantities", () => {
    expect(() => createCashCheck({ sessionId: "s1", kind: "closing", theoreticalYen: 0, counted: [{ denomination: 100, quantity: 1 }, { denomination: 100, quantity: 1 }] })).toThrow();
    expect(() => createCashCheck({ sessionId: "s1", kind: "closing", theoreticalYen: 0, counted: [{ denomination: 100, quantity: -1 }] })).toThrow();
  });
  it("rejects carryover larger than closing actual", () => {
    expect(() => createCashCheck({ sessionId: "s1", kind: "closing", theoreticalYen: 1000, carryoverYen: 1001, counted: [{ denomination: 1000, quantity: 1 }] })).toThrow();
  });
  it("allows negative theoretical cash for interim and closing checks (F-158)", () => {
    const interim = createCashCheck({ sessionId: "s1", kind: "interim", theoreticalYen: -100, counted: [] });
    expect(interim.countedYen).toBe(0); expect(interim.differenceYen).toBe(100);
    const closing = createCashCheck({ sessionId: "s1", kind: "closing", theoreticalYen: -100, counted: [{ denomination: 100, quantity: 1 }] });
    expect(closing.countedYen).toBe(100); expect(closing.differenceYen).toBe(200);
  });
  it("still rejects negative theoretical cash for opening and non-integer theoretical cash (F-158)", () => {
    expect(() => createCashCheck({ sessionId: "s1", kind: "opening", theoreticalYen: -100, counted: [] })).toThrow();
    expect(() => createCashCheck({ sessionId: "s1", kind: "interim", theoreticalYen: -100.5, counted: [] })).toThrow();
    expect(() => createCashCheck({ sessionId: "s1", kind: "closing", theoreticalYen: Number.NaN, counted: [] })).toThrow();
  });
});
