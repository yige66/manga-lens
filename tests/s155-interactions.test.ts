import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberFocus } from "../src/ui/focus.js";

// Run the real options page listeners without a browser or access to stored credentials.
class Control extends EventTarget {
  value = "";
  textContent = "";
  dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  hidden = false;
  expired = false;
  focus = vi.fn();
  setSelectionRange = vi.fn();
  toggleAttribute(name: string, on: boolean) { if (name === "data-expired") this.expired = on; }
  click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
}

const fields = new Map<string, Control>();
const field = (id: string) => fields.get(id)!;
const store = vi.fn();
let events: EventTarget;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  fields.clear();
  events = new EventTarget();
  store.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.stubGlobal("document", {
    addEventListener: events.addEventListener.bind(events), querySelectorAll: () => [],
    querySelector(selector: string) {
      if (!fields.has(selector)) fields.set(selector, new Control());
      return field(selector);
    }
  });
  vi.stubGlobal("chrome", {
    runtime: { getURL: (path: string) => path },
    storage: {
      local: { get: async () => ({ glossary: [{ from: "A", to: "甲" }] }), set: store },
      onChanged: { addListener: vi.fn() }
    }
  });
  await import("../src/options/index.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function editTerms(value: string) {
  field("#glossary").value = value;
  field("#glossary").dispatchEvent(new Event("input"));
  events.dispatchEvent(new Event("input"));
}

function keydown(options: Partial<KeyboardEvent>) {
  const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "s", ...options });
  events.dispatchEvent(event);
  return event.defaultPrevented;
}

it("restores a temporarily disabled control only while focus is still lost", () => {
  vi.stubGlobal("HTMLElement", Control);
  const target = Object.assign(field("#enabled"), { isConnected: true });
  const doc: { activeElement: Control; body: Control } = { activeElement: target, body: new Control() };
  vi.stubGlobal("document", doc);
  const restore = rememberFocus();
  doc.activeElement = field("#glossary");
  restore();
  expect(target.focus).not.toHaveBeenCalled();
  doc.activeElement = doc.body;
  restore();
  expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
  target.isConnected = false;
  restore();
  expect(target.focus).toHaveBeenCalledTimes(1);
});

it("explains when a whole page can be sent without changing the user's stored preference", () => {
  const toggle = field("#pageVisionFallback");
  const original = toggle.checked;
  for (const kind of ["bridge", "openai", "bridge"]) {
    field("#provider").value = kind;
    field("#provider").dispatchEvent(new Event("change"));
    expect(field("#visionHelp").hidden).toBe(kind !== "openai");
    expect(field("#visionLocal").hidden).toBe(kind === "openai");
    expect(toggle.checked).toBe(original);
  }
  expect(store).not.toHaveBeenCalled();
});

it("counts valid names, points at the first rejected line, and selects it without changing the glossary", async () => {
  expect(field("#termCount").textContent).toBe("1 组");
  const valid = "First=甲🌙\n\n";
  const duplicate = "FIRST=重复";
  editTerms(valid + duplicate + "\nmissing\nNext=乙");
  expect(field("#termCount").textContent).toBe("2 组");
  expect(field("#termHint").textContent).toMatch(/第 3 行.*第 1 行/);
  expect(field("#locateTerm").hidden).toBe(false);
  field("#locateTerm").click();
  expect(field("#glossary").focus).toHaveBeenCalled();
  expect(field("#glossary").setSelectionRange).toHaveBeenCalledWith(valid.length, valid.length + duplicate.length);
  field("#save").click();
  await vi.advanceTimersByTimeAsync(0);
  expect(store.mock.calls[0][0].glossary).toEqual([{ from: "First", to: "甲🌙" }, { from: "Next", to: "乙" }]);
  expect(field("#status").textContent).toContain("跳过 2 行");
  editTerms(valid + "missing");
  expect(field("#termHint").textContent).toMatch(/第 3 行.*原文=译文/);
  editTerms("\n ");
  expect(field("#termCount").textContent).toBe("0 组");
  expect(field("#termHint").textContent).toBe("");
  expect(field("#locateTerm").hidden).toBe(true);
  field("#restore").click();
  expect(field("#termCount").textContent).not.toBe("0 组");
});

it("saves once via Ctrl or Command S and leaves unrelated or composing keystrokes alone", async () => {
  for (const modifiers of [{}, { ctrlKey: true, altKey: true }, { metaKey: true, shiftKey: true },
    { ctrlKey: true, isComposing: true }, { ctrlKey: true, key: "x" }]) {
    expect(keydown(modifiers)).toBe(false);
  }
  expect(store).not.toHaveBeenCalled();
  expect(keydown({ ctrlKey: true })).toBe(true);
  expect(keydown({ ctrlKey: true })).toBe(true);
  expect(store).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(keydown({ metaKey: true, repeat: true })).toBe(true);
  expect(store).toHaveBeenCalledTimes(1);
  expect(keydown({ metaKey: true, key: "S" })).toBe(true);
  expect(store).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3001);
  expect(field("#status").expired).toBe(true);
});

it("retains save errors until a new action and prevents an old success timer from hiding them", async () => {
  field("#save").click();
  await vi.advanceTimersByTimeAsync(1000);
  store.mockRejectedValueOnce(new Error("private"));
  field("#save").click();
  await vi.advanceTimersByTimeAsync(7000);
  const status = field("#status");
  expect(status.textContent).toBe("保存失败，请重试");
  expect(status.expired).toBe(false);
  expect(field("#save").disabled).toBe(false);
  editTerms("A=甲");
  expect(status.textContent).toBe("尚未保存");
  expect(status.dataset.state).toBe("");
});
