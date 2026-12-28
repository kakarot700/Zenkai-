import test from "node:test";
import assert from "node:assert/strict";
import {
  computeQuarterResDimensions,
  applyClampedBoxBlurAndColorMatrix,
  mountGlassWindowSystem,
} from "../../src/lib/wallpaperBlurBake.ts";

test("computeQuarterResDimensions scales viewport to 1/4-res with sane bounds", () => {
  assert.deepEqual(computeQuarterResDimensions(1440, 900), { width: 360, height: 225 });
  assert.deepEqual(computeQuarterResDimensions(390, 844), { width: 98, height: 211 });
  // Clamps very small dimensions to >= 64
  assert.deepEqual(computeQuarterResDimensions(100, 100), { width: 64, height: 64 });
  // Caps ultra-wide / 4K viewports at 360 to keep baked texture memory tiny
  assert.deepEqual(computeQuarterResDimensions(3840, 2160), { width: 360, height: 360 });
});

test("applyClampedBoxBlurAndColorMatrix preserves uniform neutral color with brightness(0.72) and zero edge vignette", () => {
  const width = 32;
  const height = 24;
  const src = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    src[i * 4] = 100;
    src[i * 4 + 1] = 100;
    src[i * 4 + 2] = 100;
    src[i * 4 + 3] = 255;
  }

  const out = applyClampedBoxBlurAndColorMatrix(src, width, height, 3);
  assert.equal(out.length, src.length);

  // For neutral gray (100,100,100), saturate(1.35) is a no-op and brightness(0.72) yields 72.
  // Corner pixels must match center pixels identically (16px edge-clamp eliminates edge vignette).
  const cornerIdx = 0;
  const centerIdx = (12 * width + 16) * 4;
  assert.equal(out[cornerIdx], 72);
  assert.equal(out[cornerIdx + 1], 72);
  assert.equal(out[cornerIdx + 2], 72);
  assert.equal(out[cornerIdx + 3], 255);
  assert.equal(out[centerIdx], 72);
  assert.equal(out[centerIdx + 1], 72);
  assert.equal(out[centerIdx + 2], 72);
});

test("applyClampedBoxBlurAndColorMatrix boosts chroma via saturate(1.35) and blurs sharp edges", () => {
  const width = 32;
  const height = 16;
  const src = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      // Left half pure blue-teal, right half dark slate
      if (x < width / 2) {
        src[idx] = 20;
        src[idx + 1] = 100;
        src[idx + 2] = 200;
      } else {
        src[idx] = 20;
        src[idx + 1] = 20;
        src[idx + 2] = 20;
      }
      src[idx + 3] = 255;
    }
  }

  const out = applyClampedBoxBlurAndColorMatrix(src, width, height, 3);
  // Boundary pixel should be smoothly blended between left and right halves
  const midIdx = (8 * width + 15) * 4;
  const leftIdx = (8 * width + 2) * 4;
  const rightIdx = (8 * width + 29) * 4;
  assert.ok(out[leftIdx + 2] > out[midIdx + 2]);
  assert.ok(out[midIdx + 2] > out[rightIdx + 2]);
  // Saturated blue channel on left should exceed raw 200 * 0.72 = 144 due to saturate(1.35)
  assert.ok(out[leftIdx + 2] > 144);
});

// ─────────────────────────────────────────────────────────────
//  Lightweight DOM Harness for mountGlassWindowSystem tests
// ─────────────────────────────────────────────────────────────

type LayoutOp = "read" | "write";

interface MockMutationRecord {
  type: "childList" | "attributes";
  target: MockElement;
  addedNodes: Array<MockElement | { nodeType: number }>;
  removedNodes: Array<MockElement | { nodeType: number }>;
  attributeName?: string;
}

class MockClassList {
  private set = new Set<string>();
  constructor(initial = "") {
    this.setFromString(initial);
  }
  setFromString(value: string) {
    this.set.clear();
    for (const part of value.split(/\s+/)) {
      if (part) this.set.add(part);
    }
  }
  toString() {
    return Array.from(this.set).join(" ");
  }
  contains(cls: string) {
    return this.set.has(cls);
  }
  add(...classes: string[]) {
    for (const c of classes) this.set.add(c);
  }
  remove(...classes: string[]) {
    for (const c of classes) this.set.delete(c);
  }
  toggle(cls: string, force?: boolean) {
    if (force === true) {
      this.set.add(cls);
      return true;
    }
    if (force === false) {
      this.set.delete(cls);
      return false;
    }
    if (this.set.has(cls)) {
      this.set.delete(cls);
      return false;
    }
    this.set.add(cls);
    return true;
  }
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  if (trimmed.includes(",")) {
    return trimmed.split(",").some((part) => matchesSimpleSelector(el, part));
  }
  if (trimmed.startsWith(":scope > ")) {
    // Handled by caller; strip :scope >
    return matchesSimpleSelector(el, trimmed.slice(":scope > ".length));
  }
  if (trimmed.includes(">")) {
    const parts = trimmed.split(">").map((p) => p.trim());
    let cur: MockElement | null = el;
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (!cur || !matchesSimpleSelector(cur, parts[i])) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  // Support compound class selectors like `.anime-backdrop.is-active`
  const classParts = trimmed.split(".").filter(Boolean);
  if (trimmed.startsWith(".") && classParts.length > 0) {
    return classParts.every((cls) => el.classList.contains(cls));
  }
  if (trimmed.startsWith("#")) {
    return el.id === trimmed.slice(1);
  }
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

class MockElement {
  nodeType = 1;
  tagName: string;
  id = "";
  classList: MockClassList;
  dataset: Record<string, string | undefined> = {};
  attributes = new Map<string, string>();
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  src = "";
  alt = "";
  decoding = "";
  rect = { top: 0, left: 0, width: 200, height: 120 };
  computedTransform = "none";
  closestCalls = 0;
  querySelectorCalls = 0;
  rectReads = 0;
  styleWrites = 0;
  textContentWrites = 0;
  private _textContent = "";
  private _styleValues: Record<string, string> = {};
  style: Record<string, string>;
  onMutation?: (record: MockMutationRecord) => void;
  onLayoutOp?: (op: LayoutOp) => void;

  constructor(tagName: string, className = "") {
    this.tagName = tagName.toUpperCase();
    this.classList = new MockClassList(className);
    this.style = new Proxy(this._styleValues, {
      set: (target, prop: string, value: string) => {
        target[prop] = value;
        this.styleWrites += 1;
        this.onLayoutOp?.("write");
        return true;
      },
      get: (target, prop: string) => {
        return target[prop] ?? "";
      },
    });
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }

  get textContent(): string {
    return this._textContent;
  }
  set textContent(val: string) {
    this._textContent = val;
    this.textContentWrites += 1;
  }

  get firstChild(): MockElement | null {
    return this.children[0] ?? null;
  }

  get isConnected(): boolean {
    if (this.tagName === "HTML") return true;
    let cur: MockElement | null = this.parentElement;
    while (cur) {
      if (cur.tagName === "HTML") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
  }

  private propagateHooks(child: MockElement) {
    if (this.onMutation && !child.onMutation) child.onMutation = this.onMutation;
    if (this.onLayoutOp && !child.onLayoutOp) child.onLayoutOp = this.onLayoutOp;
    for (const c of child.children) {
      child.propagateHooks(c);
    }
  }

  appendChild(child: MockElement): MockElement {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    this.propagateHooks(child);
    if (this.isConnected) {
      this.onMutation?.({
        type: "childList",
        target: this,
        addedNodes: [child],
        removedNodes: [],
      });
    }
    return child;
  }

  insertBefore(child: MockElement, ref: MockElement | null): MockElement {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    this.propagateHooks(child);
    if (this.isConnected) {
      this.onMutation?.({
        type: "childList",
        target: this,
        addedNodes: [child],
        removedNodes: [],
      });
    }
    return child;
  }

  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    const wasConnected = this.isConnected;
    const idx = parent.children.indexOf(this);
    if (idx >= 0) parent.children.splice(idx, 1);
    this.parentElement = null;
    if (wasConnected) {
      parent.onMutation?.({
        type: "childList",
        target: parent,
        addedNodes: [],
        removedNodes: [this],
      });
    }
  }

  matches(selector: string): boolean {
    return matchesSimpleSelector(this, selector);
  }

  closest(selector: string): MockElement | null {
    this.closestCalls += 1;
    if (this.matches(selector)) return this;
    let cur: MockElement | null = this.parentElement;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): MockElement | null {
    this.querySelectorCalls += 1;
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    if (selector.startsWith(":scope > ")) {
      const rest = selector.slice(":scope > ".length);
      if (rest.includes(" > ")) {
        const [firstSel, secondSel] = rest.split(" > ").map((s) => s.trim());
        for (const child of this.children) {
          if (child.matches(firstSel)) {
            for (const grand of child.children) {
              if (grand.matches(secondSel)) results.push(grand);
            }
          }
        }
        return results;
      }
      for (const child of this.children) {
        if (child.matches(rest)) results.push(child);
      }
      return results;
    }
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  getBoundingClientRect() {
    this.rectReads += 1;
    this.onLayoutOp?.("read");
    return { ...this.rect };
  }
}

interface GlassHarness {
  rootEl: MockElement;
  docEl: MockElement;
  headEl: MockElement;
  bodyEl: MockElement;
  layoutOps: LayoutOp[];
  rafQueue: Array<{ id: number; cb: () => void }>;
  getStyleEl: () => MockElement | null;
  getViewport: () => { innerWidth: number; innerHeight: number; scrollHeight: number; scrollY: number; scrollX: number };
  setViewport: (next: Partial<{ innerWidth: number; innerHeight: number; scrollHeight: number; scrollY: number; scrollX: number }>) => void;
  emitMutations: (records: MockMutationRecord[]) => void;
  triggerResize: () => void;
  triggerIntersection: (entries: Array<{ target: MockElement; isIntersecting: boolean }>) => void;
  triggerScroll: () => void;
  flushRaf: () => number;
  getComputedStyleCalls: () => number;
  resetComputedStyleCalls: () => void;
  createCard: (rectTop: number, rectLeft?: number, className?: string) => MockElement;
  restore: () => void;
}

function createGlassHarness(options: { supportsTimeline: boolean }): GlassHarness {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    CSS: g.CSS,
    MutationObserver: g.MutationObserver,
    ResizeObserver: g.ResizeObserver,
    IntersectionObserver: g.IntersectionObserver,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    getComputedStyle: g.getComputedStyle,
  };

  const layoutOps: LayoutOp[] = [];
  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  let nextRafId = 1;
  let computedStyleCalls = 0;

  const viewport = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollHeight: 2400,
    scrollY: 0,
    scrollX: 0,
  };

  let moCallback: ((records: MockMutationRecord[]) => void) | null = null;
  let moObservedRoot: MockElement | null = null;
  const roCallbacks: Array<() => void> = [];
  let ioCallback: ((entries: Array<{ target: MockElement; isIntersecting: boolean }>) => void) | null = null;
  const windowListeners = new Map<string, Set<() => void>>();

  const docEl = new MockElement("html");
  Object.defineProperty(docEl, "scrollHeight", {
    get: () => viewport.scrollHeight,
    configurable: true,
  });
  Object.defineProperty(docEl, "clientHeight", {
    get: () => viewport.innerHeight,
    configurable: true,
  });
  Object.defineProperty(docEl, "scrollTop", {
    get: () => viewport.scrollY,
    configurable: true,
  });

  const headEl = new MockElement("head");
  const bodyEl = new MockElement("body");
  const rootEl = new MockElement("div");
  rootEl.id = "root";

  const onMutation = (record: MockMutationRecord) => {
    if (!moCallback || !moObservedRoot) return;
    // Only dispatch mutations inside observed root
    let cur: MockElement | null = record.target;
    let inside = false;
    while (cur) {
      if (cur === moObservedRoot) {
        inside = true;
        break;
      }
      cur = cur.parentElement;
    }
    if (inside) {
      moCallback([record]);
    }
  };
  const onLayoutOp = (op: LayoutOp) => {
    layoutOps.push(op);
  };

  docEl.onMutation = onMutation;
  docEl.onLayoutOp = onLayoutOp;
  docEl.appendChild(headEl);
  docEl.appendChild(bodyEl);
  bodyEl.appendChild(rootEl);

  g.CSS = {
    supports: (prop: string) => options.supportsTimeline && prop.includes("animation-timeline"),
  };

  g.MutationObserver = class MockMO {
    private cb: (records: MockMutationRecord[]) => void;
    constructor(cb: (records: MockMutationRecord[]) => void) {
      this.cb = cb;
    }
    observe(target: MockElement) {
      moCallback = this.cb;
      moObservedRoot = target;
    }
    disconnect() {
      moCallback = null;
      moObservedRoot = null;
    }
  };

  g.ResizeObserver = class MockRO {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
    }
    observe() {
      roCallbacks.push(this.cb);
    }
    disconnect() {
      const idx = roCallbacks.indexOf(this.cb);
      if (idx >= 0) roCallbacks.splice(idx, 1);
    }
  };

  g.IntersectionObserver = class MockIO {
    constructor(cb: (entries: Array<{ target: MockElement; isIntersecting: boolean }>) => void) {
      ioCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {
      ioCallback = null;
    }
  };

  const requestAnimationFrameMock = (cb: () => void) => {
    const id = nextRafId;
    nextRafId += 1;
    rafQueue.push({ id, cb });
    return id;
  };
  const cancelAnimationFrameMock = (id: number) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };

  g.requestAnimationFrame = requestAnimationFrameMock;
  g.cancelAnimationFrame = cancelAnimationFrameMock;

  g.getComputedStyle = (el: MockElement) => {
    computedStyleCalls += 1;
    return {
      transform: el.computedTransform,
      filter: "none",
      perspective: "none",
    };
  };

  g.document = {
    documentElement: docEl,
    head: headEl,
    body: bodyEl,
    getElementById: (id: string) => (id === "root" ? rootEl : null),
    createElement: (tag: string) => {
      const el = new MockElement(tag);
      el.onMutation = onMutation;
      el.onLayoutOp = onLayoutOp;
      return el;
    },
    querySelector: (sel: string) => docEl.querySelector(sel),
    querySelectorAll: (sel: string) => docEl.querySelectorAll(sel),
  };

  g.window = {
    get innerWidth() {
      return viewport.innerWidth;
    },
    get innerHeight() {
      return viewport.innerHeight;
    },
    get scrollY() {
      return viewport.scrollY;
    },
    get scrollX() {
      return viewport.scrollX;
    },
    addEventListener(type: string, cb: () => void) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      windowListeners.get(type)?.delete(cb);
    },
    requestAnimationFrame: requestAnimationFrameMock,
    cancelAnimationFrame: cancelAnimationFrameMock,
  };

  return {
    rootEl,
    docEl,
    headEl,
    bodyEl,
    layoutOps,
    rafQueue,
    getStyleEl: () => headEl.children.find((c) => c.id === "zenkai-lg-window-keyframes") ?? null,
    getViewport: () => ({ ...viewport }),
    setViewport: (next) => {
      Object.assign(viewport, next);
    },
    emitMutations: (records) => {
      moCallback?.(records);
    },
    triggerResize: () => {
      for (const cb of [...roCallbacks]) cb();
    },
    triggerIntersection: (entries) => {
      ioCallback?.(entries);
    },
    triggerScroll: () => {
      windowListeners.get("scroll")?.forEach((cb) => cb());
    },
    flushRaf: () => {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const item of pending) item.cb();
      return pending.length;
    },
    getComputedStyleCalls: () => computedStyleCalls,
    resetComputedStyleCalls: () => {
      computedStyleCalls = 0;
    },
    createCard: (rectTop: number, rectLeft = 16, className = "card-light") => {
      const card = new MockElement("div", className);
      card.rect = { top: rectTop, left: rectLeft, width: 220, height: 140 };
      card.onMutation = onMutation;
      card.onLayoutOp = onLayoutOp;
      return card;
    },
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete g[key];
        else g[key] = value;
      }
    },
  };
}

function assertReadBeforeWrite(ops: LayoutOp[], expectedReads: number, expectedWrites: number) {
  const reads = ops.filter((op) => op === "read").length;
  const writes = ops.filter((op) => op === "write").length;
  assert.equal(reads, expectedReads, `expected ${expectedReads} reads, got ${reads}`);
  assert.equal(writes, expectedWrites, `expected ${expectedWrites} writes, got ${writes}`);
  const firstWriteIdx = ops.indexOf("write");
  const lastReadIdx = ops.lastIndexOf("read");
  assert.ok(firstWriteIdx > 0, "expected writes after reads");
  assert.ok(
    lastReadIdx < firstWriteIdx,
    `expected all reads before first write (lastRead=${lastReadIdx}, firstWrite=${firstWriteIdx})`
  );
}

test("mountGlassWindowSystem ignores unrelated class mutations and non-glass DOM insertions under #root", (t) => {
  const h = createGlassHarness({ supportsTimeline: true });
  t.after(() => h.restore());

  const card = h.createCard(100, 20);
  h.rootEl.appendChild(card);

  const unmount = mountGlassWindowSystem({ blobUrl: "blob:test-1", liteActive: false });
  t.after(() => unmount());

  const styleEl = h.getStyleEl();
  assert.ok(styleEl, "expected keyframes style element on mount");
  assert.equal(styleEl.textContentWrites, 1);
  assert.equal(h.rafQueue.length, 0);

  // Unrelated class mutations (hover, tooltip, search input, root wrapper)
  const tooltip = new MockElement("div", "tooltip");
  const button = new MockElement("button", "nav-btn");
  h.rootEl.appendChild(tooltip);
  h.rootEl.appendChild(button);
  assert.equal(h.rafQueue.length, 0, "non-glass DOM insertions must not schedule sync");

  tooltip.classList.add("is-visible");
  h.emitMutations([
    { type: "attributes", target: tooltip, addedNodes: [], removedNodes: [], attributeName: "class" },
    { type: "attributes", target: button, addedNodes: [], removedNodes: [], attributeName: "class" },
    { type: "attributes", target: h.rootEl, addedNodes: [], removedNodes: [], attributeName: "class" },
    {
      type: "childList",
      target: tooltip,
      addedNodes: [{ nodeType: 3 }],
      removedNodes: [{ nodeType: 3 }],
    },
  ]);

  assert.equal(h.rafQueue.length, 0, "unrelated class and text mutations must not schedule sync");
  assert.equal(styleEl.textContentWrites, 1, "updateScrollKeyframes must not rewrite stylesheet");

  // Removing unrelated nodes also must not schedule sync
  tooltip.remove();
  button.remove();
  assert.equal(h.rafQueue.length, 0, "removing non-glass nodes must not schedule sync");
});

test("mountGlassWindowSystem suppresses self-inserted .lg-backdrop-clip and .bf-clip mutations", (t) => {
  const h = createGlassHarness({ supportsTimeline: true });
  t.after(() => h.restore());

  const card = h.createCard(80, 12);
  const toolbar = new MockElement("nav", "liquid-toolbar");
  h.rootEl.appendChild(card);
  h.rootEl.appendChild(toolbar);

  // Because appendChild / insertBefore dispatch live childList mutations to the observer,
  // inserting .lg-backdrop-clip and .bf-clip inside runSync() would schedule a follow-up rAF
  // if self-mutations were not filtered.
  const unmount = mountGlassWindowSystem({ blobUrl: "blob:self-mut", liteActive: true });
  t.after(() => unmount());

  assert.equal(card.dataset.glassWindow, "ready");
  assert.equal(toolbar.dataset.bfSubres, "on");
  assert.equal(
    h.rafQueue.length,
    0,
    "self-inserted .lg-backdrop-clip and .bf-clip nodes must not schedule a follow-up animation frame"
  );

  // Also verify self-inserted nodes emitted directly in a batch are ignored
  const clip = card.querySelector(":scope > .lg-backdrop-clip")!;
  const bfClip = toolbar.querySelector(":scope > .bf-clip")!;
  h.emitMutations([
    { type: "childList", target: card, addedNodes: [clip], removedNodes: [] },
    { type: "childList", target: toolbar, addedNodes: [bfClip], removedNodes: [] },
    { type: "attributes", target: clip, addedNodes: [], removedNodes: [], attributeName: "class" },
    { type: "attributes", target: bfClip, addedNodes: [], removedNodes: [], attributeName: "class" },
  ]);
  assert.equal(h.rafQueue.length, 0);
});

test("updateScrollKeyframes caches viewport and scrollHeight dimensions", (t) => {
  const h = createGlassHarness({ supportsTimeline: true });
  t.after(() => h.restore());

  h.rootEl.appendChild(h.createCard(40, 10));
  const unmount = mountGlassWindowSystem({ blobUrl: "blob:cache", liteActive: false });
  t.after(() => unmount());

  const styleEl = h.getStyleEl()!;
  assert.equal(styleEl.textContentWrites, 1);
  assert.match(styleEl.textContent, /translate3d\(0, 1600px, 0\)/);
  assert.match(styleEl.textContent, /--lg-vw: 1280px; --lg-vh: 800px;/);

  // Unchanged dimensions on ResizeObserver and MutationObserver syncs -> no rewrite
  h.triggerResize();
  const card2 = h.createCard(220, 10);
  h.rootEl.appendChild(card2);
  assert.equal(h.flushRaf(), 1);
  assert.equal(styleEl.textContentWrites, 1, "must not rewrite stylesheet when dimensions are unchanged");

  // Changing viewport width triggers rewrite
  h.setViewport({ innerWidth: 1440 });
  h.triggerResize();
  assert.equal(styleEl.textContentWrites, 2);
  assert.match(styleEl.textContent, /--lg-vw: 1440px; --lg-vh: 800px;/);

  // Changing viewport height triggers rewrite
  h.setViewport({ innerHeight: 900 });
  h.triggerResize();
  assert.equal(styleEl.textContentWrites, 3);
  assert.match(styleEl.textContent, /translate3d\(0, 1500px, 0\)/);
  assert.match(styleEl.textContent, /--lg-vw: 1440px; --lg-vh: 900px;/);

  // Changing documentElement.scrollHeight triggers rewrite
  h.setViewport({ scrollHeight: 3200 });
  h.triggerResize();
  assert.equal(styleEl.textContentWrites, 4);
  assert.match(styleEl.textContent, /translate3d\(0, 2300px, 0\)/);

  // Repeated resize with identical dimensions does not rewrite
  h.triggerResize();
  assert.equal(styleEl.textContentWrites, 4);
});

test("syncCardOffsetsBatch performs all getBoundingClientRect reads before any style writes on 100 cards (runSync and ResizeObserver)", (t) => {
  const h = createGlassHarness({ supportsTimeline: true });
  t.after(() => h.restore());

  h.setViewport({ scrollY: 120, scrollX: 10 });
  const cards: MockElement[] = [];
  for (let i = 0; i < 100; i += 1) {
    const card = h.createCard(i * 150, 24);
    cards.push(card);
    h.rootEl.appendChild(card);
  }

  // Pass 1: initial runSync() on mount
  h.layoutOps.length = 0;
  const unmount = mountGlassWindowSystem({ blobUrl: "blob:batch", liteActive: false });
  t.after(() => unmount());

  // 100 reads followed by 200 writes (style.top + style.left per card)
  assertReadBeforeWrite(h.layoutOps, 100, 200);
  const firstImg = cards[0].querySelector(":scope > .lg-backdrop-clip > .lg-backdrop-img")!;
  assert.equal(firstImg.style.top, "-120px");
  assert.equal(firstImg.style.left, "-34px");

  // Pass 2: ResizeObserver callback batches all 100 tracked cards without interleaving
  h.layoutOps.length = 0;
  h.setViewport({ scrollY: 200, scrollX: 0 });
  h.triggerResize();
  assertReadBeforeWrite(h.layoutOps, 100, 200);
  assert.equal(firstImg.style.top, "-200px");
  assert.equal(firstImg.style.left, "-24px");
});

test("syncCardOffsetsBatch batches reads before writes in fallback subscribeScroll mode", (t) => {
  const h = createGlassHarness({ supportsTimeline: false });
  t.after(() => h.restore());

  const transformedRail = new MockElement("div", "rail");
  transformedRail.computedTransform = "translate3d(0px, 0px, 0px)";
  h.rootEl.appendChild(transformedRail);

  const jsCards: MockElement[] = [];
  for (let i = 0; i < 5; i += 1) {
    const card = h.createCard(50 + i * 160, 12);
    jsCards.push(card);
    transformedRail.appendChild(card);
  }
  // A non-transformed card should stay in "fixed" mode and be skipped during JS scroll sync
  const fixedCard = h.createCard(900, 12);
  h.rootEl.appendChild(fixedCard);

  h.layoutOps.length = 0;
  const unmount = mountGlassWindowSystem({ blobUrl: "blob:fallback", liteActive: false });
  t.after(() => unmount());

  // On mount, only the 5 JS-synced cards need layout reads/writes (1 transform write each)
  assertReadBeforeWrite(h.layoutOps, 5, 5);
  assert.equal(fixedCard.dataset.lgScrollSync, "fixed");
  assert.equal(fixedCard.rectReads, 0);

  // Mark 3 of the 5 JS cards as visible via IntersectionObserver
  h.triggerIntersection([
    { target: jsCards[0], isIntersecting: true },
    { target: jsCards[1], isIntersecting: true },
    { target: jsCards[2], isIntersecting: true },
    { target: jsCards[3], isIntersecting: false },
    { target: jsCards[4], isIntersecting: false },
  ]);

  // Simulate scroll event -> scrollHub rAF -> syncCardOffsetsBatch(visibleFallbackCards)
  h.layoutOps.length = 0;
  jsCards[0].rect.top = -40;
  jsCards[1].rect.top = 120;
  jsCards[2].rect.top = 280;
  h.setViewport({ scrollY: 90 });
  h.triggerScroll();
  assert.equal(h.flushRaf(), 1);

  assertReadBeforeWrite(h.layoutOps, 3, 3);
  const img0 = jsCards[0].querySelector(":scope > .lg-backdrop-clip > .lg-backdrop-img")!;
  assert.equal(img0.style.transform, "translate3d(-12px, 40px, 0)");
});

test("already-tracked cards are skipped on incremental DOM additions, and disconnected / anime-backdrop transitions clean up and re-attach", (t) => {
  const h = createGlassHarness({ supportsTimeline: false });
  t.after(() => h.restore());

  const cardA = h.createCard(60, 16);
  const cardB = h.createCard(240, 16);
  h.rootEl.appendChild(cardA);
  h.rootEl.appendChild(cardB);

  const unmount = mountGlassWindowSystem({ blobUrl: "blob:track", liteActive: false });
  t.after(() => unmount());

  assert.equal(cardA.dataset.glassWindow, "ready");
  assert.equal(cardB.dataset.glassWindow, "ready");

  const cardAClosestBefore = cardA.closestCalls;
  const cardAQueryBefore = cardA.querySelectorCalls;
  const cardBClosestBefore = cardB.closestCalls;
  const cardBQueryBefore = cardB.querySelectorCalls;
  h.resetComputedStyleCalls();

  // Append a third card -> only cardC should be inspected and attached
  const cardC = h.createCard(420, 16);
  h.rootEl.appendChild(cardC);
  assert.equal(h.flushRaf(), 1);

  assert.equal(cardC.dataset.glassWindow, "ready");
  assert.equal(cardA.closestCalls, cardAClosestBefore, "tracked cardA must skip closest()");
  assert.equal(cardA.querySelectorCalls, cardAQueryBefore, "tracked cardA must skip :scope queries");
  assert.equal(cardB.closestCalls, cardBClosestBefore, "tracked cardB must skip closest()");
  assert.equal(cardB.querySelectorCalls, cardBQueryBefore, "tracked cardB must skip :scope queries");
  // getComputedStyle ran only for cardC's ancestor chain (#root), not for cardA or cardB
  assert.equal(h.getComputedStyleCalls(), 1);

  // Disconnect cardB -> cleaned up on next sync
  cardB.remove();
  assert.equal(h.flushRaf(), 1);
  assert.equal(cardB.dataset.glassWindow, undefined);
  assert.equal(cardB.querySelector(":scope > .lg-backdrop-clip"), null);

  // Activate .anime-backdrop.is-active (e.g. navigating to AnimeDetail with banner) -> detaches remaining cards
  const backdrop = new MockElement("div", "anime-backdrop");
  h.rootEl.appendChild(backdrop);
  assert.equal(h.flushRaf(), 1);
  assert.equal(cardA.dataset.glassWindow, "ready", "inactive anime-backdrop must keep cards attached");

  backdrop.classList.add("is-active");
  h.emitMutations([
    { type: "attributes", target: backdrop, addedNodes: [], removedNodes: [], attributeName: "class" },
  ]);
  assert.equal(h.flushRaf(), 1);
  assert.equal(cardA.dataset.glassWindow, undefined, "active anime-backdrop must detach cardA");
  assert.equal(cardC.dataset.glassWindow, undefined, "active anime-backdrop must detach cardC");
  assert.equal(cardA.querySelector(":scope > .lg-backdrop-clip"), null);

  // Deactivate .anime-backdrop.is-active (returning to Home/Browse) -> cleanly re-attaches cards
  backdrop.classList.remove("is-active");
  h.emitMutations([
    { type: "attributes", target: backdrop, addedNodes: [], removedNodes: [], attributeName: "class" },
  ]);
  assert.equal(h.flushRaf(), 1);
  assert.equal(cardA.dataset.glassWindow, "ready", "cardA must re-attach after banner closes");
  assert.equal(cardC.dataset.glassWindow, "ready", "cardC must re-attach after banner closes");
  assert.ok(cardA.querySelector(":scope > .lg-backdrop-clip > .lg-backdrop-img"));
  assert.ok(cardC.querySelector(":scope > .lg-backdrop-clip > .lg-backdrop-img"));
});

