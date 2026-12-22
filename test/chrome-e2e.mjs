// Test end-to-end de la versión de Chrome: carga dist/chrome en Chromium
// (Playwright) y recorre el flujo completo contra un T3 simulado que, igual
// que el real, responde 403 a cualquier request a /mcp con header Origin.
//
//   npm run test:chrome
//   npm run test:chrome -- --live <código de t3 pair>
//
// Con --live, además empareja la extensión con el T3 real (127.0.0.1:3773)
// desde la página de ajustes y verifica que el compositor carga proyectos y
// modelos reales. No crea hilos. La sesión queda en T3 → Settings →
// Connections como "T3 Capture (Chrome)" y se puede revocar desde ahí.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { startMockT3 } from "./mock-t3.mjs";
import { testTicketDestinations } from "./ticket-destinations.mjs";
import { testFocusedWork } from "./focused-work.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const liveIndex = process.argv.indexOf("--live");
const liveCode = liveIndex > 0 ? process.argv[liveIndex + 1] : null;

execFileSync("node", [path.join(root, "scripts/build-chrome.mjs")], { stdio: "inherit" });
const extensionDir = path.join(root, "dist/chrome");

const { base, mock, TOKEN, close: closeMock } = await startMockT3();

// ---------- Chromium con la extensión ----------
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3c-chrome-"));
const context = await chromium.launchPersistentContext(userDataDir, {
  channel: "chromium",
  headless: !process.env.HEADED,
  viewport: { width: 1100, height: 760 },
  args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
});
const errors = [];
context.on("weberror", (e) => errors.push(e.error().message));
if (process.env.DEBUG) context.on("console", (m) => console.log("  [console]", m.type(), m.text()));

let sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
const extensionId = new URL(sw.url()).host;
const extUrl = (p) => `chrome-extension://${extensionId}/${p}`;
console.log("✓ service worker cargado:", extensionId);

// La página de ajustes se abre sola al instalar.
async function waitForPage(predicate, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = context.pages().find((p) => predicate(p.url()));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("no se abrió la página esperada");
}
await (await waitForPage((u) => u.includes("options.html"))).close();

const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
assert.equal(rules.length, 1);
assert.deepEqual(rules[0].action.requestHeaders, [{ header: "origin", operation: "remove" }]);
assert.deepEqual(rules[0].condition.initiatorDomains, [extensionId]);
console.log("✓ regla declarativeNetRequest que quita el Origin hacia /mcp");

// Control: sin la regla, Chrome manda `Origin: chrome-extension://…` y T3 responde 403.
const mcpStatus = () =>
  sw.evaluate(
    (origin) => fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.status),
    base,
  );
await sw.evaluate(() => chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1] }));
assert.equal(await mcpStatus(), 403, "sin la regla, el Origin llega y T3 rechaza");
await sw.evaluate((r) => chrome.declarativeNetRequest.updateDynamicRules({ addRules: r }), rules);
assert.equal(await mcpStatus(), 401, "con la regla, el request pasa el filtro de Origin");
mock.originRejected = 0;
console.log("✓ control: sin la regla T3 responde 403; con la regla pasa");

await sw.evaluate(
  ([origin, token]) =>
    chrome.storage.local.set({
      servers: [{ id: "env-mock", origin, label: "Mac simulada", environmentId: "env-mock", token, expiresAt: Date.now() + 1e9, addedAt: Date.now() }],
      systemPrompts: { default: "Respondé en español.", projects: { p1: { prompt: "Usá pnpm y corré los tests.", title: "Tienda", device: "Mac simulada" } } },
    }),
  [base, TOKEN],
);

// ---------- ajustes: prueba de conexión ----------
const settings = await context.newPage();
await settings.goto(extUrl("options/options.html"));
await settings.waitForSelector(".server .state.ok", { timeout: 15_000 });
assert.equal(await settings.locator("#perm").isHidden(), true, "el permiso <all_urls> está concedido");
assert.equal(await settings.inputValue("#sp-default"), "Respondé en español.");
assert.equal(await settings.locator(".sp-project .sp-title").textContent(), "Tienda");
assert.equal(await settings.inputValue(".sp-project .sp-text"), "Usá pnpm y corré los tests.");
await settings.waitForFunction(() => document.getElementById("sp-project-select").options[0]?.textContent === "No hay más proyectos");
await settings.locator("#system-prompts").screenshot({ path: path.join(root, "test/options-system-prompts.png") });
assert.equal(mock.originRejected, 0, "ningún request a /mcp llegó con Origin");
console.log("✓ ajustes: dispositivo conectado (MCP sin Origin desde la página de la extensión) e instrucciones del sistema");
await settings.close();
mock.extraProjects = ["web 10", "Álbum", "Web 2", "blog"].map((title, i) => ({ id: `extra-${i}`, title, workspaceRoot: `/tmp/${i}`, updatedAt: "2026-10-01T00:00:00Z" }));

// ---------- página: eventos y selector ----------
const page = await context.newPage();
await page.goto(`${base}/tienda`);
await page.fill("#email", "ana@example.com");
await page.fill("#pw", "supersecreta");
await page.click("[data-testid=buy-button]");
await page.waitForTimeout(300);

const findTab = () =>
  sw.evaluate(async (origin) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(origin))?.id, base);
const tabId = await findTab();
assert.ok(tabId, "pestaña de prueba");

const startCapture = (mode, opts) =>
  sw.evaluate(
    async ([id, m, o]) => {
      const tab = await chrome.tabs.get(id);
      globalThis.__t3capture.startCapture(tab, m, o);
    },
    [tabId, mode, opts],
  );

await page.bringToFront();
const composerOpened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
await startCapture("element");
await page.waitForSelector("t3-capture-overlay", { state: "attached" });
const btnBox = await page.locator("[data-testid=buy-button]").boundingBox();
await page.mouse.move(btnBox.x + 10, btnBox.y + 10);
await page.mouse.move(btnBox.x + 12, btnBox.y + 12);
await page.mouse.click(btnBox.x + 12, btnBox.y + 12);
const composer = await composerOpened;
console.log("✓ selector de elemento → compositor abierto");

// ---------- compositor ----------
await composer.waitForFunction(() => !document.getElementById("submit").disabled, null, { timeout: 20_000 });
assert.equal(await composer.locator("#shots img").count(), 2, "dos capturas (recorte + página marcada)");
await composer.click("#preview-details summary");
await composer.waitForFunction(() => document.getElementById("preview").textContent.length > 0);
const prompt = await composer.textContent("#preview");
for (const needle of ['button[data-testid="buy-button"]', "<BuyButton>", "src/Buy.tsx:12", "Pago falló", "/api/pay", "[oculto]", "/checkout/error"]) {
  assert.ok(prompt.includes(needle), `el mensaje debería incluir ${needle}`);
}
console.log("✓ contexto: selector, componentes React (puente al mundo de la página), consola, red, navegación, password oculto");

await composer.fill("#user-text", "El botón de compra devuelve 500, arreglalo");
assert.deepEqual(
  await composer.locator("#project option").allTextContents(),
  ["Álbum", "blog", "Tienda", "Web 2", "web 10", "Scratch (carpeta nueva, sin proyecto)"],
  "proyectos en orden alfabético",
);
assert.equal(await composer.inputValue("#project"), "p1", "sin elección previa, arranca en el más reciente");
await composer.selectOption("#project", "__scratch__");
assert.equal(await composer.textContent("#sp-source"), "· default");
assert.equal(await composer.inputValue("#system-prompt"), "Respondé en español.");
await composer.selectOption("#project", "p1");
assert.equal(await composer.textContent("#sp-source"), "· del proyecto «Tienda»");
assert.equal(await composer.inputValue("#system-prompt"), "Usá pnpm y corré los tests.");
await composer.click("#sp-details summary");
await composer.locator("#sp-details").evaluate((d) => d.closest("section").scrollIntoView());
await composer.screenshot({ path: path.join(root, "test/composer-system-prompt.png") });

// ---------- menú propio de los <select> ----------
const menu = composer.locator("#select-menu");
const activeOption = () => menu.locator(".active").textContent();
await composer.evaluate(() => {
  window.changes = [];
  document.addEventListener("change", (e) => window.changes.push(e.target.id));
});
await composer.click("#destination");
await composer.screenshot({ path: path.join(root, "test/composer-select.png") });
assert.deepEqual(await menu.locator(".select-group").allTextContents(), ["T3 Code", "Tickets"]);
assert.equal(await menu.getAttribute("aria-label"), "Enviar a");
await composer.click("#destination");
assert.equal(await menu.isVisible(), false, "un segundo click lo cierra");
await composer.click("#destination");
await composer.keyboard.press("End");
await composer.keyboard.press("Escape");
assert.equal(await composer.inputValue("#destination"), "new", "Escape no cambia el valor");
assert.equal(await composer.evaluate(() => document.activeElement.id), "destination", "el foco vuelve al control");
await composer.keyboard.press("ArrowDown");
await composer.keyboard.type("tre");
assert.equal(await activeOption(), "Trello");
await composer.click("#title");
assert.equal(await menu.isVisible(), false, "un click afuera lo cierra");
assert.deepEqual(await composer.evaluate(() => window.changes), []);
await composer.focus("#runtime");
await composer.keyboard.press("Space");
await composer.keyboard.press("Home");
await composer.keyboard.press("ArrowDown");
await composer.keyboard.press("Enter");
assert.equal(await composer.inputValue("#runtime"), "auto-accept-edits");
assert.deepEqual(await composer.evaluate(() => window.changes), ["runtime"]);
await composer.click('#model-options select[data-option-id="effort"]');
const box = await menu.boundingBox();
assert.ok(box.y >= 0 && box.y + box.height <= 760, "el menú entra en la ventana");
await menu.getByRole("option", { name: "xhigh" }).click();
assert.equal(await composer.inputValue('#model-options select[data-option-id="effort"]'), '"xhigh"');
assert.equal(await menu.isVisible(), false);
// Las opciones que llegan con el menú abierto se agregan; si el control se deshabilita, se cierra.
await composer.click("#project");
await composer.evaluate(() => document.getElementById("project").append(new Option("Recién llegado", "late")));
await menu.getByRole("option", { name: "Recién llegado" }).waitFor();
await composer.evaluate(() => {
  const project = document.getElementById("project");
  project.lastElementChild.remove();
  project.disabled = true;
});
await menu.waitFor({ state: "hidden" });
await composer.evaluate(() => (document.getElementById("project").disabled = false));
console.log("✓ menú de los <select>: mouse, teclado, búsqueda al escribir, grupos y cambios con el menú abierto");

await composer.click("#submit");
await composer.waitForSelector("#done:not(.hidden)", { timeout: 20_000 });

assert.equal(mock.originRejected, 0, "ningún request a /mcp llegó con Origin");
assert.equal(mock.launch.projectId, "p1");
assert.deepEqual(mock.launch.modelSelection, { instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: [{ id: "effort", value: "xhigh" }] });
assert.equal(mock.launch.runtimeMode, "auto-accept-edits");
assert.equal(mock.launch.attachments.length, 2);
assert.ok(
  mock.launch.message.startsWith("<instrucciones_del_sistema>\nUsá pnpm y corré los tests.\n</instrucciones_del_sistema>\n\nEl botón de compra devuelve 500"),
  "la instrucción del proyecto va al principio del mensaje",
);
assert.equal(mock.uploads.length, 2);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
for (const u of mock.uploads) {
  assert.equal(u.auth, `Bearer ${TOKEN}`);
  assert.ok(u.bytes.subarray(0, 4).equals(PNG), "las capturas son PNG");
}
const pngWidth = (buf) => buf.readUInt32BE(16);
const dpr = await page.evaluate(() => devicePixelRatio);
const expectedCrop = Math.round((btnBox.width + 24) * dpr);
assert.ok(Math.abs(pngWidth(mock.uploads[0].bytes) - expectedCrop) <= 2 * dpr, `recorte de ${pngWidth(mock.uploads[0].bytes)}px, esperado ~${expectedCrop}px`);
assert.equal(pngWidth(mock.uploads[1].bytes), Math.round(1100 * dpr), "captura completa del viewport");
console.log(`✓ hilo creado: 2 PNG subidos (recorte ${pngWidth(mock.uploads[0].bytes)}px), modelo + effort + permisos en t3_thread_launch`);
await composer.close();

// ---------- click derecho (sin menus.getTargetElement) ----------
await page.bringToFront();
await page.click("#email", { button: "right" });
await page.keyboard.press("Escape");
const composer2Opened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
await startCapture("element", { fromContextMenu: true });
const composer2 = await composer2Opened;
await composer2.waitForSelector("#el-descriptor");
await composer2.waitForFunction(() => document.getElementById("el-descriptor").textContent.length > 0);
assert.match(await composer2.textContent("#el-descriptor"), /^#email$/);
console.log("✓ click derecho → elemento correcto sin selector interactivo");

// Instrucción editada en el compositor y guardada como default.
await composer2.click("#sp-details summary");
await composer2.fill("#system-prompt", "Respondé en español y sé breve.");
assert.equal(await composer2.textContent("#sp-source"), "· editada para este hilo");
await composer2.click("#sp-save-default");
await composer2.waitForFunction(() => document.getElementById("sp-saved").textContent.length > 0);
const saved = await sw.evaluate(() => chrome.storage.local.get("systemPrompts"));
assert.equal(saved.systemPrompts.default, "Respondé en español y sé breve.");
assert.equal(saved.systemPrompts.projects.p1.prompt, "Usá pnpm y corré los tests.");
console.log("✓ instrucciones: la del proyecto reemplaza a la default, se editan y guardan desde el compositor");

// ---------- enviar a un hilo existente ----------
await composer2.selectOption("#destination", "existing");
await composer2.waitForFunction(() => !document.getElementById("thread").disabled);
assert.equal(await composer2.locator("#new-fields").isHidden(), true);
assert.equal(await composer2.locator("#sp-details").isHidden(), true);
assert.equal(await composer2.locator("#model-section").isHidden(), true);
assert.equal(await composer2.locator("#submit").isDisabled(), true, "requiere elegir el hilo explícitamente");
assert.equal(await composer2.inputValue("#thread-settled"), "unsettled");
assert.equal(mock.threadQueries.at(-1).settled, false);
assert.equal(await composer2.locator("#thread option").count(), 3, "placeholder y primera página");
assert.equal(await composer2.locator('#thread option[value="existing-2"]').count(), 0);
assert.equal(await composer2.inputValue("#thread-delivery"), "auto");
assert.match(await composer2.locator("#thread-delivery-attachments").innerText(), /Con imágenes/);
await composer2.click("#threads-more");
await composer2.waitForFunction(() => document.getElementById("thread").options.length === 4);
assert.equal(await composer2.locator("#threads-more").isHidden(), true);
assert.equal(mock.threadQueries.at(-1).cursor, 2);
assert.equal(mock.threadQueries.at(-1).settled, false);
assert.equal(await composer2.locator('#thread option[value="existing-4"]').count(), 1, "un hilo completado puede seguir sin estar settled");

await composer2.selectOption("#thread", "existing-1");
await composer2.selectOption("#thread-settled", "settled");
await composer2.waitForSelector('#thread option[value="existing-2"]', { state: "attached" });
assert.equal(await composer2.locator("#thread option").count(), 2);
assert.equal(await composer2.inputValue("#thread"), "");
assert.equal(await composer2.locator("#submit").isDisabled(), true);
assert.equal(mock.threadQueries.at(-1).settled, true);
assert.equal(mock.threadQueries.at(-1).cursor, 0);

await composer2.selectOption("#thread-settled", "all");
await composer2.waitForSelector('#thread option[value="existing-1"]', { state: "attached" });
assert.equal(await composer2.locator('#thread option[value="existing-2"]').count(), 1);
assert.equal(Object.hasOwn(mock.threadQueries.at(-1), "settled"), false);
await composer2.selectOption("#thread-settled", "unsettled");

await composer2.fill("#thread-search", "checkout");
await composer2.waitForFunction(() => !document.getElementById("thread").disabled && document.getElementById("thread").options.length === 3);
assert.equal(mock.threadQueries.at(-1).titleContains, "checkout");
assert.equal(mock.threadQueries.at(-1).projectId, "p1");
assert.equal(mock.threadQueries.at(-1).settled, false);
await composer2.selectOption("#thread", "existing-1");
await composer2.fill("#user-text", "Te paso otra captura del checkout");
await composer2.click("#preview-details summary");
await composer2.waitForFunction(() => document.getElementById("preview").textContent.includes("Te paso otra captura"));
assert.ok(!(await composer2.textContent("#preview")).includes("<instrucciones_del_sistema>"));
await composer2.locator("#existing-fields").screenshot({ path: path.join(root, "test/composer-existing-thread.png") });

// Los errores de listado permiten reintentar y nunca dejan habilitado el envío anterior.
mock.threadListError = "Dispositivo no disponible";
await composer2.click("#threads-refresh");
await composer2.waitForFunction(() => document.getElementById("thread-status").textContent.includes("Dispositivo no disponible"));
assert.equal(await composer2.locator("#submit").isDisabled(), true);
mock.threadListError = null;
await composer2.click("#threads-refresh");
await composer2.waitForFunction(() => !document.getElementById("thread").disabled);
await composer2.selectOption("#thread", "existing-1");

// Un rechazo de T3 conserva la captura y permite corregir el destino.
mock.sendError = "El hilo ya no existe";
await composer2.click("#submit");
await composer2.waitForFunction(() => document.getElementById("status").textContent.includes("El hilo ya no existe"));
assert.equal(await composer2.locator("#submit").isEnabled(), true);
assert.equal(mock.sends.length, 0);
mock.sendError = null;
const uploadsBeforeSend = mock.uploads.length;
await composer2.click("#submit");
await composer2.waitForSelector("#done:not(.hidden)");
assert.equal(await composer2.textContent("#done-title"), "Captura enviada");
assert.equal(mock.sends.length, 1);
assert.equal(mock.sends[0].tool, "t3_thread_send_attachments");
assert.equal(mock.sends[0].threadId, "existing-1");
assert.equal(mock.sends[0].attachments.length, 2);
assert.equal(Object.hasOwn(mock.sends[0], "mode"), false, "T3 decide el modo cuando hay adjuntos");
assert.equal(mock.uploads.length, uploadsBeforeSend + 2);
assert.ok(mock.sends[0].message.startsWith("Te paso otra captura del checkout"));
assert.ok(!mock.sends[0].message.includes("<instrucciones_del_sistema>"));
assert.equal(await composer2.getAttribute("#done-link", "href"), `${base}/thread/existing-1`, "usa el link del listado si el envío no devuelve link");
assert.equal(mock.mcpCalls.filter((n) => n === "t3_thread_launch").length, 1, "no crea otro hilo");
console.log("✓ hilo existente: filtro settled, búsqueda, paginación, reintentos y envío de 2 PNG");
await composer2.close();

// ---------- captura visible ----------
const composer3Opened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
await page.bringToFront();
await startCapture("visible");
const composer3 = await composer3Opened;
await composer3.waitForFunction(() => document.querySelectorAll("#shots img").length === 1);
console.log("✓ captura visible");

await composer3.waitForFunction(() => !document.getElementById("submit").disabled);
await composer3.selectOption("#destination", "existing");
await composer3.waitForFunction(() => !document.getElementById("thread").disabled);
await composer3.fill("#thread-search", "no-existe");
await composer3.waitForFunction(() => document.getElementById("thread-status").textContent.includes("No hay hilos"));
assert.equal(await composer3.locator("#submit").isDisabled(), true);
await composer3.selectOption("#project", "__all__");
await composer3.fill("#thread-search", "Notas");
await composer3.waitForFunction(() => !document.getElementById("thread").disabled);
assert.equal(mock.threadQueries.at(-1).allProjects, true);
await composer3.selectOption("#thread", "scratch-1");
await composer3.selectOption("#destination", "new");
assert.equal(await composer3.locator("#model-section").isVisible(), true);
assert.equal(await composer3.inputValue("#system-prompt"), "Usá pnpm y corré los tests.");
await composer3.selectOption("#destination", "existing");
await composer3.selectOption("#project", "__all__");
await composer3.waitForFunction(() => !document.getElementById("thread").disabled);
await composer3.selectOption("#thread", "scratch-1");
await composer3.locator("#shots input[type=checkbox]").uncheck();
assert.equal(await composer3.locator("#thread-delivery").isVisible(), true);
assert.equal(await composer3.inputValue("#thread-delivery"), "queue");
assert.equal(await composer3.locator("#thread-delivery-attachments").isHidden(), true);
await composer3.fill("#user-text", "Solo el contexto, sin imagen");
const uploadsBeforeText = mock.uploads.length;
await composer3.locator("#user-text").press("Control+Enter");
await composer3.waitForSelector("#done:not(.hidden)");
assert.equal(mock.uploads.length, uploadsBeforeText);
assert.equal(mock.sends[1].tool, "t3_thread_send");
assert.equal(mock.sends[1].threadId, "scratch-1");
assert.equal(mock.sends[1].mode, "queue");
assert.ok(mock.sends[1].clientRequestId);
assert.ok(mock.sends[1].message.startsWith("Solo el contexto, sin imagen"));
console.log("✓ hilo existente: estado vacío, todos los proyectos/Scratch y envío sin imagen con Ctrl+Enter");
await composer3.close();

// ---------- conexión directa y modelos independientes del hilo existente ----------
mock.links = [{ environmentId: "env-linked", label: "VPS", status: "reachable" }];
mock.providersDisabled = true;
const composer4Opened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
await page.bringToFront();
await startCapture("visible");
const composer4 = await composer4Opened;
await composer4.waitForFunction(() => !document.getElementById("project").disabled);
assert.equal(await composer4.locator("#submit").isDisabled(), true, "sin modelos no puede crear hilos");
await composer4.selectOption("#destination", "existing");
await composer4.waitForFunction(() => !document.getElementById("thread").disabled);
await composer4.selectOption("#thread", "existing-1");
assert.equal(await composer4.locator("#submit").isEnabled(), true, "un hilo existente usa su propio modelo");
await composer4.selectOption("#device", "env-mock|env-linked");
await composer4.waitForFunction(() => document.getElementById("thread-status").textContent.includes("conectá esta máquina directamente"));
assert.equal(await composer4.locator("#submit").isDisabled(), true, "no envía adjuntos locales a un entorno vinculado");
await composer4.selectOption("#device", "env-mock|");
await composer4.waitForFunction(() => !document.getElementById("thread").disabled);
assert.equal(await composer4.inputValue("#thread"), "", "cambiar de dispositivo borra el hilo elegido");
assert.equal(await composer4.locator("#submit").isDisabled(), true);

// Una respuesta lenta de una búsqueda anterior no reemplaza el destino actual.
let releaseSlowList, slowListStarted;
const slowListGate = new Promise((resolve) => { releaseSlowList = resolve; });
const slowListObserved = new Promise((resolve) => { slowListStarted = resolve; });
mock.beforeToolCall = async (name, args) => {
  if (name === "t3_thread_list" && args.titleContains === "checkout") {
    slowListStarted();
    await slowListGate;
  }
};
await composer4.fill("#thread-search", "checkout");
await slowListObserved;
await composer4.fill("#thread-search", "Notas");
await composer4.waitForFunction(() => document.querySelector('#thread option[value="scratch-1"]'));
await composer4.selectOption("#thread", "scratch-1");
const slowListResponse = composer4.waitForResponse((r) => {
  const request = r.request();
  const body = request.postDataJSON();
  return body?.params?.name === "t3_thread_list" && body.params.arguments.titleContains === "checkout";
});
releaseSlowList();
await (await slowListResponse).finished();
await composer4.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
assert.equal(await composer4.inputValue("#thread"), "scratch-1");
assert.equal(await composer4.locator("#thread option").count(), 2);

// Doble envío durante una subida y fallo local después de un envío exitoso.
let releaseUpload, uploadStarted;
const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
const uploadObserved = new Promise((resolve) => { uploadStarted = resolve; });
mock.beforeToolCall = async (name) => {
  if (name === "t3_attachment_prepare_upload") {
    uploadStarted();
    await uploadGate;
  }
};
await composer4.evaluate(() => {
  const original = chrome.storage.local.set.bind(chrome.storage.local);
  chrome.storage.local.set = (items) => "prefs" in items ? Promise.reject(new Error("Disco lleno (prueba)")) : original(items);
});
const sendsBeforeDouble = mock.sends.length;
await composer4.click("#submit");
await uploadObserved;
await composer4.evaluate(() => {
  document.getElementById("submit").click();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
});
assert.equal(await composer4.locator("#submit").isDisabled(), true);
releaseUpload();
await composer4.waitForSelector("#done:not(.hidden)");
assert.equal(mock.sends.length, sendsBeforeDouble + 1, "un solo envío aunque se intente dos veces");
assert.equal(await composer4.textContent("#done-title"), "Captura enviada", "fallar al guardar preferencias no revierte el éxito remoto");
await composer4.close();
mock.beforeToolCall = null;
mock.links = [];
mock.providersDisabled = false;
console.log("✓ conexión directa, respuesta antigua descartada, doble envío bloqueado y éxito con fallo local de preferencias");

const composer5Opened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
await page.bringToFront();
await startCapture("visible");
const composer5 = await composer5Opened;
await composer5.waitForFunction(() => !document.getElementById("submit").disabled);
await composer5.selectOption("#destination", "existing");
await composer5.waitForFunction(() => !document.getElementById("thread").disabled);
await composer5.selectOption("#thread", "existing-1");
await composer5.locator("#shots input[type=checkbox]").uncheck();
await composer5.selectOption("#thread-delivery", "steer");
mock.truncateNextSendResponse = true;
const sendsBeforeLostResponse = mock.sends.length;
await composer5.click("#submit");
await composer5.waitForFunction(() => document.getElementById("status").textContent.includes("no se pudo confirmar el envío"));
assert.equal(mock.sends.length, sendsBeforeLostResponse + 1);
assert.equal(mock.sends.at(-1).tool, "t3_thread_send");
assert.equal(mock.sends.at(-1).mode, "steer");
assert.equal(await composer5.locator("#done").isHidden(), true);
assert.ok(await composer5.evaluate(async () => {
  const { getCapture } = await import(chrome.runtime.getURL("lib/db.js"));
  return !!(await getCapture(new URLSearchParams(location.search).get("id")));
}), "conserva la captura cuando no puede confirmar el resultado");
await composer5.close();
console.log("✓ steer sin imágenes y respuesta perdida: conserva la captura con aviso para evitar duplicados");

// Regresión: cambiar de destino no borra el error de conexión ni habilita proyectos viejos.
mock.projectListError = "T3 no pudo cargar los proyectos";
const composer6Opened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
await page.bringToFront();
await startCapture("visible");
const composer6 = await composer6Opened;
await composer6.waitForFunction(() => document.getElementById("status").textContent.includes("T3 no pudo cargar los proyectos"));
for (const destination of ["existing", "new"]) {
  await composer6.selectOption("#destination", destination);
  assert.ok((await composer6.textContent("#status")).includes("T3 no pudo cargar los proyectos"));
  assert.equal(await composer6.locator("#project").isDisabled(), true);
  assert.equal(await composer6.locator("#submit").isDisabled(), true);
}
await composer6.close();
mock.projectListError = null;
console.log("✓ error de carga de dispositivo conservado al cambiar de destino");

// Varias selecciones en un mensaje y una cola mixta que sobrevive al compositor.
const batchOpened = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html") });
await page.bringToFront();
await startCapture("visible");
const batch = await batchOpened;
await batch.waitForFunction(() => !!document.querySelector("#capture-tab").value);
await batch.selectOption("#destination", "existing");
await batch.waitForFunction(() => !document.getElementById("thread").disabled);
await batch.selectOption("#thread", "existing-1");
await batch.locator("#more-captures [data-capture=element]").click();
await page.waitForSelector("t3-capture-overlay", { state: "attached" });
await page.locator("#email").hover();
await page.locator("#email").click();
await batch.waitForSelector("#extra-captures img");
await batch.locator("#more-captures [data-capture=area]").click();
await page.waitForSelector("t3-capture-overlay", { state: "attached" });
await page.mouse.move(35, 40);
await page.mouse.down();
await page.mouse.move(190, 115);
await page.mouse.up();
await batch.waitForFunction(() => document.querySelectorAll("#extra-captures article").length === 2);
await batch.fill("#user-text", "Revisá estos tres recortes juntos");
await batch.click("#preview-details summary");
await batch.waitForFunction(() => document.getElementById("preview").textContent.includes("Captura 3"));
const multi = await batch.textContent("#preview");
assert.match(multi, /Captura 2 · Elemento seleccionado[\s\S]*#email[\s\S]*Captura 3 · Área seleccionada/);
assert.match(multi, /captura-4-crop.png/);
await batch.click("#queue-add");
assert.equal(await batch.locator("#submit").isDisabled(), true, "una entrada vacía no se envía");
await batch.locator("#queued-messages textarea").fill("Después, revisá la navegación sin imágenes");
await batch.click("#queue-add");
await batch.locator("#queued-messages textarea").last().fill("Por último, revisá esta vista");
await batch.locator("#queued-messages [data-capture=visible]").last().click();
await batch.waitForSelector("#queued-messages img");

const priorCount = mock.sends.length;
mock.runState.set("existing-1", "running");
await batch.click("#submit");
await batch.waitForFunction(() => document.getElementById("queue-progress").textContent.includes("Esperando"));
assert.equal(mock.sends.length, priorCount, "un adjunto espera antes de entrar en un turno activo");
assert.ok(await sw.evaluate(() => chrome.alarms.get("t3-capture-queues")), "el background puede despertar sin el compositor");
const batchUrl = batch.url();
await batch.close();
const advance = () => sw.evaluate(() => globalThis.__t3capture.runQueues());

mock.runState.set("existing-1", "completed");
mock.beforeToolCall = (name) => {
  if (name === "t3_thread_send_attachments") mock.runState.set("existing-1", "running");
};
await advance();
const sent = mock.sends.slice(priorCount);
assert.equal(sent.length, 2, "el segundo adjunto espera mientras T3 procesa el primer turno");
assert.equal(sent[0].tool, "t3_thread_send_attachments");
assert.deepEqual(sent[0].attachments.map(({ name }) => name), ["captura-1-full.png", "captura-2-crop.png", "captura-3-full.png", "captura-4-crop.png"]);
assert.equal(sent[0].message, multi);
assert.equal(sent[1].message, "Después, revisá la navegación sin imágenes");
assert.equal(sent[1].mode, "queue");

mock.runState.set("existing-1", "completed");
mock.beforeToolCall = null;
mock.truncateNextSendResponse = true;
await advance();
await advance();
assert.equal(mock.sends.length, priorCount + 3, "una respuesta perdida sin clave de idempotencia pausa la cola sin reenvío automático");
assert.match(mock.sends.at(-1).message, /^Por último, revisá esta vista/);
assert.equal(mock.sends.at(-1).attachments.length, 1);
assert.ok(mock.sends.slice(priorCount).every((send) => send.threadId === "existing-1"));

const popup = await context.newPage();
await popup.goto(extUrl("popup/popup.html"));
await popup.locator("#t3-queues summary").click();
const reopened = context.waitForEvent("page", { predicate: (p) => p.url() === batchUrl });
await popup.locator("#t3-queue-list button").click();
const delivery = await reopened;
await delivery.waitForSelector("#queue-confirm:not(.hidden)");
assert.match(await delivery.textContent("#queue-progress"), /2 de 3 entregados a T3/);
await delivery.click("#queue-confirm");
await delivery.waitForFunction(() => document.getElementById("queue-progress").textContent.includes("3 de 3"));
assert.equal(mock.sends.length, priorCount + 3);
await delivery.close();
console.log("✓ capturas agrupadas, cola mixta persistente y recuperación de un acuse perdido sin duplicar mensajes");

await testFocusedWork({ context, extUrl, mock, page, startCapture, advance });

await sw.evaluate(() => chrome.storage.local.remove("servers"));
await testTicketDestinations({ context, extUrl, startCapture, page });

// ---------- T3 real (opcional) ----------
if (liveCode) {
  await sw.evaluate(() => chrome.storage.local.set({ servers: [] }));
  const opts = await context.newPage();
  await opts.goto(extUrl("options/options.html"));
  await opts.fill("#pair-input", liveCode);
  await opts.fill("#origin-input", "http://127.0.0.1:3773");
  await opts.click("#pair-submit");
  await opts.waitForSelector("#pair-status.success", { timeout: 20_000 });
  console.log("✓ T3 real:", await opts.textContent("#pair-status"));
  await opts.waitForSelector(".server .state.ok", { timeout: 15_000 });

  const composerLive = context.waitForEvent("page", { predicate: (p) => p.url().includes("composer.html"), timeout: 20_000 });
  await page.bringToFront();
  await startCapture("visible");
  const live = await composerLive;
  await live.waitForFunction(() => !document.getElementById("submit").disabled, null, { timeout: 30_000 });
  const projects = await live.locator("#project option").count();
  const models = await live.locator("#model option").count();
  assert.ok(models > 0);
  console.log(`✓ T3 real: compositor con ${projects} proyectos y ${models} modelos (sin crear hilo)`);
  await live.close();
}

assert.deepEqual(errors, [], `errores en páginas de la extensión: ${errors.join("\n")}`);
await context.close();
closeMock();
fs.rmSync(userDataDir, { recursive: true, force: true });
console.log("\nOK");
