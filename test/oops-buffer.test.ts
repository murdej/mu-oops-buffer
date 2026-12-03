import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexedDbStorage, MemoryStorage, OopsBuffer, type OopsPayload } from '../src';

let dbCounter = 0;
const uniqueName = () => `test-db-${++dbCounter}-${Math.random().toString(36).slice(2)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const instances: OopsBuffer[] = [];
function make(options: ConstructorParameters<typeof OopsBuffer>[0]) {
  const b = new OopsBuffer({ initDelay: 0, retryBaseDelay: 20, retryMaxDelay: 50, onInternalError: () => {}, ...options });
  instances.push(b);
  return b;
}

afterEach(() => {
  instances.splice(0).forEach((b) => b.stop());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OopsBuffer', () => {
  it('stores errors captured before init delay and sends them afterwards', async () => {
    const sent: OopsPayload[] = [];
    const b = make({ name: uniqueName(), initDelay: 50, send: async (p) => void sent.push(...p) });
    b.start();
    await b.capture(new Error('early'), { user: 42 });
    expect(sent).toHaveLength(0);
    expect(await b.pending()).toBe(1);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ name: 'Error', message: 'early', source: 'manual', extra: { user: 42 } });
    expect(typeof sent[0].stack).toBe('string');
    await vi.waitFor(async () => expect(await b.pending()).toBe(0));
  });

  it('keeps errors while server is unreachable and retries later', async () => {
    let online = false;
    const sent: OopsPayload[] = [];
    const send = vi.fn(async (p: OopsPayload[]) => {
      if (!online) throw new TypeError('Failed to fetch');
      sent.push(...p);
    });
    const b = make({ name: uniqueName(), send }).start();
    await sleep(5);
    await b.capture(new Error('offline'));
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(await b.pending()).toBe(1);

    online = true;
    await vi.waitFor(() => expect(sent.map((p) => p.message)).toEqual(['offline']), { timeout: 2000 });
    expect(await b.pending()).toBe(0);
  });

  it('survives a "reload" – a new instance sends what the previous one left behind', async () => {
    const name = uniqueName();
    const first = make({ name, send: async () => false }).start();
    await sleep(5);
    await first.capture('string error');
    await first.capture({ weird: true });
    first.stop();

    const sent: OopsPayload[] = [];
    const second = make({ name, send: async (p) => void sent.push(...p) }).start();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((p) => p.message)).toEqual(['string error', '{"weird":true}']);
    expect(sent[0].name).toBe('NonError');
    expect(await second.pending()).toBe(0);
  });

  it('never sends one error twice when several instances (tabs) flush concurrently', async () => {
    const name = uniqueName();
    const received: string[] = [];
    const send = async (p: OopsPayload[]) => {
      await sleep(10);
      received.push(...p.map((x) => x.id));
    };
    const tabs = [0, 1, 2].map(() => make({ name, batchSize: 3, send, initDelay: 10_000 }).start());
    const storage = new IndexedDbStorage(name);
    for (let i = 0; i < 20; i++) {
      await storage.add({ id: `id-${i}`, createdAt: i, payload: { id: `id-${i}` } as OopsPayload }, 1000);
    }
    const results = await Promise.all(tabs.flatMap((t) => [t.flush(), t.flush()]));
    expect(results.every(Boolean)).toBe(true);
    expect(received).toHaveLength(20);
    expect(new Set(received).size).toBe(20);
    expect(received).toEqual(Array.from({ length: 20 }, (_, i) => `id-${i}`));
    storage.close();
  });

  it('drops the oldest errors when maxBufferSize is exceeded', async () => {
    const name = uniqueName();
    const b = make({ name, maxBufferSize: 3, send: async () => false, initDelay: 10_000 }).start();
    for (let i = 0; i < 5; i++) {
      await b.capture(new Error(`e${i}`));
      await sleep(2);
    }
    const records = await new IndexedDbStorage(name).list(10);
    expect(records.map((r) => r.payload.message)).toEqual(['e2', 'e3', 'e4']);
  });

  it('beforeCapture can drop or modify payloads; getExtra is merged', async () => {
    const sent: OopsPayload[] = [];
    const b = make({
      storage: new MemoryStorage(),
      send: async (p) => void sent.push(...p),
      getExtra: () => ({ app: 'x', v: 1 }),
      beforeCapture: (p) => (p.message === 'ignore' ? null : { ...p, message: p.message.toUpperCase() }),
    }).start();
    await sleep(5);
    await b.capture(new Error('ignore'));
    await b.capture(new Error('keep'), { v: 2 });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ message: 'KEEP', extra: { app: 'x', v: 2 } });
  });

  it('serializes error cause chain', async () => {
    const sent: OopsPayload[] = [];
    const b = make({ storage: new MemoryStorage(), send: async (p) => void sent.push(...p) }).start();
    await sleep(5);
    await b.capture(new Error('outer', { cause: new RangeError('inner') }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].cause).toMatchObject({ name: 'RangeError', message: 'inner' });
  });
});

describe('global handlers', () => {
  let target: EventTarget;
  beforeEach(() => {
    target = new EventTarget();
    vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
    vi.stubGlobal('removeEventListener', target.removeEventListener.bind(target));
  });

  it('captures error and unhandledrejection events, and flushes on "online"', async () => {
    let online = false;
    const sent: OopsPayload[] = [];
    const b = make({
      storage: new MemoryStorage(),
      retryBaseDelay: 60_000,
      retryMaxDelay: 60_000,
      send: async (p) => {
        if (!online) return false;
        sent.push(...p);
      },
    }).start();
    await sleep(5);

    const errorEvent = Object.assign(new Event('error'), {
      error: new TypeError('boom'),
      message: 'boom',
      filename: 'app.js',
      lineno: 10,
      colno: 5,
    });
    target.dispatchEvent(errorEvent);
    target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('rejected') }));
    target.dispatchEvent(new Event('error')); // resource error – ignored

    await vi.waitFor(async () => expect(await b.pending()).toBe(2));
    await sleep(20);
    expect(sent).toHaveLength(0);

    online = true;
    target.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatchObject({ source: 'error', name: 'TypeError', message: 'boom', filename: 'app.js', lineno: 10, colno: 5 });
    expect(sent[1]).toMatchObject({ source: 'unhandledrejection', message: 'rejected' });
  });

  it('stop() removes the handlers', async () => {
    const b = make({ storage: new MemoryStorage(), send: async () => true }).start();
    b.stop();
    target.dispatchEvent(Object.assign(new Event('error'), { error: new Error('x'), message: 'x' }));
    await sleep(5);
    expect(await b.pending()).toBe(0);
  });
});

describe('default fetch transport', () => {
  it('POSTs JSON to the endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const b = make({ storage: new MemoryStorage(), endpoint: '/api/errors', headers: () => ({ 'X-Token': 't' }) }).start();
    await sleep(5);
    await b.capture(new Error('hello'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/errors');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json', 'X-Token': 't' });
    expect(JSON.parse(init.body as string).errors[0].message).toBe('hello');
    await vi.waitFor(async () => expect(await b.pending()).toBe(0));
  });

  it('retries on 5xx, drops on permanent 4xx', async () => {
    const statuses = [503, 400];
    const fetchMock = vi.fn(async () => new Response(null, { status: statuses.shift() ?? 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const internal = vi.fn();
    const b = make({ storage: new MemoryStorage(), endpoint: '/e', onInternalError: internal }).start();
    await sleep(5);
    await b.capture(new Error('x'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await vi.waitFor(async () => expect(await b.pending()).toBe(0));
    expect(internal).toHaveBeenCalledTimes(1);
    expect(String(internal.mock.calls[0][0])).toContain('HTTP 400');
  });

  it('requires endpoint or send', () => {
    expect(() => new OopsBuffer({})).toThrow(/endpoint/);
  });
});
