import { getQueue, listQueues, updateQueue } from "./db.js";
import { withSystemPrompt } from "./format.js";
import { getServers } from "./store.js";
import { McpClient } from "./t3client.js";

export const QUEUE_ALARM = "t3-capture-queues";
const BUSY_RUNS = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const NEEDS_REVIEW = new Set(["error", "uncertain"]);
const stopped = (queue) => queue.paused || NEEDS_REVIEW.has(queue.status);
export const firstMovable = (queue) => queue.status === "sending" || NEEDS_REVIEW.has(queue.status) ? 1 : 0;

export async function ensureQueueAlarm() {
  if (!await browser.alarms.get(QUEUE_ALARM)) await browser.alarms.create(QUEUE_ALARM, { delayInMinutes: 0.5 });
}

async function save(queue, changes, captureIds) {
  const updated = await updateQueue(queue.id, (current) => ({
    ...current, ...(typeof changes === "function" ? changes(current) : changes), updatedAt: Date.now(),
  }), captureIds);
  browser.runtime.sendMessage({ type: "t3capture:queue-updated", id: queue.id }).catch(() => {});
  return updated;
}

export function appendQueue(queue, captureIds) {
  return save(queue, (current) => {
    if (!current) return queue;
    if (current.status === "cancelled") return { ...queue, paused: current.paused };
    return {
      messages: [...current.messages, ...queue.messages],
      total: current.total + queue.total,
      ...(current.status === "done" ? { status: "ready", createdAt: queue.createdAt } : {}),
    };
  }, captureIds);
}

function markSent(queue) {
  return save(queue, (current) => {
    const messages = current.messages.slice(1);
    return { messages, status: messages.length ? "ready" : "done", sent: current.sent + 1, error: "", systemPrompt: "" };
  });
}

async function threadBusy(client, threadId) {
  const { thread, recentRuns } = await client.threadRunState(threadId);
  if (thread?.threadId !== threadId || !Array.isArray(recentRuns)) throw new Error("T3 no devolvió el estado del hilo.");
  return !!thread.activeRunId || BUSY_RUNS.has(thread.status) || recentRuns.some((run) => BUSY_RUNS.has(run.status));
}

async function prepareAttachments(queue, client, files) {
  // En Focused Work también retenemos el texto mientras el hilo esté ocupado
  // para poder intercalarlo con las capturas antes de entregarlo a T3.
  if ((queue.focused || files.length) && await threadBusy(client, queue.threadId)) return null;
  const attachments = [];
  for (const { blob, name } of files) attachments.push(await client.uploadAttachment(blob, name));
  // Con adjuntos, el MCP puede hacer steer si otro turno empezó durante la subida.
  if (files.length && await threadBusy(client, queue.threadId)) return null;
  return attachments;
}

async function dispatchMessages(queue, client) {
  while (queue.messages.length && !stopped(queue)) {
    const { requestId, message, files } = queue.messages[0];
    if (queue.status === "sending" && files.length) {
      await save(queue, { status: "uncertain" });
      return;
    }
    // La pausa y el orden pueden cambiar durante la consulta o la subida.
    // Reservá el primer lugar en la misma transacción que verifica su identidad.
    const stillFirst = (current) => !current.paused && current.messages[0]?.requestId === requestId;
    let attachments;
    try {
      attachments = await prepareAttachments(queue, client, files);
    } catch (error) {
      queue = await save(queue, (current) => stillFirst(current) ? { status: "error", error: error.message } : {});
      continue;
    }
    if (!attachments && queue.status === "waiting") return;
    queue = await save(queue, (current) => stillFirst(current) ? { status: attachments ? "sending" : "waiting" } : {});
    if (!stillFirst(queue)) continue;
    if (!attachments) return;
    try {
      const result = await client.sendToThread({
        threadId: queue.threadId, message: withSystemPrompt(message, queue.systemPrompt),
        attachments, mode: "queue", clientRequestId: requestId,
      });
      if (result?.threadId !== queue.threadId || !result.messageId) throw new Error("T3 no confirmó el mensaje.");
      queue = await markSent(queue);
    } catch (error) {
      await save(queue, { status: files.length ? "uncertain" : "error", error: error.message });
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
  return [...first.values()].filter((queue) => !stopped(queue));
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
    if (!queue?.messages.length || stopped(queue)) return;
    const server = servers.find(({ id }) => id === queue.serverId);
    if (!server) {
      await save(queue, { status: "error", error: "Volvé a conectar el dispositivo desde Ajustes." });
    } else {
      await dispatchMessages(queue, new McpClient(server));
    }
  })));
  for (const result of results) if (result.status === "rejected") console.error("[t3-capture] cola", result.reason);
}

export function changeQueue(id, action, { requestId, targetId } = {}) {
  // No esperar el bloqueo de red: el usuario puede ordenar los otros mensajes
  // incluso cuando el primero ya está en tránsito.
  if (action === "move" || action === "pause" || action === "resume") {
    return save({ id }, (current) => {
      if (!current?.focused) throw new Error("Esta cola no es de Focused Work.");
      if (action !== "move") return { paused: action === "pause" };
      const messages = [...current.messages];
      const from = messages.findIndex((item) => item.requestId === requestId);
      const to = messages.findIndex((item) => item.requestId === targetId);
      if (Math.min(from, to) < firstMovable(current)) throw new Error("La cola cambió. Revisá el orden actual.");
      messages.splice(to, 0, ...messages.splice(from, 1));
      return { messages };
    });
  }
  return withQueueLock(id, async (lock) => {
    if (!lock) throw new Error("Hay un envío en curso. Volvé a intentar en unos segundos.");
    const queue = await getQueue(id);
    if (!queue?.messages.length) return;
    if (action === "cancel") await save(queue, { status: "cancelled", messages: [], systemPrompt: "" });
    if (action === "confirm" && queue.status === "uncertain") await markSent(queue);
    if (action === "retry" && NEEDS_REVIEW.has(queue.status)) await save(queue, { status: "ready", error: "" });
  });
}
