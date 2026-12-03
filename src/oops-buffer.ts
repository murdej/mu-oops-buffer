import { createLock } from './lock';
import { detectContext, generateId, serializeError, toJsonSafe } from './serialize';
import { createDefaultStorage } from './storage';
import type { OopsBufferOptions, OopsPayload, OopsSender, OopsSource, OopsStorage } from './types';

const DEFAULTS = {
  name: 'mu-oops-buffer',
  initDelay: 3000,
  captureGlobal: true,
  batchSize: 20,
  maxBufferSize: 500,
  retryBaseDelay: 5000,
  retryMaxDelay: 300_000,
  requestTimeout: 15_000,
};

/** Max body size for `fetch(..., { keepalive: true })` (browser limit is 64 KiB). */
const KEEPALIVE_LIMIT = 60_000;

interface EventTargetLike {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

/** Error thrown by the default transport for a non-retryable HTTP response. */
class PermanentRejection extends Error {}

export class OopsBuffer {
  private readonly opts: OopsBufferOptions & typeof DEFAULTS;
  private readonly storage: OopsStorage;
  private readonly sender: OopsSender;
  private readonly withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly context = detectContext();

  private started = false;
  /** True after the initial delay elapsed – from then on captures trigger sending. */
  private ready = false;
  private initTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private flushing?: Promise<boolean>;
  private flushAgain = false;

  constructor(options: OopsBufferOptions) {
    if (!options.endpoint && !options.send) {
      throw new Error('mu-oops-buffer: either `endpoint` or `send` option is required');
    }
    this.opts = { ...DEFAULTS, ...stripUndefined(options) };
    this.storage = options.storage ?? createDefaultStorage(this.opts.name);
    this.sender = options.send ?? this.fetchSender;
    this.withLock = createLock(`${this.opts.name}:flush`);
  }

  /**
   * Installs global handlers and schedules the first flush of the buffer
   * after `initDelay`, so it does not slow down the start of the application.
   */
  start(): this {
    if (this.started) return this;
    this.started = true;
    const target = globalThis as unknown as EventTargetLike;
    if (typeof target.addEventListener === 'function') {
      if (this.opts.captureGlobal) {
        target.addEventListener('error', this.onGlobalError);
        target.addEventListener('unhandledrejection', this.onUnhandledRejection);
      }
      target.addEventListener('online', this.onOnline);
    }
    this.initTimer = setTimeout(() => {
      this.initTimer = undefined;
      this.ready = true;
      void this.flush();
    }, this.opts.initDelay);
    return this;
  }

  /** Removes global handlers and cancels timers. Buffered errors stay stored. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.ready = false;
    const target = globalThis as unknown as EventTargetLike;
    if (typeof target.removeEventListener === 'function') {
      target.removeEventListener('error', this.onGlobalError);
      target.removeEventListener('unhandledrejection', this.onUnhandledRejection);
      target.removeEventListener('online', this.onOnline);
    }
    clearTimeout(this.initTimer);
    clearTimeout(this.retryTimer);
    this.initTimer = this.retryTimer = undefined;
  }

  /**
   * Stores the error in the buffer and (once started) tries to send it.
   * Resolves when the error is safely stored (not when it is delivered).
   */
  async capture(error: unknown, extra?: Record<string, unknown>): Promise<void> {
    await this.enqueue(error, 'manual', extra);
  }

  /** Number of errors waiting in the buffer. */
  pending(): Promise<number> {
    return this.storage.count();
  }

  /**
   * Sends everything in the buffer. Resolves `true` when the buffer was emptied,
   * `false` when delivery failed (a retry is then scheduled automatically).
   * In a service worker you can pass it to `event.waitUntil()`.
   */
  flush(): Promise<boolean> {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;

    const run = async (): Promise<boolean> => {
      let ok: boolean;
      do {
        this.flushAgain = false;
        ok = await this.withLock(() => this.drain()).catch((err) => {
          this.internalError(err);
          return false;
        });
      } while (ok && this.flushAgain);
      return ok;
    };

    this.flushing = run().then((ok) => {
      this.flushing = undefined;
      if (ok) {
        this.failures = 0;
      } else {
        this.failures++;
        this.scheduleRetry();
      }
      return ok;
    });
    return this.flushing;
  }

  /** Must be called with the lock held: reads, sends and removes batches until empty. */
  private async drain(): Promise<boolean> {
    for (;;) {
      const records = await this.storage.list(this.opts.batchSize);
      if (!records.length) return true;
      let delivered: boolean;
      try {
        delivered = (await this.sender(records.map((r) => r.payload))) !== false;
      } catch (err) {
        if (!(err instanceof PermanentRejection)) return false;
        // The server refused the data for good – drop it, otherwise it would block the queue forever.
        this.internalError(err);
        delivered = true;
      }
      if (!delivered) return false;
      await this.storage.remove(records.map((r) => r.id));
    }
  }

  private scheduleRetry(): void {
    if (!this.started || this.retryTimer) return;
    const delay = Math.min(
      this.opts.retryMaxDelay,
      this.opts.retryBaseDelay * 2 ** Math.min(this.failures - 1, 30),
    );
    // ±20 % jitter so that many tabs/clients do not retry at the same moment.
    const jittered = delay * (0.8 + Math.random() * 0.4);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush();
    }, jittered);
  }

  private async enqueue(error: unknown, source: OopsSource, extra?: Record<string, unknown>, location?: Partial<OopsPayload>): Promise<void> {
    try {
      let payload: OopsPayload | null | false | undefined = this.buildPayload(error, source, extra, location);
      if (this.opts.beforeCapture) payload = this.opts.beforeCapture(payload);
      if (!payload) return;
      await this.storage.add({ id: payload.id, createdAt: payload.timestamp, payload }, this.opts.maxBufferSize);
    } catch (err) {
      this.internalError(err);
      return;
    }
    if (this.ready) void this.flush();
  }

  private buildPayload(error: unknown, source: OopsSource, extra?: Record<string, unknown>, location?: Partial<OopsPayload>): OopsPayload {
    let globalExtra: Record<string, unknown> | undefined;
    try {
      globalExtra = this.opts.getExtra?.();
    } catch (err) {
      this.internalError(err);
    }
    const merged = globalExtra || extra ? toJsonSafe({ ...globalExtra, ...extra }) : undefined;
    const g = globalThis as { location?: { href?: string }; navigator?: { userAgent?: string } };
    const payload: OopsPayload = {
      id: generateId(),
      timestamp: Date.now(),
      source,
      context: this.context,
      ...serializeError(error),
      ...location,
    };
    if (g.location?.href) payload.url = g.location.href;
    if (g.navigator?.userAgent) payload.userAgent = g.navigator.userAgent;
    if (merged) payload.extra = merged;
    return payload;
  }

  private readonly onGlobalError = (event: ErrorEvent): void => {
    // Resource loading errors (img, script…) are not ErrorEvents with a message – skip them.
    if (!event || (event.error === undefined && typeof event.message !== 'string')) return;
    const location: Partial<OopsPayload> = {};
    if (event.filename) location.filename = event.filename;
    if (typeof event.lineno === 'number') location.lineno = event.lineno;
    if (typeof event.colno === 'number') location.colno = event.colno;
    const error = event.error ?? { name: 'Error', message: event.message };
    void this.enqueue(error, 'error', undefined, location);
  };

  private readonly onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    void this.enqueue(event?.reason, 'unhandledrejection');
  };

  private readonly onOnline = (): void => {
    if (this.ready) {
      this.failures = 0;
      void this.flush();
    }
  };

  private readonly fetchSender: OopsSender = async (payloads) => {
    const body = JSON.stringify({ errors: payloads });
    const headers = typeof this.opts.headers === 'function' ? this.opts.headers() : this.opts.headers;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), this.opts.requestTimeout) : undefined;
    try {
      const response = await fetch(this.opts.endpoint!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
        keepalive: body.length < KEEPALIVE_LIMIT,
        signal: controller?.signal,
      });
      if (response.ok) return true;
      const s = response.status;
      if (s >= 400 && s < 500 && s !== 408 && s !== 425 && s !== 429) {
        throw new PermanentRejection(`mu-oops-buffer: server rejected errors with HTTP ${s}, dropping ${payloads.length} record(s)`);
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  private internalError(err: unknown): void {
    try {
      if (this.opts.onInternalError) this.opts.onInternalError(err);
      else if (typeof console !== 'undefined') console.warn('[mu-oops-buffer]', err);
    } catch {
      /* never throw into the application */
    }
  }
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Creates and starts an {@link OopsBuffer}. */
export function createOopsBuffer(options: OopsBufferOptions): OopsBuffer {
  return new OopsBuffer(options).start();
}
