import type { OopsContext, OopsPayload } from './types';

type ErrorInfo = NonNullable<OopsPayload['cause']>;

const MAX_CAUSE_DEPTH = 5;
const MAX_STRING = 10_000;

function clip(value: string): string {
  return value.length > MAX_STRING ? value.slice(0, MAX_STRING) + '…' : value;
}

function safeString(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    /* circular etc. */
  }
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

export function serializeError(error: unknown, depth = 0): ErrorInfo {
  if (error && typeof error === 'object') {
    const e = error as { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown };
    if (error instanceof Error || typeof e.message === 'string') {
      const info: ErrorInfo = {
        name: typeof e.name === 'string' ? e.name : 'Error',
        message: clip(typeof e.message === 'string' ? e.message : safeString(e.message)),
      };
      if (typeof e.stack === 'string') info.stack = clip(e.stack);
      if (e.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
        info.cause = serializeError(e.cause, depth + 1);
      }
      return info;
    }
  }
  return { name: 'NonError', message: clip(safeString(error)) };
}

/** Converts arbitrary user data to a JSON-safe (and structured-cloneable) object. */
export function toJsonSafe(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { _unserializable: safeString(value) };
  }
}

export function detectContext(): OopsContext {
  const g = globalThis as Record<string, unknown>;
  const SWScope = g.ServiceWorkerGlobalScope as (abstract new () => unknown) | undefined;
  const WScope = g.WorkerGlobalScope as (abstract new () => unknown) | undefined;
  if (typeof SWScope === 'function' && globalThis instanceof SWScope) return 'serviceworker';
  if (typeof WScope === 'function' && globalThis instanceof WScope) return 'worker';
  if (typeof g.window !== 'undefined' && typeof g.document !== 'undefined') return 'window';
  return 'unknown';
}

export function generateId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}
