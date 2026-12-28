// ─────────────────────────────────────────────────────────────
//  Separated response-header timeout & per-chunk stream idle timeout.
//
//  Runtime-agnostic (zero Node imports) so both Vercel Node (`api/media.ts`)
//  and Cloudflare Pages (`functions/api/_shared.ts`) share identical timeout
//  semantics:
//    1. `headerTimeoutMs` only bounds connection + redirect + response headers.
//       Once headers arrive, the header timer is cleared so long active
//       transfers (>12s, up to 256 MiB) are never aborted mid-stream.
//    2. `idleTimeoutMs` wraps the response body and resets on every non-empty
//       chunk read. Only a stalled stream that produces no data for
//       `idleTimeoutMs` aborts the upstream fetch/stream.
// ─────────────────────────────────────────────────────────────

export const DEFAULT_HEADER_TIMEOUT_MS = 12_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 15_000;

export interface HeaderTimeoutHandle {
  controller: AbortController;
  clearHeaderTimeout: () => void;
  cleanup: () => void;
}

function makeTimeoutError(message: string): Error {
  if (typeof DOMException === "function") {
    return new DOMException(message, "TimeoutError");
  }
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

/**
 * Creates an `AbortController` bounded by `headerTimeoutMs` (and linked to an
 * optional caller `AbortSignal`). Call `clearHeaderTimeout()` as soon as
 * upstream response headers arrive so body streaming is governed solely by
 * caller cancellation and the per-chunk idle timeout.
 */
export function createHeaderTimeoutController(
  caller?: AbortSignal | null,
  headerTimeoutMs = DEFAULT_HEADER_TIMEOUT_MS
): HeaderTimeoutHandle {
  const controller = new AbortController();
  let headerTimer: ReturnType<typeof setTimeout> | null = null;

  const onCallerAbort = () => {
    clearHeaderTimeout();
    if (!controller.signal.aborted) {
      controller.abort(caller?.reason ?? new DOMException("Aborted", "AbortError"));
    }
  };

  const clearHeaderTimeout = () => {
    if (headerTimer !== null) {
      clearTimeout(headerTimer);
      headerTimer = null;
    }
  };

  const cleanup = () => {
    clearHeaderTimeout();
    caller?.removeEventListener("abort", onCallerAbort);
  };

  if (caller?.aborted) {
    controller.abort(caller.reason ?? new DOMException("Aborted", "AbortError"));
  } else {
    caller?.addEventListener("abort", onCallerAbort, { once: true });
    if (Number.isFinite(headerTimeoutMs) && headerTimeoutMs > 0) {
      headerTimer = setTimeout(() => {
        headerTimer = null;
        if (!controller.signal.aborted) {
          controller.abort(makeTimeoutError("Upstream response headers timed out."));
        }
      }, headerTimeoutMs);
    }
  }

  return { controller, clearHeaderTimeout, cleanup };
}

export interface IdleTimeoutWrapOptions {
  idleTimeoutMs?: number;
  onTimeout?: (error: Error) => void;
  onComplete?: () => void;
}

/**
 * Wraps a `ReadableStream<Uint8Array>` with a per-chunk idle timeout that
 * resets on every non-empty chunk read. If the stream stalls without producing
 * data for `idleTimeoutMs`, invokes `onTimeout(err)`, cancels the upstream
 * reader, and errors the returned stream.
 */
export function wrapStreamWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  options: IdleTimeoutWrapOptions = {}
): ReadableStream<Uint8Array> {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const reader = body.getReader();
  let finished = false;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  const finishOnce = () => {
    if (finished) return;
    finished = true;
    clearTimer();
    options.onComplete?.();
  };

  const readChunkWithIdleTimeout = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      return reader.read();
    }
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      let settled = false;
      activeTimer = setTimeout(() => {
        activeTimer = null;
        if (settled) return;
        settled = true;
        const err = makeTimeoutError("Upstream stream stalled (idle timeout).");
        options.onTimeout?.(err);
        void reader.cancel(err).catch(() => undefined);
        finishOnce();
        reject(err);
      }, idleTimeoutMs);

      reader.read().then(
        (result) => {
          clearTimer();
          if (settled) return;
          settled = true;
          resolve(result);
        },
        (err) => {
          clearTimer();
          if (settled) return;
          settled = true;
          finishOnce();
          reject(err);
        }
      );
    });
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await readChunkWithIdleTimeout();
          if (done) {
            finishOnce();
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        finishOnce();
        controller.error(err);
      }
    },
    cancel(reason) {
      finishOnce();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * Returns a `Response` whose body stream enforces `idleTimeoutMs` per chunk
 * while preserving status, statusText, and headers.
 */
export function wrapResponseWithIdleTimeout(
  response: Response,
  options: IdleTimeoutWrapOptions = {}
): Response {
  if (!response.body || response.status === 204 || response.status === 304) {
    options.onComplete?.();
    return response;
  }
  const wrappedBody = wrapStreamWithIdleTimeout(response.body, options);
  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
