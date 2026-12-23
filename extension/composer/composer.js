import "../lib/browser-shim.js";
import "../lib/select.js";
import { McpClient, T3ToolError } from "../lib/t3client.js";
import { createQueue, deleteCapture, deleteCaptures, getCapture, getQueue, listQueues, putCapture } from "../lib/db.js";
import {
  getPrefs,
  getServers,
  getSettings,
  getSystemPrompts,
  getTicketConnection,
  resolveSystemPrompt,
  saveDefaultSystemPrompt,
  saveProjectSystemPrompt,
  updatePrefs,
} from "../lib/store.js";
import { autoTitle, buildCaptureMessage, buildTicketDescription, summarize, withSystemPrompt } from "../lib/format.js";
import { NotionClient, prepareTrelloDescription, TICKET_LABELS, TrelloClient } from "../lib/tickets.js";
import { appendQueue, ensureQueueAlarm } from "../lib/queue.js";
import { renderOrder } from "./queue-order.js";

const params = new URLSearchParams(location.search);
const focused = params.has("focused");
const $ = (id) => document.getElementById(id);
const MODE_LABEL = { element: "Elemento", area: "Área", visible: "Captura visible" };
const MAX_ATTACHMENTS = 8;
const CAPTURE_OPTIONS = { "inc-dom": "includeDom", "inc-interactions": "includeInteractions", "inc-console": "includeConsole", "inc-network": "includeNetwork" };
const OPTION_LABEL = { effort: "Reasoning effort", reasoningEffort: "Reasoning effort", fastMode: "Fast mode", serviceTier: "Service tier" };
const RUNTIME_LABEL = {
  "approval-required": "Pedir aprobación",
  "auto-accept-edits": "Aceptar ediciones",
  auto: "Automático",
  "full-access": "Acceso total",
};
const ALL_RUNTIME_MODES = Object.keys(RUNTIME_LABEL);
const THREAD_STATUS_LABEL = {
  idle: "Sin actividad", preparing: "Preparando", queued: "En cola", starting: "Iniciando",
  running: "En curso", waiting: "Esperando respuesta", completed: "Completado",
  interrupted: "Interrumpido", failed: "Con error", cancelled: "Cancelado", rolled_back: "Revertido",
};

const state = {
  capture: null,
  extraCaptures: [],
  drafts: [],
  picking: false,
  queueId: params.get("queue"),
  focusTarget: null,
  queueRenderSeq: 0,
  textDelivery: "queue",
  imageDelivery: "auto",
  settings: null,
  prefs: {},
  servers: [],
  clients: new Map(), // serverId -> McpClient
  devices: [], // { key, serverId, environmentId|null, label, reachable }
  providers: [], // capacidades del dispositivo elegido
  projects: [],
  loadSeq: 0,
  deviceReady: false,
  threads: [],
  threadCursor: null,
  threadLoadSeq: 0,
  threadsLoading: false,
  threadSearchTimer: null,
  t3Status: [],
  ticketLoadSeq: 0,
  ticketClient: null,
  ticketConnectionChanged: false,
  notionSources: [],
  sending: false,
  requestId: null,
  systemPrompts: { default: "", projects: {} },
  systemPromptEdited: false, // editada a mano para este hilo
};

const setStatus = (text = "", kind = "", settingsLink = false) => {
  $("status").textContent = text;
  $("status").className = `grow small ${kind || "muted"}`;
  if (settingsLink) {
    const link = document.createElement("a");
    link.href = "#";
    link.textContent = " Abrir ajustes";
    link.addEventListener("click", openSettings);
    $("status").append(link);
  }
};

function openSettings(event) {
  event.preventDefault();
  browser.runtime.openOptionsPage();
}

function setT3Status(...status) {
  state.t3Status = status;
  if (!ticketDestination()) setStatus(...status);
}

const clientFor = (serverId) => {
  if (!state.clients.has(serverId)) {
    const server = state.servers.find((s) => s.id === serverId);
    state.clients.set(serverId, new McpClient(server));
  }
  return state.clients.get(serverId);
};

const currentDevice = () => state.devices.find((d) => d.key === $("device").value);
const existingDestination = () => $("destination").value === "existing";
const ticketDestination = () => {
  const destination = $("destination").value;
  return Object.hasOwn(TICKET_LABELS, destination) ? destination : null;
};
const currentThread = () => state.threads.find((t) => t.threadId === $("thread").value);
const currentNotionSource = () => state.notionSources.find((source) => source.id === $("notion-source").value);

function canCreateTicket() {
  if (!state.ticketClient) return false;
  if (ticketDestination() === "trello") return !!$("trello-list").value;
  return !!currentNotionSource();
}

function syncSubmit() {
  if (state.picking) {
    $("submit").disabled = true;
    return;
  }
  if (ticketDestination()) {
    $("submit").disabled = state.sending || !canCreateTicket();
    return;
  }
  const tooMany = countShots(allMainCaptures()) > MAX_ATTACHMENTS;
  if (state.focusTarget) {
    $("submit").disabled = state.sending || tooMany || (!state.extraCaptures.length && !$("user-text").value.trim());
    return;
  }
  const invalidDrafts = state.drafts.some(({ root, captures }) => (!root.querySelector("textarea").value.trim() && !captures.length) || countShots(captures) > MAX_ATTACHMENTS);
  $("submit").disabled = state.sending || tooMany || invalidDrafts || !state.deviceReady || (existingDestination()
    ? !!currentDevice()?.environmentId || state.threadsLoading || !currentThread()
    : !findModel($("model").value));
}

// ---------- captura ----------
async function loadCapture() {
  const id = params.get("id");
  const capture = id ? await getCapture(id) : null;
  if (!capture) {
    document.body.innerHTML = '<p class="muted" style="padding:24px">La captura ya no existe. Volvé a capturar desde la página.</p>';
    throw new Error("captura no encontrada");
  }
  state.capture = capture;
  if (capture.trelloDelivery) return;

  $("page-title").textContent = capture.page?.title || "(sin título)";
  $("page-url").textContent = capture.page?.url || "";
  $("mode-pill").textContent = MODE_LABEL[capture.mode] || capture.mode;
  if (capture.favIconUrl && /^https?:|^data:/.test(capture.favIconUrl)) {
    $("favicon").src = capture.favIconUrl;
    $("favicon").classList.remove("hidden");
  }
  document.title = `T3 Capture · ${capture.page?.title || "Captura"}`;

  renderShots(capture, $("shots"), syncDrafts);

  const el = capture.element;
  if (el) {
    $("element-card").classList.remove("hidden");
    $("el-descriptor").textContent = el.selector;
    $("el-size").textContent = el.rect ? `${el.rect.width}×${el.rect.height}` : "";
    const meta = [];
    const comps = el.framework?.react?.components || el.framework?.vue?.components;
    if (comps?.length) meta.push(`Componentes: ${comps.slice(0, 4).map((c) => `<${c}>`).join(" ← ")}`);
    if (el.framework?.react?.source) meta.push(`Fuente: ${el.framework.react.source}`);
    if (el.role) meta.push(`rol ${el.role}`);
    if (el.accessibleName) meta.push(`“${el.accessibleName.slice(0, 80)}”`);
    $("el-meta").textContent = meta.join(" · ");
    $("el-html").textContent = el.outerHTML;
  }
  renderMainContext();
}

function renderShots(capture, gallery, onChange) {
  for (const shot of capture.shots ?? []) {
    shot.url ??= URL.createObjectURL(shot.blob);
    const card = document.createElement("div");
    card.className = `shot${shot.include ? "" : " off"}`;
    const img = document.createElement("img");
    img.src = shot.url;
    img.alt = shot.label;
    img.addEventListener("click", () => {
      $("lightbox-img").src = shot.url;
      $("lightbox").showModal();
    });
    const label = document.createElement("label");
    label.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = shot.include;
    box.addEventListener("change", () => {
      shot.include = box.checked;
      card.classList.toggle("off", !box.checked);
      onChange();
    });
    label.append(box, ` ${shot.label}`);
    card.append(img, label);
    gallery.append(card);
  }
}

function renderMainContext() {
  const captures = ticketDestination() ? [state.capture] : allMainCaptures();
  const totals = { interactions: 0, console: 0, consoleErrors: 0, network: 0, failedRequests: 0 };
  for (const capture of captures) {
    const summary = summarize(capture);
    for (const field of Object.keys(totals)) totals[field] += summary[field];
  }
  const s = totals;
  if (focused) {
    const images = countShots(captures);
    $("message-images").textContent = images === 1 ? "1 imagen adjunta" : images ? `${images} imágenes adjuntas` : "";
  }
  $("lbl-interactions").textContent = `Interacciones (${s.interactions})`;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  $("lbl-console").textContent = `Consola (${s.console}${s.consoleErrors ? `, ${plural(s.consoleErrors, "error", "errores")}` : ""})`;
  $("lbl-network").textContent = `Red (${s.network}${s.failedRequests ? `, ${plural(s.failedRequests, "fallida", "fallidas")}` : ""})`;
  $("inc-dom").closest("label").classList.toggle("hidden", !captures.some((capture) => capture.element));
  for (const field of ["interactions", "console", "network"]) $(`inc-${field}`).closest("label").classList.toggle("hidden", !s[field]);
}

// ---------- mensaje ----------
const allMainCaptures = () => state.capture ? [state.capture, ...state.extraCaptures] : [...state.extraCaptures];
const includedShots = (capture = state.capture) => (capture?.shots ?? []).filter((s) => s.include);
const countShots = (captures) => captures.reduce((count, capture) => count + includedShots(capture).length, 0);

function shotFileName(shot, index) {
  const ext = shot.blob.type === "image/jpeg" ? "jpg" : "png";
  return `captura-${index + 1}-${shot.kind}.${ext}`;
}

function messageOptions() {
  const st = state.settings;
  return {
    userText: $("user-text").value,
    ...Object.fromEntries(Object.entries(CAPTURE_OPTIONS).map(([id, option]) => [option, $(id).checked])),
    screenshotNames: includedShots().map((s, i) => `${shotFileName(s, i)} (${s.label})`),
    maxEvents: st.maxEventsInPrompt,
    maxConsole: st.maxConsoleInPrompt,
    maxNetwork: st.maxNetworkInPrompt,
  };
}

function composeMessage(captures, options) {
  const files = [];
  const contexts = captures.map((capture) => {
    const screenshotNames = includedShots(capture).map((shot) => {
      const name = shotFileName(shot, files.length);
      files.push({ name, blob: shot.blob });
      return `${name} (${shot.label})`;
    });
    return { capture, options: { ...options, screenshotNames } };
  });
  return { message: buildCaptureMessage(contexts, options), files };
}

function mainMessage() {
  const systemPrompt = focused || existingDestination() ? "" : $("system-prompt").value;
  return composeMessage(allMainCaptures(), { ...messageOptions(), systemPrompt });
}

function draftMessage({ root, captures }) {
  const options = messageOptions();
  for (const input of root.querySelectorAll("[data-include]")) options[input.dataset.include] = input.checked;
  return composeMessage(captures, { ...options, userText: root.querySelector("textarea").value });
}

function renderPreview() {
  if (!state.capture && !state.focusTarget) return;
  if (focused ? $("preview").hidden : !$("preview-details").open) return;
  const provider = ticketDestination();
  let message;
  let note = "";
  if (provider) {
    const ticket = buildTicketDescription(state.capture, messageOptions());
    message = ticket.markdown;
    if (provider === "trello") {
      const trello = prepareTrelloDescription(ticket.markdown);
      if (trello.attachment) note = `Trello tiene un límite de longitud. El contenido completo se adjuntará como ${trello.attachment.name}.`;
    }
  } else {
    message = !allMainCaptures().length && !$("user-text").value.trim() ? "" : mainMessage().message;
    if (message && state.focusTarget && !state.focusTarget.hasPending) message = withSystemPrompt(message, state.focusTarget.systemPrompt);
  }
  if ($("preview").textContent !== message) $("preview").textContent = message;
  $("preview-note").textContent = note;
  $("preview-note").classList.toggle("hidden", !note);
}

// ---------- agregar capturas y mensajes ----------
async function loadCaptureTabs() {
  const select = $("capture-tab");
  const preferred = select.value || params.get("focused") || String(state.capture?.sourceTabId);
  const tabs = (await browser.tabs.query({})).filter((tab) => tab.id === state.capture?.sourceTabId || /^(https?|file):/.test(tab.url || ""));
  if (select.matches(":focus, [data-open]") && select.options.length) return;
  select.replaceChildren(...tabs.map((tab) => new Option(tab.title || tab.url, tab.id)));
  if (tabs.some((tab) => String(tab.id) === preferred)) select.value = preferred;
  if (!tabs.length) select.append(new Option("Sin pestañas disponibles", ""));
  select.disabled = !tabs.length || state.picking;
  for (const button of document.querySelectorAll("[data-capture]")) button.disabled = select.disabled;
}

function revokeShots(capture) {
  for (const shot of capture?.shots ?? []) if (shot.url) URL.revokeObjectURL(shot.url);
}

function renderExtraCapture(capture, captures, container) {
  const card = document.createElement("article");
  card.className = "card stack extra-capture";
  const row = document.createElement("div");
  row.className = "row";
  const title = document.createElement("div");
  title.className = "grow";
  title.textContent = `${MODE_LABEL[capture.mode]} · ${capture.element?.selector || capture.page?.title || capture.page?.url || "Captura"}`;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Quitar captura";
  remove.addEventListener("click", () => {
    captures.splice(captures.indexOf(capture), 1);
    revokeShots(capture);
    deleteCapture(capture.id).catch(console.error);
    card.remove();
    syncDrafts();
  });
  row.append(title, remove);
  const gallery = document.createElement("div");
  gallery.className = "shots";
  renderShots(capture, gallery, syncDrafts);
  card.append(row, gallery);
  container.append(card);
}

async function addCapture(event) {
  const button = event.target.closest("[data-capture]");
  if (!button || state.picking || state.sending || !$("capture-tab").value) return;
  const draft = state.drafts.find(({ root }) => root.contains(button));
  const captures = draft?.captures || state.extraCaptures;
  const container = draft?.root.querySelector(".extra-captures") || $("extra-captures");
  state.picking = true;
  $("app").inert = true;
  syncSubmit();
  setStatus(button.dataset.capture === "visible" ? "Tomando captura…" : "Completá la selección en la pestaña.");
  try {
    const result = await browser.runtime.sendMessage({ type: "t3capture:capture-more", tabId: Number($("capture-tab").value), mode: button.dataset.capture });
    if (result?.error) throw new Error(result.error);
    if (result?.id) {
      const capture = await getCapture(result.id);
      if (!capture) throw new Error("No se encontró la captura.");
      captures.push(capture);
      renderExtraCapture(capture, captures, container);
    }
    setStatus(...state.t3Status);
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    state.picking = false;
    $("app").inert = false;
    syncDrafts();
    (focused ? activeMessagePanel() : button).focus();
  }
}

function addDraft() {
  const root = document.importNode($("queued-message-template").content.firstElementChild, true);
  const draft = { root, captures: [] };
  for (const button of root.querySelectorAll("[data-capture]")) button.disabled = !$("capture-tab").value;
  root.querySelector(".queue-remove").addEventListener("click", () => {
    state.drafts.splice(state.drafts.indexOf(draft), 1);
    draft.captures.forEach(revokeShots);
    deleteCaptures(draft.captures.map(({ id }) => id)).catch(console.error);
    root.remove();
    syncDrafts();
    $("queue-add").focus();
  });
  root.addEventListener("input", syncDrafts);
  root.querySelector("details").addEventListener("toggle", () => renderDraftPreview(draft));
  state.drafts.push(draft);
  $("queued-messages").append(root);
  syncDrafts();
  root.querySelector("textarea").focus();
}

function renderDraftPreview(draft) {
  if (draft.root.querySelector("details").open) draft.root.querySelector("pre").textContent = draftMessage(draft).message;
}

function syncDrafts() {
  const tooMany = !ticketDestination() && countShots(allMainCaptures()) > MAX_ATTACHMENTS;
  $("capture-limit").textContent = tooMany ? `T3 admite hasta ${MAX_ATTACHMENTS} imágenes por mensaje. Desmarcá o quitá las que sobren.` : "";
  $("capture-limit").classList.toggle("hidden", !tooMany);
  let problem = "";
  for (const [index, draft] of state.drafts.entries()) {
    draft.root.querySelector("h2").textContent = `Mensaje ${index + 2}`;
    draft.root.querySelector(".toggles").classList.toggle("hidden", !draft.captures.length);
    if (!problem && countShots(draft.captures) > MAX_ATTACHMENTS) problem = `Mensaje ${index + 2} supera el límite de ${MAX_ATTACHMENTS} imágenes.`;
    if (!problem && !draft.captures.length && !draft.root.querySelector("textarea").value.trim()) problem = `Completá el mensaje ${index + 2}.`;
    renderDraftPreview(draft);
  }
  $("queue-draft-status").textContent = problem || (state.drafts.length ? `Se enviarán ${state.drafts.length + 1} mensajes al hilo elegido.` : "");
  $("destination").disabled = !!state.drafts.length;
  renderMainContext();
  syncThreadDelivery();
  syncSubmit();
  renderPreview();
}

// ---------- dispositivos ----------
async function loadDevices() {
  state.servers = await getServers();
  if (!state.servers.length) {
    setT3Status("Conectá T3 desde Ajustes para enviar a un hilo.", "error", true);
    return;
  }
  const select = $("device");
  select.innerHTML = "<option>Cargando…</option>";
  const groups = await Promise.all(
    state.servers.map(async (server) => {
      const client = clientFor(server.id);
      const devices = [{ key: `${server.id}|`, serverId: server.id, environmentId: null, label: server.label || server.origin, reachable: true }];
      try {
        const links = await client.environmentLinks();
        for (const link of links) {
          if (focused || link.environmentId === server.environmentId) continue;
          devices.push({
            key: `${server.id}|${link.environmentId}`,
            serverId: server.id,
            environmentId: link.environmentId,
            label: `${link.label} (vía ${server.label})`,
            reachable: link.status === "reachable",
            status: link.status,
          });
        }
      } catch (error) {
        devices[0].reachable = false;
        devices[0].error = error.message;
      }
      return devices;
    }),
  );
  state.devices = groups.flat();
  select.innerHTML = "";
  for (const d of state.devices) {
    const option = new Option(d.reachable ? d.label : `${d.label} — ${d.status || "sin conexión"}`, d.key);
    option.disabled = !d.reachable;
    if (d.error) option.title = d.error;
    select.append(option);
  }
  const preferred = state.devices.find((d) => d.key === state.prefs.deviceKey && d.reachable) || state.devices.find((d) => d.reachable);
  if (preferred) select.value = preferred.key;
  else setT3Status(state.devices[0]?.error || "Ningún dispositivo responde. ¿Está abierto T3 Code?", "error");
  await loadDeviceData();
}

async function loadDeviceData() {
  const device = currentDevice();
  const seq = ++state.loadSeq;
  state.deviceReady = false;
  resetThreads();
  $("project").disabled = true;
  $("model").disabled = true;
  syncSubmit();
  if (!device?.reachable) return;
  setT3Status(`Cargando proyectos y modelos de ${device.label}…`);
  try {
    const client = clientFor(device.serverId);
    const [projects, caps] = await Promise.allSettled([client.projects(device.environmentId), client.capabilities(device.environmentId)]);
    if (seq !== state.loadSeq) return;
    if (projects.status === "rejected") throw projects.reason;
    state.projects = projects.value;
    state.providers = caps.status === "fulfilled" ? usableProviders(caps.value.providers) : [];
    state.deviceReady = true;
    renderProjects();
    renderModels();
    if (!ticketDestination()) syncDestination();
  } catch (error) {
    if (seq !== state.loadSeq) return;
    console.error(error);
    setT3Status(error.message, "error");
  }
}

// ---------- proyectos ----------
function renderProjects() {
  const select = $("project");
  select.innerHTML = "";
  const sorted = [...state.projects].sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }));
  for (const p of sorted) {
    const option = new Option(p.title, p.id);
    option.title = p.workspaceRoot;
    select.append(option);
  }
  select.append(existingDestination()
    ? new Option("Todos los proyectos (incluye Scratch)", "__all__")
    : new Option("Scratch (carpeta nueva, sin proyecto)", "__scratch__"));
  const remembered = state.prefs.projectByDevice?.[$("device").value];
  // Sin una elección previa, arranca en el proyecto con actividad más reciente.
  const latest = state.projects.reduce((a, b) => (a && (a.updatedAt || "") >= (b.updatedAt || "") ? a : b), null);
  select.value = remembered && [...select.options].some((o) => o.value === remembered) ? remembered : latest?.id ?? select.options[0].value;
  select.disabled = !state.deviceReady;
  syncWorkspace();
}

// ---------- destino e hilos existentes ----------
function resetThreads() {
  clearTimeout(state.threadSearchTimer);
  state.threadLoadSeq++;
  state.threads = [];
  state.threadCursor = null;
  state.threadsLoading = false;
  $("thread").replaceChildren(new Option("Elegí un hilo…", ""));
  $("thread").disabled = true;
  $("threads-more").classList.add("hidden");
}

function syncThreadDelivery() {
  const hasImages = countShots(allMainCaptures()) > 0;
  const batch = focused || state.drafts.length > 0;
  $("thread-delivery-field").classList.toggle("hidden", batch);
  $("thread-delivery-attachments").classList.toggle("hidden", batch || !hasImages);
  const select = $("thread-delivery");
  for (const option of select.options) {
    option.hidden = option.disabled = option.value === (hasImages ? "steer" : "auto");
  }
  select.value = focused ? "queue" : hasImages ? state.imageDelivery : state.textDelivery;
  renderSubmitAction();
}

function renderSubmitAction() {
  const queued = state.drafts.length || (countShots(allMainCaptures()) && $("thread-delivery").value === "queue");
  let action = ticketDestination() ? "Crear ticket" : existingDestination() ? (queued ? "Enviar en cola" : "Enviar al hilo") : "Crear hilo";
  if (focused && !state.focusTarget) action = existingDestination() ? "Iniciar Focused Work" : "Crear hilo e iniciar";
  if (state.focusTarget) action = state.focusTarget.paused ? "Agregar a la cola" : "Enviar en cola";
  const shortcut = document.createElement("kbd");
  shortcut.textContent = "⌘↵";
  $("submit").replaceChildren(`${action} `, shortcut);
}

function syncDestination() {
  const provider = ticketDestination();
  const existing = existingDestination();
  const newThread = !existing && !provider;
  $("t3-fields").classList.toggle("hidden", !!provider);
  $("ticket-fields").classList.toggle("hidden", !provider);
  $("more-captures").classList.toggle("hidden", !!provider);
  $("queue-drafts").classList.toggle("hidden", focused || !existing);
  if (focused && !state.focusTarget) {
    $("focus-hint").textContent = existing
      ? "Elegí el hilo que va a recibir todos los mensajes y capturas en cola."
      : "Al iniciar se creará un hilo vacío. Todos tus mensajes se enviarán en cola.";
  }
  $("trello-fields").classList.toggle("hidden", provider !== "trello");
  $("notion-fields").classList.toggle("hidden", provider !== "notion");
  $("existing-fields").classList.toggle("hidden", !existing);
  for (const id of ["new-fields", "sp-details", "model-section"]) $(id).classList.toggle("hidden", !newThread);
  $("title-field").classList.toggle("hidden", existing);
  $("message-label").textContent = provider ? "Descripción del ticket" : "¿Qué querés que haga el agente?";
  $("user-text").placeholder = provider ? "Ej: el botón de compra no responde en mobile…" : "Ej: este botón no responde en mobile, arreglalo…";
  $("preview-label").textContent = provider ? "Ver el contenido del ticket" : "Ver el mensaje que se va a enviar";
  renderSubmitAction();
  renderMainContext();
  renderPreview();
  if (provider) {
    resetThreads();
    setStatus();
  } else if (existing) {
    syncThreadDelivery();
    if (state.deviceReady) setT3Status();
    else setStatus(...state.t3Status);
    loadThreads();
  } else {
    resetThreads();
    if (state.deviceReady) {
      const noModel = !findModel($("model").value);
      setT3Status(noModel ? "Este dispositivo no tiene proveedores de IA habilitados." : "", noModel ? "error" : "");
    } else {
      setStatus(...state.t3Status);
    }
  }
  syncSubmit();
}

function renderTicketChoices(id, choices, placeholder) {
  const select = $(id);
  select.replaceChildren(new Option(placeholder, ""));
  for (const choice of choices) select.append(new Option(choice.name, choice.id));
  select.disabled = !choices.length;
}

async function loadTicketDestinations() {
  const provider = ticketDestination();
  const seq = ++state.ticketLoadSeq;
  state.ticketClient = null;
  state.notionSources = [];
  if (!provider) return;

  renderTicketChoices("trello-board", [], "Elegí un tablero…");
  renderTicketChoices("trello-list", [], "Elegí una lista…");
  renderTicketChoices("notion-source", [], "Elegí una base de datos…");
  $("tickets-refresh").disabled = true;
  $("ticket-status").textContent = "Cargando destinos…";
  setStatus();
  syncSubmit();
  try {
    const credentials = await getTicketConnection(provider);
    if (seq !== state.ticketLoadSeq) return;
    if (!credentials) {
      $("ticket-status").textContent = `Conectá ${TICKET_LABELS[provider]} desde Ajustes.`;
      return;
    }
    if (provider === "trello") {
      const client = new TrelloClient(credentials);
      const boards = await client.boards();
      if (seq !== state.ticketLoadSeq) return;
      state.ticketClient = client;
      renderTicketChoices("trello-board", boards, "Elegí un tablero…");
      $("ticket-status").textContent = boards.length ? "" : "La cuenta no tiene tableros abiertos.";
    } else {
      const client = new NotionClient(credentials);
      const sources = await client.dataSources();
      if (seq !== state.ticketLoadSeq) return;
      state.ticketClient = client;
      state.notionSources = sources;
      renderTicketChoices("notion-source", sources, "Elegí una base de datos…");
      $("ticket-status").textContent = sources.length ? "" : "Agregá la conexión a una base de datos en Notion y actualizá los destinos.";
    }
  } catch (error) {
    if (seq === state.ticketLoadSeq) $("ticket-status").textContent = error.message;
  } finally {
    if (seq === state.ticketLoadSeq) $("tickets-refresh").disabled = false;
  }
}

async function loadTrelloLists() {
  const client = state.ticketClient;
  const board = $("trello-board").value;
  const seq = ++state.ticketLoadSeq;
  renderTicketChoices("trello-list", [], "Elegí una lista…");
  $("ticket-status").textContent = board ? "Cargando listas…" : "";
  setStatus();
  syncSubmit();
  if (!board) return;
  try {
    const lists = await client.lists(board);
    if (seq !== state.ticketLoadSeq) return;
    renderTicketChoices("trello-list", lists, "Elegí una lista…");
    $("ticket-status").textContent = lists.length ? "" : "Este tablero no tiene listas abiertas.";
  } catch (error) {
    if (seq === state.ticketLoadSeq) $("ticket-status").textContent = error.message;
  }
}

async function loadThreads(more = false) {
  const device = currentDevice();
  if (!more) resetThreads();
  if (!existingDestination() || !state.deviceReady || !device?.reachable) return;
  if (device.environmentId) {
    $("thread-status").textContent = "Para enviar a un hilo existente, conectá esta máquina directamente desde Ajustes y elegí esa conexión en Dispositivo.";
    $("threads-refresh").disabled = true;
    syncSubmit();
    return;
  }
  const seq = ++state.threadLoadSeq;
  state.threadsLoading = true;
  $("thread").disabled = true;
  $("threads-refresh").disabled = true;
  $("threads-more").disabled = true;
  $("thread-status").textContent = "Cargando hilos…";
  syncSubmit();
  try {
    const projectId = $("project").value;
    const filter = $("thread-settled").value;
    const page = await clientFor(device.serverId).threads({
      projectId: projectId === "__all__" ? undefined : projectId,
      search: $("thread-search").value.trim(),
      settled: filter === "all" ? undefined : filter === "settled",
      cursor: more ? state.threadCursor : 0,
    });
    if (seq !== state.threadLoadSeq) return;
    const selected = $("thread").value;
    const known = new Set(state.threads.map((t) => t.threadId));
    state.threads.push(...(page.threads ?? []).filter((t) => !t.archived && !known.has(t.threadId)));
    state.threadCursor = page.nextCursor ?? null;
    $("thread").replaceChildren(new Option("Elegí un hilo…", ""));
    for (const thread of state.threads) {
      const project = state.projects.find((p) => p.id === thread.projectId);
      const prefix = projectId === "__all__" && project ? `${project.title} · ` : "";
      $("thread").append(new Option(`${prefix}${thread.title || "(sin título)"} · ${THREAD_STATUS_LABEL[thread.status] || thread.status}`, thread.threadId));
    }
    $("thread").value = selected;
    $("thread-status").textContent = state.threads.length
      ? `${state.threads.length} hilos. Elegí el hilo de destino.`
      : "No hay hilos que coincidan. Probá cambiar el filtro, la búsqueda o el proyecto.";
  } catch (error) {
    if (seq !== state.threadLoadSeq) return;
    $("thread-status").textContent = `No se pudieron cargar los hilos: ${error.message}`;
  } finally {
    if (seq === state.threadLoadSeq) {
      state.threadsLoading = false;
      $("thread").disabled = !state.threads.length;
      $("threads-refresh").disabled = false;
      $("threads-more").disabled = false;
      $("threads-more").classList.toggle("hidden", state.threadCursor === null);
      syncSubmit();
    }
  }
}

function syncWorkspace() {
  const projectId = $("project").value;
  const scratch = projectId === "__scratch__";
  $("workspace-field").classList.toggle("hidden", scratch);
  const project = state.projects.find((p) => p.id === projectId);
  const remembered = state.prefs.workspaceByProject?.[projectId];
  $("workspace").value = remembered || (project?.defaultThreadEnvMode === "worktree" ? "worktree" : "root");
  $("baseref").value = state.prefs.baseRefByProject?.[projectId] || "main";
  syncBaseRef();
  syncSystemPrompt();
}

// ---------- instrucciones del sistema ----------
function projectLabel() {
  return $("project").selectedOptions[0]?.textContent || $("project").value;
}

function syncSystemPrompt() {
  const projectId = $("project").value;
  const scratch = !projectId || projectId === "__scratch__";
  const resolved = resolveSystemPrompt(state.systemPrompts, scratch ? null : projectId);
  // Si el usuario la editó para este hilo, no la pisamos al cambiar de proyecto.
  if (!state.systemPromptEdited) $("system-prompt").value = resolved.text;
  const source = state.systemPromptEdited
    ? "· editada para este hilo"
    : resolved.source === "project"
      ? `· del proyecto «${projectLabel()}»`
      : resolved.source === "default"
        ? "· default"
        : "· ninguna";
  $("sp-source").textContent = source;
  $("sp-save-project").disabled = scratch;
  $("sp-save-project").textContent = scratch ? "Guardar para este proyecto" : `Guardar para «${projectLabel()}»`;
  renderPreview();
}

async function saveSystemPrompt(target) {
  const text = $("system-prompt").value;
  if (target === "default") {
    state.systemPrompts = await saveDefaultSystemPrompt(text);
  } else {
    state.systemPrompts = await saveProjectSystemPrompt($("project").value, {
      prompt: text,
      title: projectLabel(),
      device: currentDevice()?.label ?? null,
    });
  }
  state.systemPromptEdited = false;
  syncSystemPrompt();
  $("sp-saved").textContent = target === "default" ? "Guardada como default" : "Guardada para el proyecto";
  setTimeout(() => ($("sp-saved").textContent = ""), 2500);
}

function syncBaseRef() {
  const show = $("project").value !== "__scratch__" && $("workspace").value === "worktree";
  $("baseref-field").classList.toggle("hidden", !show);
}

// ---------- modelos ----------
function usableProviders(providers = []) {
  return providers.filter((p) => p.models?.length && !p.constraints?.some((c) => /disabled|deshabilitad/i.test(c)));
}

const modelKey = (instanceId, modelId) => `${instanceId}::${modelId}`;

function findModel(key) {
  const [instanceId, modelId] = key.split("::");
  const provider = state.providers.find((p) => p.providerInstanceId === instanceId);
  const model = provider?.models.find((m) => m.id === modelId);
  return provider && model ? { provider, model } : null;
}

function renderModels(selectKey) {
  const select = $("model");
  select.innerHTML = "";
  for (const provider of state.providers) {
    const group = document.createElement("optgroup");
    group.label = provider.displayName || provider.providerInstanceId;
    for (const model of provider.models) group.append(new Option(model.label || model.id, modelKey(provider.providerInstanceId, model.id)));
    select.append(group);
  }
  if (!select.options.length) {
    setT3Status("Este dispositivo no tiene proveedores de IA habilitados.", "error");
    return;
  }
  const wanted = selectKey || state.prefs.modelKey;
  select.value = wanted && findModel(wanted) ? wanted : select.options[0].value;
  select.disabled = false;
  renderModelOptions();
  syncSubmit();
}

const encodeValue = (v) => JSON.stringify(v);
const decodeValue = (s) => JSON.parse(s);

function renderModelOptions() {
  const container = $("model-options");
  container.innerHTML = "";
  const found = findModel($("model").value);
  if (!found) return;
  const { provider, model } = found;
  const remembered = state.prefs.optionsByModel?.[$("model").value] ?? {};
  for (const opt of model.options ?? []) {
    if (!opt.values?.length) continue;
    const label = document.createElement("label");
    label.className = "field";
    label.textContent = OPTION_LABEL[opt.id] || opt.id;
    const select = document.createElement("select");
    select.dataset.optionId = opt.id;
    for (const value of opt.values) {
      const text = typeof value === "boolean" ? (value ? "Sí" : "No") : String(value);
      select.append(new Option(`${text}${value === opt.default ? " (default)" : ""}`, encodeValue(value)));
    }
    const initial = opt.id in remembered ? remembered[opt.id] : opt.default ?? opt.values[0];
    select.value = encodeValue(opt.values.includes(initial) ? initial : opt.values[0]);
    label.append(select);
    container.append(label);
  }

  const modes = provider.runtimeModes?.length ? provider.runtimeModes : ALL_RUNTIME_MODES;
  const runtime = $("runtime");
  runtime.innerHTML = "";
  for (const mode of modes) runtime.append(new Option(RUNTIME_LABEL[mode] || mode, mode));
  const preferredMode = state.prefs.runtimeMode;
  runtime.value = modes.includes(preferredMode) ? preferredMode : modes.includes("full-access") ? "full-access" : modes[0];
}

function selectedOptions() {
  return [...$("model-options").querySelectorAll("select[data-option-id]")].map((s) => ({ id: s.dataset.optionId, value: decodeValue(s.value) }));
}

async function searchModels(query) {
  const device = currentDevice();
  if (!device || !query.trim()) return;
  setT3Status(`Buscando “${query}”…`);
  try {
    const caps = await clientFor(device.serverId).capabilities(device.environmentId, query.trim());
    let first = null;
    for (const found of usableProviders(caps.providers)) {
      const existing = state.providers.find((p) => p.providerInstanceId === found.providerInstanceId);
      if (!existing) state.providers.push(found);
      for (const model of found.models) {
        if (!first) first = modelKey(found.providerInstanceId, model.id);
        if (existing && !existing.models.some((m) => m.id === model.id)) existing.models.push(model);
      }
    }
    if (!first) return setT3Status(`No hay modelos que coincidan con “${query}”.`, "error");
    renderModels(first);
    setT3Status();
  } catch (error) {
    setT3Status(error.message, "error");
  }
}

// ---------- Focused Work ----------
function activeMessagePanel() {
  return $("preview").hidden ? $("user-text") : $("preview");
}

function selectMessageTab(preview) {
  const active = $(preview ? "preview-tab" : "write-tab");
  for (const tab of [$("write-tab"), $("preview-tab")]) {
    const selected = tab === active;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  // El editor conserva su altura y la posición del cursor debajo de la vista previa.
  $("write-panel").setAttribute("aria-hidden", String(preview));
  $("preview").hidden = !preview;
  if (preview) renderPreview();
}

function setupMessageTabs() {
  $("message-toolbar").classList.remove("hidden");
  $("message-panels").append($("preview"));
  $("write-panel").setAttribute("role", "tabpanel");
  $("write-panel").setAttribute("aria-labelledby", "write-tab");
  $("preview").setAttribute("role", "tabpanel");
  $("preview").setAttribute("aria-labelledby", "preview-tab");
  $("preview").tabIndex = 0;
  $("user-text").setAttribute("aria-label", "Mensaje");
  selectMessageTab(false);
  $("write-tab").addEventListener("click", () => {
    selectMessageTab(false);
    $("user-text").focus();
  });
  $("preview-tab").addEventListener("click", () => selectMessageTab(true));
  $("message-tabs").addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const preview = event.key === "End" || (event.key !== "Home" && event.target === $("write-tab"));
    selectMessageTab(preview);
    $(preview ? "preview-tab" : "write-tab").focus();
  });
}

async function startFocusedWork(device, thread, projectId, systemPrompt = "") {
  let pending;
  if (existingDestination()) {
    // Una sesión anterior puede haber dejado esta misma cola en pausa.
    state.sending = true;
    $("app").inert = true;
    syncSubmit();
    try {
      pending = (await listQueues()).find((queue) => queue.focused && queue.messages.length &&
        queue.serverId === device.serverId && queue.threadId === thread.threadId);
    } catch (error) {
      state.sending = false;
      $("app").inert = false;
      setStatus(error.message, "error");
      syncSubmit();
      return;
    }
    rememberTarget(device, projectId);
  }
  state.focusTarget = { device, thread, systemPrompt: pending?.systemPrompt ?? systemPrompt, paused: !!pending?.paused, hasPending: !!pending };
  state.sending = false;
  state.requestId = null;
  $("app").inert = false;
  document.body.classList.replace("focus-setup", "focus-active");
  $("focus-target").classList.remove("hidden");
  setupMessageTabs();
  $("user-text").placeholder = "Escribí un mensaje o agregá una captura…";
  const delivery = $("queue-delivery");
  delivery.classList.replace("done", "card");
  $("app").append(delivery);
  if (pending) {
    state.queueId = pending.id;
    await renderQueueDelivery();
  } else {
    renderEmptyOrder();
  }
  const project = state.projects.find((p) => p.id === (thread.projectId || projectId));
  $("focus-title").textContent = thread.title || "(sin título)";
  $("focus-device").textContent = [project?.title || (projectId === "__scratch__" ? "Scratch" : ""), device.label].filter(Boolean).join(" · ");
  $("focus-link").classList.toggle("hidden", !thread.link);
  if (thread.link) $("focus-link").addEventListener("click", () => window.open(thread.link, "_blank", "noopener"));
  $("focus-hint").textContent = "Cada envío queda en cola. Las capturas del navegador se agregan al mensaje actual.";
  setStatus(systemPrompt.trim() ? "El primer mensaje incluirá las instrucciones del sistema." : "");
  syncDrafts();
  $("user-text").focus();
}

async function receiveFocusedCapture(id) {
  const capture = await getCapture(id);
  if (!capture) return false;
  state.extraCaptures.push(capture);
  renderExtraCapture(capture, state.extraCaptures, $("extra-captures"));
  syncDrafts();
  activeMessagePanel().focus();
  return true;
}

function resetFocusedMessage(sentCaptures) {
  // Una captura puede llegar desde el navegador mientras se guarda la cola.
  sentCaptures.forEach(revokeShots);
  state.extraCaptures = state.extraCaptures.filter((capture) => !sentCaptures.includes(capture));
  $("extra-captures").replaceChildren();
  for (const capture of state.extraCaptures) renderExtraCapture(capture, state.extraCaptures, $("extra-captures"));
  $("user-text").value = "";
  selectMessageTab(false);
  $("preview").textContent = "";
  state.sending = false;
  $("app").inert = false;
  setStatus();
  syncDrafts();
  $("user-text").focus();
}

function rememberTarget(device, projectId) {
  updatePrefs({ deviceKey: device.key, projectByDevice: { ...state.prefs.projectByDevice, [device.key]: projectId } }).catch(console.error);
}

// ---------- enviar captura ----------
async function submitCapture() {
  if ($("submit").disabled || state.sending) return;
  if (state.focusTarget) {
    const { device, thread } = state.focusTarget;
    return submitQueue(device, thread, mainMessage());
  }
  if (ticketDestination()) return submitTicket();
  const device = currentDevice();
  const existing = existingDestination();
  const thread = currentThread();
  const found = findModel($("model").value);
  if (!device || (existing ? !thread || device.environmentId : !found)) return;
  const userText = $("user-text").value;
  const projectId = $("project").value;
  if (focused && existing) return startFocusedWork(device, thread, projectId);
  const scratch = projectId === "__scratch__";
  const worktree = !scratch && $("workspace").value === "worktree";
  const baseRef = $("baseref").value.trim() || "main";
  const options = selectedOptions();
  const { message, files } = focused ? { files: [] } : mainMessage();
  if (existing && (state.drafts.length || files.length && $("thread-delivery").value === "queue")) {
    return submitQueue(device, thread, { message, files });
  }

  state.sending = true;
  $("app").inert = true;
  syncSubmit();
  try {
    const client = clientFor(device.serverId);
    const attachments = [];
    for (const [i, { blob, name }] of files.entries()) {
      setStatus(`Subiendo captura ${i + 1} de ${files.length}…`);
      attachments.push(await client.uploadAttachment(blob, name));
    }
    setStatus(existing ? "Enviando al hilo…" : "Creando el hilo…");
    state.requestId ??= `t3capture-${crypto.randomUUID()}`;
    const title = $("title").value.trim() || (focused ? "Focused Work" : autoTitle(state.capture, userText));
    const result = existing ? await client.sendToThread({
      threadId: thread.threadId,
      message,
      attachments,
      mode: $("thread-delivery").value,
      clientRequestId: state.requestId,
    }) : await client.launchThread({
      title,
      ...(focused ? {} : { message }),
      modelSelection: { instanceId: found.provider.providerInstanceId, model: found.model.id, ...(options.length ? { options } : {}) },
      runtimeMode: $("runtime").value,
      interactionMode: $("plan").checked ? "plan" : "default",
      clientRequestId: state.requestId,
      ...(attachments.length ? { attachments } : {}),
      ...(device.environmentId ? { environmentId: device.environmentId } : {}),
      ...(scratch ? { scratch: true } : { projectId }),
      ...(worktree ? { workspaceStrategy: { type: "worktree", baseRef } } : {}),
    });

    if (focused && !result?.threadId) throw new Error("T3 no confirmó el hilo creado. Revisá T3 antes de reintentar.");
    const key = $("model").value;
    // El envío ya tuvo éxito: un error local no debe habilitar un envío duplicado.
    await updatePrefs({
      deviceKey: device.key,
      projectByDevice: { ...state.prefs.projectByDevice, [device.key]: projectId },
      ...(!existing ? {
        modelKey: key,
        runtimeMode: $("runtime").value,
        workspaceByProject: { ...state.prefs.workspaceByProject, [projectId]: $("workspace").value },
        baseRefByProject: worktree ? { ...state.prefs.baseRefByProject, [projectId]: baseRef } : state.prefs.baseRefByProject,
        optionsByModel: { ...state.prefs.optionsByModel, [key]: Object.fromEntries(options.map((o) => [o.id, o.value])) },
      } : {}),
    }).catch(console.error);
    if (focused) {
      return startFocusedWork(device, { threadId: result.threadId, link: result.link, title, projectId }, projectId, $("system-prompt").value);
    }
    await deleteCaptures(allMainCaptures().map(({ id }) => id)).catch(console.error);
    showDone({
      title: existing ? "Captura enviada" : "Hilo creado",
      detail: existing ? `${thread.title} · ${device.label}` : `${projectLabel()} · ${device.label} · ${found.model.label || found.model.id}`,
      link: result?.link || (existing ? thread.link : null),
      provider: "T3",
    });
  } catch (error) {
    console.error(error);
    // Error definitivo de T3: el próximo intento es una solicitud nueva.
    if (error instanceof T3ToolError) state.requestId = null;
    const uncertain = existing && !(error instanceof T3ToolError) && state.requestId;
    setStatus(`${error.message || String(error)}${uncertain ? " Revisá el hilo antes de reintentar: no se pudo confirmar el envío." : ""}`, "error");
    state.sending = false;
    $("app").inert = false;
    syncSubmit();
  }
}

async function submitQueue(device, thread, first) {
  state.sending = true;
  $("app").inert = true;
  syncSubmit();
  setStatus("Guardando la cola…");
  const messages = [first, ...state.drafts.map(draftMessage)].map((draft) => ({ ...draft, requestId: `t3capture-${crypto.randomUUID()}` }));
  const id = focused ? state.queueId ?? crypto.randomUUID() : state.capture.id;
  const captures = [...allMainCaptures(), ...state.drafts.flatMap((draft) => draft.captures)];
  if (focused) {
    const text = $("user-text").value.trim();
    messages[0].label = autoTitle(captures[0], text);
    if (captures.length) {
      messages[0].textLength = text.length;
      messages[0].captureLabel = autoTitle(captures[0], "");
    }
  }
  const captureIds = captures.map((capture) => capture.id);
  try {
    await ensureQueueAlarm();
    const enqueue = focused ? appendQueue : createQueue;
    await enqueue({
      id, serverId: device.serverId, threadId: thread.threadId, detail: `${thread.title} · ${device.label}`, link: thread.link,
      ...(focused ? { focused: true, paused: state.focusTarget.paused, systemPrompt: state.focusTarget.systemPrompt } : {}),
      messages, total: messages.length, sent: 0, status: "ready", createdAt: Date.now(), updatedAt: Date.now(),
    }, captureIds);
  } catch (error) {
    setStatus(error.message, "error");
    state.sending = false;
    $("app").inert = false;
    syncSubmit();
    return;
  }
  state.queueId = id;
  if (focused) {
    resetFocusedMessage(captures);
  } else {
    history.replaceState(null, "", `?queue=${encodeURIComponent(id)}`);
    rememberTarget(device, $("project").value);
  }
  browser.runtime.sendMessage({ type: "t3capture:queue-start" }).catch(console.error);
  await renderQueueDelivery();
}

function renderEmptyOrder() {
  const target = state.focusTarget;
  $("queue-delivery").classList.remove("hidden");
  renderOrder({ paused: target.paused, messages: [] }, (action) => {
    target.paused = action === "pause";
    renderEmptyOrder();
    renderSubmitAction();
  });
  $("queue-progress").textContent = target.paused
    ? "Cola en pausa. Agregá los mensajes y ordenalos antes de reanudar."
    : "Envío automático cuando el hilo esté libre. Pausá la cola para ordenar antes de enviar.";
}

async function renderQueueDelivery() {
  const seq = ++state.queueRenderSeq;
  const queue = await getQueue(state.queueId);
  if (seq !== state.queueRenderSeq) return;
  if (!focused) {
    $("app").classList.add("hidden");
    document.querySelector("footer").classList.add("hidden");
  }
  $("queue-delivery").classList.remove("hidden");
  if (!queue) {
    $("queue-progress").textContent = "La cola ya no está disponible.";
    $("queue-link").classList.add("hidden");
    return;
  }
  $("queue-target").textContent = queue.detail;
  $("queue-link").classList.toggle("hidden", !queue.link);
  if (queue.link) $("queue-link").href = queue.link;
  if (queue.focused) {
    renderOrder(queue, actOnQueue);
    if (state.focusTarget) {
      state.focusTarget.paused = queue.paused;
      state.focusTarget.hasPending = !!queue.messages.length;
      if (queue.sent) state.focusTarget.systemPrompt = "";
      renderSubmitAction();
      renderPreview();
    }
  }
  let message = {
    ready: "Guardada. Los pendientes se enviarán aunque cierres esta ventana.",
    waiting: queue.focused ? "Esperando a que el hilo quede libre." : "Esperando a que el hilo quede libre para enviar el próximo mensaje con imágenes.",
    sending: "Enviando el siguiente mensaje…",
    done: "T3 recibió todos los mensajes en orden.",
    error: queue.error,
    uncertain: "No se pudo confirmar el envío. Revisá el hilo antes de elegir cómo continuar.",
    cancelled: "Cancelaste los mensajes pendientes.",
  }[queue.status];
  if (queue.paused) {
    message = ["sending", "error", "uncertain"].includes(queue.status)
      ? `${message} Los demás mensajes están en pausa.`
      : "Cola en pausa. Reanudala para enviar los pendientes en este orden.";
  }
  $("queue-progress").textContent = queue.total
    ? `${queue.sent} de ${queue.total} entregados a T3. ${message}`
    : queue.paused ? "Cola en pausa. Agregá un mensaje para empezar." : "No hay mensajes pendientes.";
  $("queue-confirm").classList.toggle("hidden", queue.status !== "uncertain");
  $("queue-retry").textContent = queue.paused ? "Preparar reintento" : "Reintentar envío";
  $("queue-retry").classList.toggle("hidden", !["error", "uncertain"].includes(queue.status));
  $("queue-cancel").classList.toggle("hidden", !queue.messages.length || queue.status === "sending");
}

async function actOnQueue(action, options) {
  try {
    const result = await browser.runtime.sendMessage({ type: "t3capture:queue-action", id: state.queueId, action, ...options });
    if (result?.error) throw new Error(result.error);
    await renderQueueDelivery();
    return true;
  } catch (error) {
    $("queue-progress").textContent = error.message;
    return false;
  }
}

async function submitTicket() {
  const provider = ticketDestination();
  const client = state.ticketClient;
  const title = $("title").value.trim() || autoTitle(state.capture, $("user-text").value);
  const content = buildTicketDescription(state.capture, messageOptions());
  const files = includedShots().map((shot, i) => ({ blob: shot.blob, name: shotFileName(shot, i), label: shot.label }));

  state.sending = true;
  state.ticketConnectionChanged = false;
  $("app").inert = true;
  syncSubmit();
  try {
    await withTicketCapture(async (capture) => {
      if (!capture) throw new Error("Esta captura ya se envió o se eliminó.");
      if (capture.trelloDelivery) {
        showTrelloDelivery(capture.trelloDelivery);
      } else if (provider === "trello") {
        await submitTrelloTicket(client, capture, title, content.markdown, files);
      } else {
        const source = currentNotionSource();
        const { body, uploads } = client.preparePage(source, title, content, files);
        for (const [i, { file, uploadRef }] of uploads.entries()) {
          setStatus(`Subiendo captura ${i + 1} de ${uploads.length}…`);
          uploadRef.id = await client.uploadImage(file);
        }
        setStatus("Creando el ticket en Notion…");
        const page = await client.createPage(body);
        await deleteCapture(capture.id).catch(console.error);
        showDone({ title: "Ticket creado", detail: `${title} · ${source.name}`, link: page.url, provider: "Notion" });
      }
    });
  } catch (error) {
    state.sending = false;
    $("app").inert = false;
    if (state.ticketConnectionChanged) loadTicketDestinations();
    setStatus(error.message, "error");
    syncSubmit();
  }
}

function withTicketCapture(action) {
  const id = state.capture.id;
  return navigator.locks.request(`t3-capture-ticket-${id}`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("Ya hay un envío en curso para esta captura en otra ventana.");
    return action(await getCapture(id));
  });
}

async function submitTrelloTicket(client, capture, title, markdown, files) {
  const trello = prepareTrelloDescription(markdown);
  if (trello.attachment) files.push(trello.attachment);
  const list = $("trello-list");
  const detail = `${title} · ${$("trello-board").selectedOptions[0].textContent} / ${list.selectedOptions[0].textContent}`;
  setStatus("Creando la tarjeta en Trello…");
  const card = await client.createCard(list.value, title, trello.description);
  const delivery = { cardId: card.id, link: card.shortUrl || card.url, detail, files };
  let warning = "";
  if (files.length) {
    try {
      await putCapture({ ...capture, trelloDelivery: delivery });
    } catch {
      warning = "No se pudo guardar el reintento. Mantené esta ventana abierta hasta completar los adjuntos.";
    }
  }
  try {
    await uploadTrelloFiles(client, delivery);
  } catch (error) {
    warning = [error.message, warning].filter(Boolean).join(" ");
  }
  showTrelloDelivery(delivery, warning);
}

async function uploadTrelloFiles(client, delivery, reconcile = false) {
  if (reconcile) {
    const uploaded = new Set((await client.attachments(delivery.cardId)).map((file) => file.name));
    delivery.files = delivery.files.filter((file) => !uploaded.has(file.name));
  }
  while (delivery.files.length) {
    const file = delivery.files[0];
    setStatus(`Subiendo ${file.name}…`);
    await client.attachFile(delivery.cardId, file);
    delivery.files.shift();
  }
  await deleteCapture(state.capture.id).catch(console.error);
}

function showTrelloDelivery(delivery, message = "") {
  showDone({ title: "Ticket creado", detail: delivery.detail, link: delivery.link, provider: "Trello" });
  if (!delivery.files.length) return;
  const retry = $("done-retry");
  const warning = $("done-warning");
  const updateWarning = (detail) => {
    const count = delivery.files.length;
    warning.textContent = `La tarjeta se creó. ${count === 1 ? "Queda un adjunto pendiente." : `Quedan ${count} adjuntos pendientes.`} ${detail}`;
  };
  updateWarning(message);
  warning.classList.remove("hidden");
  retry.classList.remove("hidden");
  retry.addEventListener("click", async () => {
    retry.disabled = true;
    warning.textContent = "Reintentando adjuntos…";
    try {
      await withTicketCapture(async (capture) => {
        if (!capture) return;
        const credentials = await getTicketConnection("trello");
        if (!credentials) throw new Error("Conectá Trello desde Ajustes para terminar la subida.");
        await uploadTrelloFiles(new TrelloClient(credentials), delivery, true);
      });
      warning.classList.add("hidden");
      retry.classList.add("hidden");
    } catch (error) {
      updateWarning(error.message);
    } finally {
      retry.disabled = false;
    }
  });
}

function showDone({ title, detail, link, provider }) {
  $("app").classList.add("hidden");
  document.querySelector("footer").classList.add("hidden");
  $("done").classList.remove("hidden");
  $("done-title").textContent = title;
  $("done-detail").textContent = detail;
  $("done-link").textContent = `Abrir en ${provider}`;
  if (link) {
    $("done-link").href = link;
    $("done-copy").addEventListener("click", async () => {
      await navigator.clipboard.writeText(link);
      $("done-copy").textContent = "Copiado";
    });
  } else {
    $("done-link").classList.add("hidden");
    $("done-copy").classList.add("hidden");
  }
  $("done-link").addEventListener("click", () => {
    if ($("done-warning").classList.contains("hidden")) setTimeout(() => window.close(), 300);
  });
  $("done-close").addEventListener("click", () => window.close());
}

// ---------- eventos ----------
$("device").addEventListener("change", loadDeviceData);
$("destination").addEventListener("change", () => {
  state.requestId = null;
  const projectId = $("project").value;
  if (!ticketDestination() && state.deviceReady) {
    renderProjects();
    if ([...$("project").options].some((o) => o.value === projectId)) $("project").value = projectId;
    syncWorkspace();
  }
  syncDestination();
  loadTicketDestinations();
});
$("trello-board").addEventListener("change", loadTrelloLists);
for (const id of ["trello-list", "notion-source"]) {
  $(id).addEventListener("change", () => {
    setStatus();
    syncSubmit();
  });
}
$("tickets-refresh").addEventListener("click", loadTicketDestinations);
$("ticket-settings").addEventListener("click", openSettings);
browser.storage.onChanged.addListener((changes, area) => {
  const provider = ticketDestination();
  if (area !== "local" || !provider || !changes[`${provider}Connection`]) return;
  if (state.sending) state.ticketConnectionChanged = true;
  else loadTicketDestinations();
});
$("project").addEventListener("change", () => {
  syncWorkspace();
  if (existingDestination()) loadThreads();
});
$("thread").addEventListener("change", () => {
  state.requestId = null;
  syncSubmit();
});
$("thread-search").addEventListener("input", () => {
  resetThreads();
  syncSubmit();
  state.threadSearchTimer = setTimeout(() => loadThreads(), 250);
});
$("thread-settled").addEventListener("change", () => loadThreads());
$("thread-delivery").addEventListener("change", () => {
  state.requestId = null;
  if (countShots(allMainCaptures())) state.imageDelivery = $("thread-delivery").value;
  else state.textDelivery = $("thread-delivery").value;
  renderSubmitAction();
});
$("threads-refresh").addEventListener("click", () => loadThreads());
$("threads-more").addEventListener("click", () => loadThreads(true));
$("workspace").addEventListener("change", syncBaseRef);
$("model").addEventListener("change", renderModelOptions);
$("model-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    searchModels(e.target.value);
  }
});
$("preview-details").addEventListener("toggle", renderPreview);
for (const id of ["user-text", "inc-dom", "inc-interactions", "inc-console", "inc-network"]) {
  $(id).addEventListener("input", renderPreview);
  $(id).addEventListener("change", renderPreview);
}
$("system-prompt").addEventListener("input", () => {
  state.systemPromptEdited = true;
  $("sp-source").textContent = "· editada para este hilo";
  renderPreview();
});
$("sp-save-project").addEventListener("click", () => saveSystemPrompt("project"));
$("sp-save-default").addEventListener("click", () => saveSystemPrompt("default"));
$("sp-manage").addEventListener("click", openSettings);
$("more-captures").addEventListener("click", addCapture);
$("queued-messages").addEventListener("click", addCapture);
$("queue-add").addEventListener("click", addDraft);
$("queue-confirm").addEventListener("click", () => actOnQueue("confirm"));
$("queue-retry").addEventListener("click", () => actOnQueue("retry"));
$("queue-cancel").addEventListener("click", () => actOnQueue("cancel"));
$("queue-close").addEventListener("click", () => window.close());
$("focus-exit").addEventListener("click", () => window.close());
if (focused) {
  const { id: windowId } = await browser.windows.getCurrent();
  $("user-text").addEventListener("input", syncSubmit);
  browser.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== "t3capture:focused-capture" || message.windowId !== windowId || !state.focusTarget) return false;
    receiveFocusedCapture(message.id).then(respond, () => respond(false));
    return true;
  });
}
browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "t3capture:queue-updated" && message.id === state.queueId) renderQueueDelivery().catch(console.error);
});
$("submit").addEventListener("click", submitCapture);
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !$("submit").disabled) {
    e.preventDefault();
    submitCapture();
  }
});
$("lightbox").addEventListener("click", () => $("lightbox").close());
window.addEventListener("focus", () => {
  if ((state.capture || focused) && !state.picking) loadCaptureTabs().catch(console.error);
});
window.addEventListener("pagehide", () => {
  allMainCaptures().forEach(revokeShots);
  for (const draft of state.drafts) draft.captures.forEach(revokeShots);
});

// ---------- inicio ----------
if (state.queueId) {
  await renderQueueDelivery();
} else {
  state.settings = await getSettings();
  state.prefs = await getPrefs();
  state.systemPrompts = await getSystemPrompts();
  syncSystemPrompt();
  if (focused) {
    document.title = "Focused Work · T3 Capture";
    document.body.classList.add("focus-setup");
    $("focus-header").classList.remove("hidden");
    $("destination").querySelector('optgroup[label="Tickets"]').remove();
    $("destination").value = "existing";
    $("title").placeholder = "Focused Work";
    syncDestination();
  } else {
    await loadCapture();
  }
  if (state.capture?.trelloDelivery) {
    showTrelloDelivery(state.capture.trelloDelivery);
  } else {
    $("destination").disabled = false;
    $(focused ? "destination" : "user-text").focus();
    await Promise.all([loadDevices(), loadCaptureTabs()]);
  }
}
