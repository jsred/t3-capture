import { getQueue } from "../lib/db.js";
import { firstMovable, queuedText, withMessageLock } from "../lib/queue.js";

const order = document.getElementById("queue-order");
const list = document.getElementById("queue-items");
const pause = document.getElementById("queue-pause");
const template = document.getElementById("queue-item-template");
const dialog = document.getElementById("queue-dialog");
const editor = dialog.querySelector("textarea");
const confirm = dialog.querySelector('[value="confirm"]');
let dragging, managing;

dialog.onkeydown = (event) => {
  event.stopPropagation();
  if (event.target === editor && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    confirm.click();
  }
};

async function promptMessage(item, action) {
  const editing = action === "edit";
  dialog.querySelector("h1").textContent = editing ? "Editar mensaje" : "¿Eliminar este mensaje de la cola?";
  dialog.querySelector(".queue-description").textContent = editing
    ? (item.captureLabel ? "Se conservan las capturas y su contexto." : "")
    : item.label || "Captura";
  editor.hidden = !editing;
  editor.value = editing ? queuedText(item) : "";
  confirm.textContent = editing ? "Guardar cambios" : "Eliminar";
  confirm.className = editing ? "primary" : "danger";
  const requiresText = editing && !item.captureLabel;
  const validate = () => { confirm.disabled = requiresText && !editor.value.trim(); };
  editor.oninput = validate;
  validate();
  dialog.returnValue = "";
  dialog.showModal();
  if (editing) editor.focus();
  await new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
  const text = dialog.returnValue === "confirm" ? editor.value : null;
  editor.oninput = null;
  editor.value = "";
  return text;
}

async function manageMessage(id, requestId, action, onAction) {
  if (managing) return;
  managing = true;
  try {
    const changed = await withMessageLock(requestId, async (lock) => {
      if (!lock) throw new Error("El mensaje está en uso. Volvé a intentar.");
      const current = await getQueue(id);
      const index = current?.messages.findIndex((item) => item.requestId === requestId) ?? -1;
      if (!current || index < firstMovable(current)) throw new Error("El mensaje ya no está pendiente.");
      const text = await promptMessage(current.messages[index], action);
      if (text === null) return false;
      return onAction(action, { requestId, text });
    });
    // Si se canceló el diálogo, puede haber quedado un envío esperando el bloqueo.
    if (!changed) await browser.runtime.sendMessage({ type: "t3capture:queue-start" });
  } catch (error) {
    document.getElementById("queue-progress").textContent = error.message;
  } finally {
    managing = false;
  }
}

export function renderOrder(queue, onAction) {
  order.classList.remove("hidden");
  pause.textContent = queue.paused ? "Reanudar cola" : "Pausar cola";
  pause.setAttribute("aria-pressed", String(!!queue.paused));
  pause.onclick = () => onAction(queue.paused ? "resume" : "pause");

  const first = firstMovable(queue);
  const previous = document.activeElement;
  const focusedRow = previous.closest("#queue-items li");
  const focusedIndex = focusedRow ? [...list.children].indexOf(focusedRow) : -1;
  const rows = queue.messages.map(({ requestId, label, files }, index) => {
    const row = document.importNode(template.content.firstElementChild, true);
    row.dataset.id = requestId;
    row.querySelector(".queue-index").textContent = `${index + 1}.`;
    const summary = row.querySelector(".queue-summary");
    summary.textContent = summary.title = label || "Captura";
    if (files.length) row.querySelector(".queue-images").textContent = files.length === 1 ? "1 imagen" : `${files.length} imágenes`;

    for (const [action, title] of [["edit", "Editar"], ["remove", "Eliminar"]]) {
      const button = row.querySelector(`.${action}-message`);
      button.disabled = index < first;
      button.setAttribute("aria-label", `${title} mensaje ${index + 1}`);
      button.onclick = () => manageMessage(queue.id, requestId, action, onAction);
    }
    const move = (source, target) => onAction("move", { requestId: source, targetId: target });
    for (const [selector, title, step] of [[".move-up", "Subir", -1], [".move-down", "Bajar", 1]]) {
      const button = row.querySelector(selector);
      const target = index + step;
      button.disabled = index < first || target < first || target >= queue.messages.length;
      button.setAttribute("aria-label", `${title} mensaje ${index + 1}`);
      button.onclick = () => move(requestId, queue.messages[target].requestId);
    }
    if (index < first || queue.messages.length - first < 2) return row;
    row.draggable = true;
    row.ondragstart = (event) => {
      dragging = row;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-t3-message", requestId);
    };
    row.ondragover = (event) => {
      if (!dragging || dragging === row) return;
      event.preventDefault();
      row.classList.add(dragging.offsetTop > row.offsetTop ? "drop-above" : "drop-below");
    };
    row.ondragleave = () => row.classList.remove("drop-above", "drop-below");
    row.ondrop = (event) => {
      event.preventDefault();
      if (dragging && dragging !== row) move(dragging.dataset.id, requestId);
    };
    row.ondragend = () => {
      dragging = null;
      for (const item of rows) item.classList.remove("drop-above", "drop-below");
    };
    return row;
  });
  list.replaceChildren(...rows);
  if (focusedRow) {
    const row = rows.find((item) => item.dataset.id === focusedRow.dataset.id) ?? rows[focusedIndex] ?? rows.at(-1);
    const button = row?.querySelector(`.${previous.classList[0]}:enabled`);
    (button ?? row?.querySelector("button:enabled") ?? pause).focus();
  }
}
