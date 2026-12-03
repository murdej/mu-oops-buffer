# mu-oops-buffer

Captures client-side JavaScript/TypeScript errors and reliably delivers them to your server.

- catches uncaught errors and unhandled promise rejections (plus manual `capture()`),
- stores every error in a persistent buffer (**IndexedDB**) first, so nothing is lost when the
  network or the server is down, nor when the page is reloaded,
- retries with exponential backoff and immediately when the browser goes back `online`,
- uses the **Web Locks API** so an error is never sent twice, even when the app is open in
  several windows/tabs or in a service worker at the same time,
- works on a page, in a web worker and in a **service worker**,
- defers its start-up work by a few seconds so it does not slow down your app.

## Install

```sh
pnpm add mu-oops-buffer
```

## Usage

```ts
import { createOopsBuffer } from 'mu-oops-buffer';

const oops = createOopsBuffer({
  endpoint: '/api/client-errors',
  getExtra: () => ({ appVersion: '1.2.3', userId: currentUser?.id }),
});

// manual reporting
try {
  doSomething();
} catch (err) {
  oops.capture(err, { action: 'doSomething' });
}
```

### Service worker

```ts
import { createOopsBuffer } from 'mu-oops-buffer';

const oops = createOopsBuffer({ endpoint: '/api/client-errors' });

// A service worker may be terminated at any time, so pending retries can be lost –
// the buffer is persistent though, and it is flushed again on the next start.
// You can also flush explicitly, e.g. on activation or in a Background Sync handler:
self.addEventListener('activate', (event) => event.waitUntil(oops.flush()));
```

Page and service worker of the same origin share one buffer and one lock (same `name`),
so it does not matter which of them sends the errors.

## How it works

1. `start()` (called by `createOopsBuffer`) installs the global `error` / `unhandledrejection`
   handlers right away, so early errors are not lost – they are only stored.
2. After `initDelay` (default 3 s) the buffer is flushed: anything left from previous runs is sent.
3. Every new error is stored in the buffer and a flush is triggered.
4. A flush takes an exclusive Web Lock, then repeatedly reads the oldest batch, sends it and
   removes it from the buffer after a successful delivery. Reading, sending and removing all
   happen under the lock, so no other tab can send the same record.
5. When delivery fails, a retry is scheduled (`retryBaseDelay` doubling up to `retryMaxDelay`, with jitter).

## Server side

The default transport sends `POST <endpoint>` with `Content-Type: application/json`:

```json
{
  "errors": [
    {
      "id": "8f1c…",
      "timestamp": 1764748800000,
      "source": "error",
      "context": "window",
      "name": "TypeError",
      "message": "x is undefined",
      "stack": "…",
      "filename": "https://example.com/app.js",
      "lineno": 10,
      "colno": 5,
      "url": "https://example.com/page",
      "userAgent": "…",
      "extra": { "appVersion": "1.2.3" }
    }
  ]
}
```

- Any `2xx` response means delivered.
- `408`, `425`, `429`, `5xx` and network errors mean “try again later”.
- Other `4xx` responses mean the server refuses the data for good: the batch is dropped
  (and reported via `onInternalError`) so it does not block the buffer forever.

Delivery is *at least once*: if the server stores the batch but the response is lost, it will be
sent again. Use `id` to de-duplicate on the server.

## Options

| option | default | description |
| --- | --- | --- |
| `endpoint` | – | URL to POST errors to. Required unless `send` is given. |
| `headers` | – | Extra headers, object or function returning an object. |
| `send` | fetch POST | Custom transport `(payloads) => Promise<boolean \| void>`; reject or return `false` to retry later. |
| `name` | `'mu-oops-buffer'` | IndexedDB database name and Web Lock name. |
| `initDelay` | `3000` | Delay (ms) of the first flush after start. |
| `captureGlobal` | `true` | Install global error handlers. |
| `batchSize` | `20` | Max errors per request. |
| `maxBufferSize` | `500` | Max stored errors; the oldest are dropped. |
| `retryBaseDelay` | `5000` | First retry delay (ms), doubles on each failure. |
| `retryMaxDelay` | `300000` | Max retry delay (ms). |
| `requestTimeout` | `15000` | Timeout of one request of the default transport. |
| `getExtra` | – | Returns data merged into every payload's `extra`. |
| `beforeCapture` | – | Modify a payload or drop it (return `null`/`false`). |
| `storage` | IndexedDB | Custom `OopsStorage`; falls back to memory when IndexedDB is unavailable. |
| `onInternalError` | `console.warn` | Called on failures of the library itself. |

## API

- `createOopsBuffer(options)` – creates and starts the buffer.
- `new OopsBuffer(options)` + `.start()` – the same in two steps.
- `.capture(error, extra?)` – stores an error; resolves once it is stored.
- `.flush()` – sends the buffer now; resolves `true` when the buffer is empty.
- `.pending()` – number of buffered errors.
- `.stop()` – removes handlers and timers (buffered errors stay stored).

## Development

```sh
pnpm install
pnpm test
pnpm build
```

## License

GPL-3.0-only
