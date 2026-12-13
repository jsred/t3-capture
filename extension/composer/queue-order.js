import { firstMovable } from "../lib/queue.js";

const order = document.getElementById("queue-order");
const list = document.getElementById("queue-items");
const pause = document.getElementById("queue-pause");
const template = document.getElementById("queue-item-template");
let dragging;

export function renderOrder(queue, onAction) {
  order.classList.remove("hidden");
  pause.textContent = queue.paused ? "Reanudar cola" : "Pausar cola";
  pause.setAttribute("aria-pressed", String(!!queue.paused));
  pause.onclick = () => onAction(queue.paused ? "resume" : "pause");

  const first = firstMovable(queue);
  const previous = document.activeElement;
  const focusedId = previous.closest("#queue-items li")?.dataset.id;
  const rows = queue.messages.map(({ requestId, label, files }, index) => {
    const row = document.importNode(template.content.firstElementChild, true);
    row.dataset.id = requestId;
    row.querySelector(".queue-index").textContent = `${index + 1}.`;
    const summary = row.querySelector(".queue-summary");
    summary.textContent = summary.title = label || "Captura";
    if (files.length) row.querySelector(".queue-images").textContent = files.length === 1 ? "1 imagen" : `${files.length} imágenes`;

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
  if (focusedId) {
    const row = rows.find((item) => item.dataset.id === focusedId);
    const button = row?.querySelector(previous.classList.contains("move-up") ? ".move-up" : ".move-down");
    (button?.disabled ? row.querySelector("button:enabled") : button)?.focus();
  }
}
