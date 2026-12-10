import { getQueue, listQueues, putQueue } from "./db.js";
import { getServers } from "./store.js";
import { McpClient } from "./t3client.js";

export const QUEUE_ALARM = "t3-capture-queues";
const BUSY_RUNS = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const PAUSED = new Set(["error", "uncertain"]);

export async function ensureQueueAlarm() {
  if (!await browser.alarms.get(QUEUE_ALARM)) await browser.alarms.create(QUEUE_ALARM, { delayInMinutes: 0.5 });
}

async function save(queue, changes) {
  const updated = { ...queue, ...changes, updatedAt: Date.now() };
  await putQueue(updated);
  browser.runtime.sendMessage({ type: "t3capture:queue-updated", id: queue.id }).catch(() => {});
  return updated;
}

function markSent(queue) {
  const messages = queue.messages.slice(1);
  return save(queue, { messages, status: messages.length ? "ready" : "done", sent: queue.sent + 1, error: "" });
}

async function threadBusy(client, threadId) {
  const { thread, recentRuns } = await client.threadRunState(threadId);
  if (thread?.threadId !== threadId || !Array.isArray(recentRuns)) throw new Error("T3 no devolvió el estado del hilo.");
  return !!thread.activeRunId || BUSY_RUNS.has(thread.status) || recentRuns.some((run) => BUSY_RUNS.has(run.status));
}

async function dispatchMessages(queue, client) {
  while (queue.messages.length) {
    const { requestId, message, files } = queue.messages[0];
    if (queue.status === "sending" && files.length) {
      await save(queue, { status: "uncertain" });
      return;
    }
    const attachments = [];
    try {
      if (files.length) {
        if (await threadBusy(client, queue.threadId)) {
          if (queue.status !== "waiting") await save(queue, { status: "waiting" });
          return;
        }
        for (const { blob, name } of files) attachments.push(await client.uploadAttachment(blob, name));
        // Con adjuntos, el MCP puede hacer steer si otro turno empezó durante la subida.
        if (await threadBusy(client, queue.threadId)) {
          await save(queue, { status: "waiting" });
          return;
        }
      }
      queue = await save(queue, { status: "sending" });
      const result = await client.sendToThread({ threadId: queue.threadId, message, attachments, mode: "queue", clientRequestId: requestId });
      if (result?.threadId !== queue.threadId || !result.messageId) throw new Error("T3 no confirmó el mensaje.");
      queue = await markSent(queue);
    } catch (error) {
      const uncertain = queue.status === "sending" && files.length;
      await save(queue, { status: uncertain ? "uncertain" : "error", error: error.message });
      return;
    }
  }
}

function firstQueuesByThread(queues) {
  const first = new Map();
  for (const queue of queues.filter((item) => item.messages.length).sort((a, b) => a.createdAt - b.createdAt)) {
    const target = JSON.stringify([queue.serverId, queue.threadId]);
    if (!first.has(target)) first.set(target, queue);
  }
  return [...first.values()].filter((queue) => !PAUSED.has(queue.status));
}

const withQueueLock = (id, action) => navigator.locks.request(`t3-capture-queue-${id}`, { ifAvailable: true }, action);

export async function runQueues() {
  const pending = firstQueuesByThread(await listQueues());
  if (!pending.length) return;
  // Dejá programado el próximo intento incluso si se suspende el background durante el envío.
  await ensureQueueAlarm();
  const servers = await getServers();
  const results = await Promise.allSettled(pending.map(({ id }) => withQueueLock(id, async (lock) => {
    if (!lock) return;
    const queue = await getQueue(id);
    if (!queue?.messages.length || PAUSED.has(queue.status)) return;
    const server = servers.find(({ id }) => id === queue.serverId);
    if (!server) {
      await save(queue, { status: "error", error: "Volvé a conectar el dispositivo desde Ajustes." });
    } else {
      await dispatchMessages(queue, new McpClient(server));
    }
  })));
  for (const result of results) if (result.status === "rejected") console.error("[t3-capture] cola", result.reason);
}

export function changeQueue(id, action) {
  return withQueueLock(id, async (lock) => {
    if (!lock) throw new Error("Hay un envío en curso. Volvé a intentar en unos segundos.");
    const queue = await getQueue(id);
    if (!queue?.messages.length) return;
    if (action === "cancel") await save(queue, { status: "cancelled", messages: [] });
    if (action === "confirm" && queue.status === "uncertain") await markSent(queue);
    if (action === "retry" && PAUSED.has(queue.status)) await save(queue, { status: "ready", error: "" });
  });
}
