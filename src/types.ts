/** Where the error was captured. */
export type OopsSource = 'error' | 'unhandledrejection' | 'manual';

/** Kind of JS global scope the library runs in. */
export type OopsContext = 'window' | 'serviceworker' | 'worker' | 'unknown';

/** Serialized error as sent to the server. Plain JSON-safe object. */
export interface OopsPayload {
  /** Unique id – lets the server de-duplicate if a response gets lost. */
  id: string;
  /** Unix timestamp (ms) of the moment the error was captured. */
  timestamp: number;
  source: OopsSource;
  context: OopsContext;
  name: string;
  message: string;
  stack?: string;
  /** Error `cause` chain, serialized. */
  cause?: Omit<OopsPayload, 'id' | 'timestamp' | 'source' | 'context' | 'url' | 'userAgent' | 'extra'>;
  /** Script location for `error` events. */
  filename?: string;
  lineno?: number;
  colno?: number;
  /** Page (or service worker script) URL. */
  url?: string;
  userAgent?: string;
  /** Arbitrary user data (from `capture(err, extra)` or `getExtra()`). */
  extra?: Record<string, unknown>;
}

/** Record stored in the buffer. */
export interface OopsRecord {
  id: string;
  createdAt: number;
  payload: OopsPayload;
}

/** Persistent storage backend of the buffer. */
export interface OopsStorage {
  /** Adds a record; when the buffer exceeds `maxSize`, oldest records are dropped. */
  add(record: OopsRecord, maxSize: number): Promise<void>;
  /** Returns up to `limit` oldest records. */
  list(limit: number): Promise<OopsRecord[]>;
  remove(ids: string[]): Promise<void>;
  count(): Promise<number>;
  close?(): void;
}

/**
 * Custom transport. Resolve (or return `true`) on success,
 * reject (or return `false`) when delivery failed and should be retried.
 */
export type OopsSender = (payloads: OopsPayload[]) => Promise<boolean | void>;

export interface OopsBufferOptions {
  /** URL the errors are POSTed to as JSON `{ "errors": OopsPayload[] }`. Required unless `send` is given. */
  endpoint?: string;
  /** Extra HTTP headers for the default transport. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Custom transport; replaces the default `fetch` POST. */
  send?: OopsSender;
  /** Name used for the IndexedDB database and the Web Lock. Default `mu-oops-buffer`. */
  name?: string;
  /** Delay (ms) before the first flush of the buffer after start. Default 3000. */
  initDelay?: number;
  /** Install global `error` / `unhandledrejection` handlers. Default true. */
  captureGlobal?: boolean;
  /** Max number of errors sent in one request. Default 20. */
  batchSize?: number;
  /** Max number of errors kept in the buffer; oldest are dropped. Default 500. */
  maxBufferSize?: number;
  /** First retry delay (ms); doubles with every failure. Default 5000. */
  retryBaseDelay?: number;
  /** Upper bound of the retry delay (ms). Default 300000 (5 min). */
  retryMaxDelay?: number;
  /** Timeout (ms) of one request of the default transport. Default 15000. */
  requestTimeout?: number;
  /** Additional data merged into every payload's `extra`. */
  getExtra?: () => Record<string, unknown> | undefined;
  /** Modify or drop (return `null`/`false`) a payload before it is buffered. */
  beforeCapture?: (payload: OopsPayload) => OopsPayload | null | false | undefined;
  /** Custom storage backend. Default: IndexedDB, falls back to memory. */
  storage?: OopsStorage;
  /** Called on internal failures of the library itself (never throws into the app). */
  onInternalError?: (error: unknown) => void;
}
