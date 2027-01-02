/// <reference types="bun" />
import { expect, test } from "bun:test";
import {
  checkBudget,
  formatModelPricing,
  pricingTier,
  readCostCap
} from "./cost";

test("invalid catalog prices cannot break the picker or produce misleading prices", () => {
  const pricing = {
    prompt: "0.12 invalid",
    image: "-0.5",
    request: "Infinity"
  };
  expect(pricingTier(pricing, "test/model")).toBeNull();
  expect(formatModelPricing(pricing, "test/model")).toBeNull();
  const mixed = { ...pricing, completion: "0.000005" };
  expect(pricingTier(mixed, "test/model")).toBe("$$");
  expect(formatModelPricing(mixed, "test/model")).toBe("$5/1M out");
});

test("a zero cap blocks requests and only an empty field removes it", () => {
  const read = (value: string, badInput = false) =>
    readCostCap({ value, validity: { badInput } });
  expect(read("0")).toBe(0);
  expect(read("")).toBeNull();
  expect(read("0.005")).toBe(0.005);
  for (const invalid of ["-1", "1oops", "Infinity"]) {
    expect(() => read(invalid)).toThrow("nonnegative");
  }
  expect(() => read("", true)).toThrow("valid");
  for (const name of ["Session", "Chain"] as const) {
    expect(() => checkBudget(name, 0, 0, null)).toThrow("reached");
    expect(() => checkBudget(name, 0, 0, 0.01)).toThrow("reached");
    expect(() => checkBudget(name, null, 10, 100)).not.toThrow();
  }
});

test("known costs and reservations count toward caps without rejecting a decimal sum at the cap", () => {
  expect(() => checkBudget("Session", 0.3, 0.1, 0.2)).not.toThrow();
  expect(() => checkBudget("Chain", 0.3, 0.1, 0.20001)).toThrow("exceeded");
  expect(() => checkBudget("Session", 0.3, 0.3, null)).toThrow("reached");
  expect(() => checkBudget("Session", 0.3, 0.1, null)).not.toThrow();
});
