// Capturas en IndexedDB: las imágenes pueden pesar varios MB, más de lo que
// conviene guardar en storage.session.

const DB_NAME = "t3-capture";
const STORE = "captures";
const QUEUES = "queues";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion < 1) req.result.createObjectStore(STORE, { keyPath: "id" });
      if (oldVersion < 2) req.result.createObjectStore(QUEUES, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn, storeName = STORE, additionalStores = []) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction([storeName, ...additionalStores], mode);
    const store = t.objectStore(storeName);
    let result;
    Promise.resolve(fn(store, t)).then((r) => (result = r), reject);
    t.oncomplete = () => {
      db.close();
      resolve(result);
    };
    t.onabort = () => {
      db.close();
      reject(t.error);
    };
  });
}

const promisify = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export const putCapture = (capture) => tx("readwrite", (s) => promisify(s.put(capture)));
export const getCapture = (id) => tx("readonly", (s) => promisify(s.get(id)));
export const deleteCapture = (id) => deleteCaptures([id]);

export function deleteCaptures(ids) {
  return tx("readwrite", (captures) => {
    for (const id of ids) captures.delete(id);
  });
}

export const getQueue = (id) => tx("readonly", (s) => promisify(s.get(id)), QUEUES);
export const listQueues = () => tx("readonly", (s) => promisify(s.getAll()), QUEUES);

// Mientras el background espera a T3, Focused Work puede sumar mensajes.
// Cada cambio parte de la última versión leída en la misma transacción.
export function updateQueue(id, change, captureIds = []) {
  return tx("readwrite", async (queues, transaction) => {
    const queue = change(await promisify(queues.get(id)));
    queues.put(queue);
    for (const captureId of captureIds) transaction.objectStore(STORE).delete(captureId);
    return queue;
  }, QUEUES, captureIds.length ? [STORE] : []);
}

export function createQueue(queue, captureIds) {
  return tx("readwrite", (queues, transaction) => {
    queues.add(queue);
    const captures = transaction.objectStore(STORE);
    for (const id of captureIds) captures.delete(id);
  }, QUEUES, [STORE]);
}

export async function pendingTrelloCaptures() {
  const all = await tx("readonly", (s) => promisify(s.getAll()));
  return all.filter((capture) => capture.trelloDelivery?.files.length)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ id, trelloDelivery }) => ({ id, detail: trelloDelivery.detail }));
}

export async function pruneCaptures() {
  const all = await tx("readonly", (s) => promisify(s.getAll()));
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const c of all ?? []) if ((c.createdAt ?? 0) < cutoff) await deleteCapture(c.id);
  for (const queue of await listQueues()) {
    if (!queue.messages.length && queue.updatedAt < cutoff) {
      await tx("readwrite", (s) => promisify(s.delete(queue.id)), QUEUES);
    }
  }
}
