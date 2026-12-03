import type { OopsRecord, OopsStorage } from './types';

const STORE = 'records';
const BY_CREATED = 'createdAt';

function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/** IndexedDB backed storage – available in windows, workers and service workers, survives reloads. */
export class IndexedDbStorage implements OopsStorage {
  private db?: Promise<IDBDatabase>;

  constructor(
    private readonly dbName: string,
    private readonly idb: IDBFactory = globalThis.indexedDB,
  ) {}

  static isAvailable(): boolean {
    return typeof globalThis.indexedDB !== 'undefined';
  }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      this.db = new Promise<IDBDatabase>((resolve, reject) => {
        const request = this.idb.open(this.dbName, 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex(BY_CREATED, 'createdAt');
        };
        request.onsuccess = () => {
          const db = request.result;
          // Another context wants to upgrade/delete the DB – let it.
          db.onversionchange = () => {
            db.close();
            this.db = undefined;
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('IndexedDB open blocked'));
      });
      this.db.catch(() => {
        this.db = undefined;
      });
    }
    return this.db;
  }

  async add(record: OopsRecord, maxSize: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    store.put(record);
    const count = await req(store.count());
    let excess = count - maxSize;
    if (excess > 0) {
      const cursorReq = store.index(BY_CREATED).openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor && excess > 0) {
          cursor.delete();
          excess--;
          cursor.continue();
        }
      };
    }
    await done(tx);
  }

  async list(limit: number): Promise<OopsRecord[]> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readonly');
    const index = tx.objectStore(STORE).index(BY_CREATED);
    const result = await req(index.getAll(null, limit));
    return result as OopsRecord[];
  }

  async remove(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const id of ids) store.delete(id);
    await done(tx);
  }

  async count(): Promise<number> {
    const db = await this.open();
    return req(db.transaction(STORE, 'readonly').objectStore(STORE).count());
  }

  close(): void {
    this.db?.then((db) => db.close()).catch(() => undefined);
    this.db = undefined;
  }
}

/** Non-persistent fallback when IndexedDB is not available. */
export class MemoryStorage implements OopsStorage {
  private records: OopsRecord[] = [];

  async add(record: OopsRecord, maxSize: number): Promise<void> {
    this.records = this.records.filter((r) => r.id !== record.id);
    this.records.push(record);
    this.records.sort((a, b) => a.createdAt - b.createdAt);
    if (this.records.length > maxSize) this.records.splice(0, this.records.length - maxSize);
  }

  async list(limit: number): Promise<OopsRecord[]> {
    return this.records.slice(0, limit);
  }

  async remove(ids: string[]): Promise<void> {
    const set = new Set(ids);
    this.records = this.records.filter((r) => !set.has(r.id));
  }

  async count(): Promise<number> {
    return this.records.length;
  }
}

export function createDefaultStorage(name: string): OopsStorage {
  return IndexedDbStorage.isAvailable() ? new IndexedDbStorage(name) : new MemoryStorage();
}
