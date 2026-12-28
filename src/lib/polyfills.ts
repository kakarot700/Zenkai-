// ─────────────────────────────────────────────────────────────
//  Chrome 64+ / Android 7+ WebView & Safari 13+ Runtime Polyfills
//
//  Imported FIRST in `src/main.tsx` before React or any app code.
//  Every polyfill is idempotent and guarded so modern engines pay zero cost.
// ─────────────────────────────────────────────────────────────

// 1. globalThis (Chrome 71+)
(function ensureGlobalThis() {
  if (typeof globalThis !== "undefined") return;
  const g: Record<string, unknown> =
    typeof self !== "undefined"
      ? (self as unknown as Record<string, unknown>)
      : typeof window !== "undefined"
        ? (window as unknown as Record<string, unknown>)
        : typeof global !== "undefined"
          ? (global as unknown as Record<string, unknown>)
          : {};
  try {
    Object.defineProperty(g, "globalThis", {
      value: g,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    g.globalThis = g;
  }
})();

// 2. Array.prototype.flat & Array.prototype.flatMap (Chrome 69+)
if (typeof Array.prototype.flat !== "function") {
  Object.defineProperty(Array.prototype, "flat", {
    value: function flat<T>(this: T[], depth?: number): unknown[] {
      const maxDepth = depth === undefined ? 1 : Math.floor(Number(depth)) || 0;
      const out: unknown[] = [];
      const flatten = (arr: unknown[], curDepth: number): void => {
        for (let i = 0; i < arr.length; i += 1) {
          if (!(i in arr)) continue;
          const item = arr[i];
          if (Array.isArray(item) && curDepth > 0) {
            flatten(item, curDepth - 1);
          } else {
            out.push(item);
          }
        }
      };
      flatten(Array.prototype.slice.call(this), maxDepth);
      return out;
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

if (typeof Array.prototype.flatMap !== "function") {
  Object.defineProperty(Array.prototype, "flatMap", {
    value: function flatMap<T, U>(
      this: T[],
      callback: (value: T, index: number, array: T[]) => U | readonly U[],
      thisArg?: unknown
    ): U[] {
      const out: U[] = [];
      for (let i = 0; i < this.length; i += 1) {
        if (!(i in this)) continue;
        const mapped = callback.call(thisArg, this[i], i, this);
        if (Array.isArray(mapped)) {
          for (let j = 0; j < mapped.length; j += 1) {
            if (j in mapped) out.push(mapped[j] as U);
          }
        } else {
          out.push(mapped as U);
        }
      }
      return out;
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// 3. Object.fromEntries (Chrome 73+)
if (typeof Object.fromEntries !== "function") {
  Object.defineProperty(Object, "fromEntries", {
    value: function fromEntries<T = unknown>(
      iterable: Iterable<readonly [PropertyKey, T]>
    ): Record<string, T> {
      const out: Record<string, T> = {};
      if (iterable == null) {
        throw new TypeError("Object.fromEntries requires an iterable");
      }
      for (const entry of iterable) {
        if (entry == null || typeof entry !== "object") {
          throw new TypeError("Iterator value is not an entry object");
        }
        const key = String((entry as readonly [PropertyKey, T])[0]);
        out[key] = (entry as readonly [PropertyKey, T])[1];
      }
      return out;
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// 4. Promise.allSettled (Chrome 76+)
if (typeof Promise.allSettled !== "function") {
  Object.defineProperty(Promise, "allSettled", {
    value: function allSettled<T>(
      promises: Iterable<T | PromiseLike<T>>
    ): Promise<Array<PromiseSettledResult<Awaited<T>>>> {
      const list = Array.from(promises);
      return Promise.all(
        list.map((item) =>
          Promise.resolve(item).then(
            (value): PromiseFulfilledResult<Awaited<T>> => ({
              status: "fulfilled",
              value: value as Awaited<T>,
            }),
            (reason): PromiseRejectedResult => ({
              status: "rejected",
              reason,
            })
          )
        )
      );
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// 5. String.prototype.matchAll (Chrome 73+)
if (typeof String.prototype.matchAll !== "function") {
  Object.defineProperty(String.prototype, "matchAll", {
    value: function matchAll(this: string, regexp: string | RegExp): IterableIterator<RegExpExecArray> {
      const str = String(this);
      let rx: RegExp;
      if (regexp instanceof RegExp) {
        if (!regexp.global) {
          throw new TypeError("String.prototype.matchAll called with a non-global RegExp argument");
        }
        rx = new RegExp(regexp.source, regexp.flags);
        rx.lastIndex = regexp.lastIndex;
      } else {
        rx = new RegExp(regexp, "g");
      }
      const matches: RegExpExecArray[] = [];
      let match: RegExpExecArray | null;
      while ((match = rx.exec(str)) !== null) {
        matches.push(match);
        if (match[0].length === 0) {
          rx.lastIndex += 1;
        }
      }
      return matches[Symbol.iterator]();
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// 6. String.prototype.replaceAll (Chrome 85+)
if (typeof String.prototype.replaceAll !== "function") {
  Object.defineProperty(String.prototype, "replaceAll", {
    value: function replaceAll(
      this: string,
      searchValue: string | RegExp,
      replaceValue: string | ((substring: string, ...args: unknown[]) => string)
    ): string {
      const str = String(this);
      if (searchValue instanceof RegExp) {
        if (!searchValue.global) {
          throw new TypeError("String.prototype.replaceAll called with a non-global RegExp argument");
        }
        return str.replace(searchValue, replaceValue as never);
      }
      const needle = String(searchValue);
      if (needle === "") {
        const chars = str.split("");
        if (typeof replaceValue === "function") {
          let out = replaceValue("", 0, str);
          for (let i = 0; i < chars.length; i += 1) {
            out += chars[i] + replaceValue("", i + 1, str);
          }
          return out;
        }
        return replaceValue + chars.join(replaceValue) + replaceValue;
      }
      if (typeof replaceValue === "function") {
        let result = "";
        let pos = 0;
        for (;;) {
          const idx = str.indexOf(needle, pos);
          if (idx === -1) {
            result += str.slice(pos);
            break;
          }
          result += str.slice(pos, idx) + replaceValue(needle, idx, str);
          pos = idx + needle.length;
        }
        return result;
      }
      return str.split(needle).join(String(replaceValue));
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// 7. queueMicrotask (Chrome 71+)
if (typeof globalThis.queueMicrotask !== "function") {
  const resolved = Promise.resolve();
  Object.defineProperty(globalThis, "queueMicrotask", {
    value: function queueMicrotask(callback: VoidFunction): void {
      resolved.then(callback).catch((err) => {
        setTimeout(() => {
          throw err;
        }, 0);
      });
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// 8. crypto.randomUUID (Chrome 92+, non-secure contexts, older WebViews)
export function generateFallbackUuidV4(): `${string}-${string}-${string}-${string}-${string}` {
  const bytes = new Uint8Array(16);
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC 4122
  const hex: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    hex.push((bytes[i] + 0x100).toString(16).slice(1));
  }
  return `${hex[0]}${hex[1]}${hex[2]}${hex[3]}-${hex[4]}${hex[5]}-${hex[6]}${hex[7]}-${hex[8]}${hex[9]}-${hex[10]}${hex[11]}${hex[12]}${hex[13]}${hex[14]}${hex[15]}`;
}

(function ensureRandomUuid() {
  if (typeof globalThis === "undefined") return;
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID !== "function") {
    try {
      Object.defineProperty(cryptoObj, "randomUUID", {
        value: generateFallbackUuidV4,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    } catch {
      // Some read-only crypto proxies reject defineProperty; fall back cleanly.
    }
  }
})();

export const POLYFILLED_ES_APIS = [
  "globalThis",
  "Array.prototype.flat",
  "Array.prototype.flatMap",
  "Object.fromEntries",
  "Promise.allSettled",
  "String.prototype.matchAll",
  "String.prototype.replaceAll",
  "queueMicrotask",
  "crypto.randomUUID",
] as const;
