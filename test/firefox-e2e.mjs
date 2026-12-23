// Test end-to-end de la versión de Firefox/Zen: instala el .xpi en una
// instancia headless con perfil temporal (vía geckodriver) y recorre el flujo
// contra el T3 simulado de mock-t3.mjs. No toca tu perfil.
//
//   npm run test:firefox
//
// Necesita geckodriver (https://github.com/mozilla/geckodriver/releases) en el
// PATH o en GECKODRIVER, y el navegador en FIREFOX_BIN (por defecto, Zen en
// /Applications).
//
// WebDriver no puede ejecutar scripts en páginas moz-extension://. Por eso
// las extensiones corren en el proceso principal (extensions.webextensions.remote
// = false) y esas páginas se manejan desde el contexto chrome de Marionette.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { startMockT3 } from "./mock-t3.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));
const ADDON_ID = manifest.browser_specific_settings.gecko.id;
const UUID = "5b0e3c1a-7d2f-4c6e-9a8b-1f2e3d4c5b6a";
const EXT = `moz-extension://${UUID}/`;
const binary = process.env.FIREFOX_BIN || "/Applications/Zen.app/Contents/MacOS/zen";
const geckodriver = process.env.GECKODRIVER || "geckodriver";

execFileSync("npm", ["run", "-s", "build:firefox"], { cwd: root, stdio: "inherit" });
const xpi = path.join(root, `dist/t3-capture-firefox-${manifest.version}.xpi`);

const { base, mock, TOKEN, close: closeMock } = await startMockT3();

// ---------- WebDriver mínimo ----------
const port = 4400 + Math.floor(Math.random() * 500);
const driver = spawn(geckodriver, ["--port", String(port)], {
  stdio: "ignore",
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wd(method, url, body) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (json.value?.error) throw new Error(`${json.value.error}: ${json.value.message}`);
  return json.value;
}

for (let i = 0; ; i++) {
  try {
    if ((await wd("GET", "/status")).ready) break;
  } catch {
    if (i > 50) throw new Error(`No arrancó geckodriver (${geckodriver})`);
  }
  await sleep(100);
}

const { sessionId } = await wd("POST", "/session", {
  capabilities: {
    alwaysMatch: {
      browserName: "firefox",
      "moz:firefoxOptions": {
        binary,
        args: process.env.HEADED ? [] : ["-headless"],
        prefs: {
          "xpinstall.signatures.required": false,
          "extensions.webextensions.remote": false,
          "extensions.webextensions.uuids": JSON.stringify({ [ADDON_ID]: UUID }),
        },
      },
    },
  },
});
const S = `/session/${sessionId}`;
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

// Script en una página de la extensión. `fn` recibe (win, doc, ...args) con el
// window de la página (wrappedJSObject). Los objetos se pasan como JSON para
// crearlos dentro de la página.
async function inExtension(prefix, fn, ...args) {
  await wd("POST", `${S}/moz/context`, { context: "chrome" });
  try {
    const result = await wd("POST", `${S}/execute/async`, {
      script: `const done = arguments[arguments.length - 1];
        const [prefix, ...args] = Array.from(arguments).slice(0, -1);
        let win = null;
        for (const w of Services.wm.getEnumerator("navigator:browser"))
          for (const b of w.gBrowser.browsers)
            if (!win && b.currentURI.spec.startsWith(prefix) && b.contentWindow) win = b.contentWindow.wrappedJSObject;
        if (!win) done({ missing: true });
        else Promise.resolve((${fn})(win, win.document, ...args)).then((ok) => done({ ok }), (e) => done({ error: String(e) }));`,
      args: [EXT + prefix, ...args],
    });
    if (result?.error) throw new Error(result.error);
    return result?.missing ? undefined : result?.ok;
  } finally {
    await wd("POST", `${S}/moz/context`, { context: "content" });
  }
}

async function waitInExtension(prefix, fn, label, ...args) {
  for (let i = 0; i < 150; i++) {
    const value = await inExtension(prefix, fn, ...args).catch(() => undefined);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`Timeout esperando: ${label}`);
}

async function closeExtensionWindow(prefix) {
  await wd("POST", `${S}/moz/context`, { context: "chrome" });
  await wd("POST", `${S}/execute/sync`, {
    script: `for (const w of Services.wm.getEnumerator("navigator:browser"))
               if (w.gBrowser.browsers.some((b) => b.currentURI.spec.startsWith(arguments[0]))) w.close();`,
    args: [EXT + prefix],
  });
  await wd("POST", `${S}/moz/context`, { context: "content" });
}

const go = (url) => wd("POST", `${S}/url`, { url });
const find = async (css) => (await wd("POST", `${S}/element`, { using: "css selector", value: css }))[ELEMENT];
const pageScript = (script) => wd("POST", `${S}/execute/sync`, { script, args: [] });
const pointer = (actions) => wd("POST", `${S}/actions`, { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
const keys = (...values) =>
  wd("POST", `${S}/actions`, { actions: [{ type: "key", id: "kb", actions: values.flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]) }] });

const startCapture = (mode, opts = {}) =>
  inExtension(
    "options/",
    async (win, _doc, origin, m, o) => {
      const bg = (await win.browser.runtime.getBackgroundPage()).wrappedJSObject;
      const tab = (await win.browser.tabs.query(win.JSON.parse("{}"))).find((t) => t.url?.startsWith(origin));
      bg.__t3capture.startCapture(bg.JSON.parse(JSON.stringify(tab)), m, bg.JSON.parse(o));
      return tab.id;
    },
    base,
    mode,
    JSON.stringify(opts),
  );

try {
  await wd("POST", `${S}/moz/addon/install`, { path: xpi, temporary: true });
  console.log(`✓ ${path.basename(xpi)} instalado en ${execFileSync(binary, ["--version"]).toString().trim()} (headless, perfil temporal)`);

  // ---------- ajustes ----------
  await waitInExtension("options/", (win) => !!win.browser, "página de ajustes");
  await inExtension(
    "options/",
    (win, _doc, json) => win.browser.storage.local.set(win.JSON.parse(json)),
    JSON.stringify({ servers: [{ id: "env-mock", origin: base, label: "Mac simulada", environmentId: "env-mock", token: TOKEN, expiresAt: Date.now() + 1e9, addedAt: Date.now() }] }),
  );
  await inExtension("options/", (win) => void win.location.reload());
  await waitInExtension("options/", (_win, doc) => !!doc.querySelector(".server .state.ok"), "dispositivo conectado");
  assert.equal(mock.originRejected, 0, "ningún request a /mcp llegó con Origin");
  console.log("✓ ajustes: dispositivo conectado (webRequest quita el Origin hacia /mcp)");

  // ---------- página ----------
  const { handle: pageHandle } = await wd("POST", `${S}/window/new`, { type: "tab" });
  await wd("POST", `${S}/window`, { handle: pageHandle });
  await go(`${base}/tienda`);
  await wd("POST", `${S}/element/${await find("#email")}/value`, { text: "ana@example.com" });
  await wd("POST", `${S}/element/${await find("#pw")}/value`, { text: "supersecreta" });
  await wd("POST", `${S}/element/${await find("[data-testid=buy-button]")}/click`, {});
  await sleep(300);

  // ---------- selector de elemento ----------
  await startCapture("element");
  for (let i = 0; i < 100 && !(await pageScript("return !!document.querySelector('t3-capture-overlay')")); i++) await sleep(100);
  const button = { [ELEMENT]: await find("[data-testid=buy-button]") };
  await pointer([
    { type: "pointerMove", origin: button, x: 0, y: 0 },
    { type: "pointerMove", origin: button, x: 2, y: 1 },
    { type: "pointerDown", button: 0 },
    { type: "pointerUp", button: 0 },
  ]);
  await waitInExtension("composer/", (_win, doc) => !doc.getElementById("submit").disabled, "compositor listo");
  console.log("✓ selector de elemento → compositor abierto");

  assert.equal(await inExtension("composer/", (_w, doc) => doc.querySelectorAll("#shots img").length), 2);
  await inExtension("composer/", (_w, doc) => void (doc.getElementById("preview-details").open = true));
  const prompt = await waitInExtension("composer/", (_w, doc) => doc.getElementById("preview").textContent, "preview");
  for (const needle of ['button[data-testid="buy-button"]', "<BuyButton>", "src/Buy.tsx:12", "Pago falló", "/api/pay", "[oculto]", "/checkout/error"]) {
    assert.ok(prompt.includes(needle), `el mensaje debería incluir ${needle}`);
  }
  console.log("✓ contexto: selector, componentes React (puente al mundo de la página), consola, red, navegación, password oculto");

  await inExtension("composer/", (win, doc) => {
    const set = (selector, value) => {
      const el = doc.querySelector(selector);
      el.value = value;
      el.dispatchEvent(new win.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };
    set("#user-text", "El botón de compra devuelve 500, arreglalo");
    set("#project", "p1");
    set('#model-options select[data-option-id="effort"]', '"xhigh"');
    set("#runtime", "auto-accept-edits");
    doc.getElementById("submit").click();
  });
  await waitInExtension("composer/", (_w, doc) => !doc.getElementById("done").classList.contains("hidden"), "hilo creado");

  assert.equal(mock.originRejected, 0, "ningún request a /mcp llegó con Origin");
  assert.equal(mock.launch.projectId, "p1");
  assert.deepEqual(mock.launch.modelSelection, { instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: [{ id: "effort", value: "xhigh" }] });
  assert.equal(mock.launch.runtimeMode, "auto-accept-edits");
  assert.ok(mock.launch.message.startsWith("El botón de compra devuelve 500"));
  assert.equal(mock.uploads.length, 2);
  for (const u of mock.uploads) assert.ok(u.bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), "PNG");
  console.log(`✓ hilo creado: 2 PNG subidos (recorte ${mock.uploads[0].bytes.readUInt32BE(16)}px), modelo + effort + permisos en t3_thread_launch`);
  await closeExtensionWindow("composer/");

  // ---------- click derecho ----------
  await wd("POST", `${S}/window`, { handle: pageHandle });
  const email = { [ELEMENT]: await find("#email") };
  await pointer([
    { type: "pointerMove", origin: email, x: 0, y: 0 },
    { type: "pointerDown", button: 2 },
    { type: "pointerUp", button: 2 },
  ]);
  await keys(""); // Escape
  await startCapture("element", { fromContextMenu: true });
  const descriptor = await waitInExtension("composer/", (_w, doc) => doc.getElementById("el-descriptor").textContent, "elemento del click derecho");
  assert.equal(descriptor, "#email");
  console.log("✓ click derecho → elemento correcto");
  await waitInExtension("composer/", (_w, doc) => !doc.getElementById("submit").disabled, "compositor listo");
  await inExtension("composer/", (win, doc) => {
    doc.getElementById("destination").value = "existing";
    doc.getElementById("destination").dispatchEvent(new win.Event("change", { bubbles: true }));
  });
  await waitInExtension("composer/", (_w, doc) => !doc.getElementById("thread").disabled, "hilos existentes");
  assert.equal(await inExtension("composer/", (_w, doc) => doc.getElementById("submit").disabled), true);
  await inExtension("composer/", (win, doc) => {
    doc.getElementById("thread").value = "existing-1";
    doc.getElementById("thread").dispatchEvent(new win.Event("change", { bubbles: true }));
    doc.getElementById("user-text").value = "Otra captura para este hilo";
    doc.getElementById("submit").click();
  });
  await waitInExtension("composer/", (_w, doc) => !doc.getElementById("done").classList.contains("hidden"), "captura enviada");
  assert.equal(mock.sends.length, 1);
  assert.equal(mock.sends[0].threadId, "existing-1");
  assert.equal(mock.sends[0].attachments.length, 2);
  assert.ok(mock.sends[0].message.startsWith("Otra captura para este hilo"));
  assert.equal(mock.mcpCalls.filter((n) => n === "t3_thread_launch").length, 1);
  assert.equal(await inExtension("composer/", (_w, doc) => doc.getElementById("done-title").textContent), "Captura enviada");
  assert.equal(await inExtension("composer/", (_w, doc) => doc.getElementById("done-link").href), `${base}/thread/existing-1`);
  console.log("✓ hilo existente: captura y contexto enviados al hilo elegido sin crear otro");
  await closeExtensionWindow("composer/");

  await wd("POST", `${S}/window`, { handle: pageHandle });
  await startCapture("visible");
  await waitInExtension("composer/", (_win, doc) => !doc.getElementById("submit").disabled && !!doc.getElementById("capture-tab").value, "compositor listo para agregar una captura");
  await inExtension("composer/", (win, doc) => {
    const destination = doc.getElementById("destination");
    destination.value = "existing";
    destination.dispatchEvent(new win.Event("change", { bubbles: true }));
    doc.querySelector("#more-captures [data-capture=visible]").click();
  });
  await waitInExtension("composer/", (_win, doc) => !!doc.querySelector("#extra-captures img") && !doc.getElementById("thread").disabled, "captura agregada al mismo compositor");
  const prepared = await inExtension("composer/", (win, doc) => {
    const thread = doc.getElementById("thread");
    thread.value = "existing-1";
    thread.dispatchEvent(new win.Event("change", { bubbles: true }));
    doc.getElementById("queue-add").click();
    const text = doc.querySelector("#queued-messages textarea");
    text.value = "Después, revisá los eventos";
    text.dispatchEvent(new win.Event("input", win.JSON.parse('{"bubbles":true}')));
    const submit = doc.getElementById("submit");
    if (submit.disabled) return doc.getElementById("queue-draft-status").textContent || doc.getElementById("status").textContent || "botón deshabilitado";
    submit.click();
    return "listo";
  });
  assert.equal(prepared, "listo");
  const progress = await waitInExtension("composer/", (_win, doc) => {
    const status = doc.getElementById("status");
    const progress = doc.getElementById("queue-progress").textContent;
    if (!status.closest("footer").classList.contains("hidden") && status.classList.contains("error")) return status.textContent;
    return progress.includes("2 de 2") || !doc.getElementById("queue-retry").classList.contains("hidden") ? progress : "";
  }, "cola entregada desde el background");
  assert.match(progress, /2 de 2/, `MCP ${mock.mcpCalls.slice(-12).join(", ")} | Origin rechazado ${mock.originRejected}`);
  assert.equal(mock.originRejected, 0, "el background también quita el Origin al usar MCP");
  assert.equal(mock.sends.length, 3);
  assert.equal(mock.sends[1].attachments.length, 2);
  assert.match(mock.sends[1].message, /Captura 1[\s\S]*Captura 2/);
  assert.equal(mock.sends[2].message, "Después, revisá los eventos");
  assert.equal(mock.sends[2].mode, "queue");
  await closeExtensionWindow("composer/");
  console.log("✓ Firefox reúne dos capturas y entrega la cola desde el background");

  await inExtension("options/", async (win) => {
    const url = win.browser.runtime.getURL("popup/popup.html");
    await win.browser.tabs.create(win.JSON.parse(JSON.stringify({ url })));
  });
  await waitInExtension("popup/", (win, doc) => win.browser && doc.readyState === "complete", "popup");
  await inExtension("popup/", (_win, doc) => doc.getElementById("focused-work").click());
  await waitInExtension("composer/", (_win, doc) => !doc.getElementById("thread").disabled, "hilos en Focused Work");
  await inExtension("composer/", (win, doc) => {
    const thread = doc.getElementById("thread");
    thread.value = "existing-1";
    thread.dispatchEvent(new win.Event("change"));
    doc.getElementById("submit").click();
  });
  await waitInExtension("composer/", (_win, doc) => doc.body.classList.contains("focus-active"), "Focused Work iniciado");
  await inExtension("composer/", (_win, doc) => doc.getElementById("queue-pause").click());
  await wd("POST", `${S}/window`, { handle: pageHandle });
  await startCapture("visible");
  await waitInExtension("composer/", (_win, doc) => !!doc.querySelector("#extra-captures img"), "captura en Focused Work");
  const previewState = await inExtension("composer/", (_win, doc) => {
    doc.getElementById("preview-tab").click();
    return {
      threadButton: doc.getElementById("focus-link").tagName,
      selected: doc.getElementById("preview-tab").getAttribute("aria-selected"),
      image: doc.getElementById("preview").textContent.includes("captura-1-full.png"),
      count: doc.getElementById("message-images").textContent,
    };
  });
  assert.deepEqual(previewState, { threadButton: "BUTTON", selected: "true", image: true, count: "1 imagen adjunta" });
  await inExtension("composer/", (_win, doc) => doc.getElementById("submit").click());
  await waitInExtension("composer/", (_win, doc) => doc.getElementById("queue-progress").textContent.includes("0 de 1"), "primer mensaje en pausa");
  assert.equal(await inExtension("composer/", (_win, doc) => doc.getElementById("write-tab").getAttribute("aria-selected")), "true");
  await inExtension("composer/", (win, doc) => {
    const text = doc.getElementById("user-text");
    text.value = "Primero el texto";
    text.dispatchEvent(new win.Event("input"));
    doc.getElementById("submit").click();
  });
  await waitInExtension("composer/", (_win, doc) => doc.getElementById("queue-progress").textContent.includes("0 de 2"), "segundo mensaje en pausa");
  assert.equal(mock.sends.length, 3);
  await inExtension("composer/", (_win, doc) => doc.querySelector("#queue-items li:first-child .edit-message").click());
  await waitInExtension("composer/", (_win, doc) => doc.getElementById("queue-dialog").open, "editar captura sin instrucciones");
  await inExtension("composer/", (win, doc) => {
    const text = doc.querySelector("#queue-dialog textarea");
    text.value = "Revisá esta captura";
    text.dispatchEvent(new win.Event("input"));
    doc.querySelector("#queue-dialog [value=confirm]").click();
  });
  await waitInExtension("composer/", (_win, doc) => doc.querySelector("#queue-items .queue-summary").textContent === "Revisá esta captura", "mensaje editado");
  await inExtension("composer/", (_win, doc) => doc.querySelector("#queue-items li:last-child .move-up").click());
  await waitInExtension("composer/", (_win, doc) => doc.querySelector("#queue-items .queue-summary").textContent === "Primero el texto", "orden actualizado");
  await inExtension("composer/", (_win, doc) => doc.getElementById("queue-pause").click());
  await waitInExtension("composer/", (_win, doc) => doc.getElementById("queue-progress").textContent.includes("2 de 2"), "segundo envío");
  assert.equal(mock.sends.length, 5);
  assert.equal(mock.sends[3].message, "Primero el texto");
  assert.equal(mock.sends[3].mode, "queue");
  assert.equal(mock.sends[4].attachments.length, 1);
  assert.match(mock.sends[4].message, /^Revisá esta captura[\s\S]*captura-1-full.png/);
  assert.ok(mock.sends.slice(3).every((send) => send.threadId === "existing-1"));
  await closeExtensionWindow("composer/");
  console.log("✓ Firefox permite pausar, ordenar y reanudar capturas y texto en Focused Work");

  // Los hosts de los proveedores no son configurables en la extensión.
  // El mock reemplaza fetch en el compositor temporal, no en el .xpi.
  await inExtension("options/", async (win) => {
    await win.browser.storage.local.remove("servers");
    await win.browser.storage.local.set(win.JSON.parse('{"trelloConnection":{"apiKey":"test","token":"test"}}'));
  });
  await wd("POST", `${S}/window`, { handle: pageHandle });
  await startCapture("visible");
  await waitInExtension("composer/", (_win, doc) => !!doc.querySelector("#shots img"), "captura para Trello");
  await inExtension("composer/", (win, doc) => {
    const originalFetch = win.fetch.bind(win);
    Cu.exportFunction((input, options) => {
      const url = new URL(input);
      if (url.hostname !== "api.trello.com") return originalFetch(input, options);
      let body;
      if (url.pathname === "/1/members/me/boards") body = [{ id: "board", name: "Producto" }];
      if (url.pathname === "/1/boards/board/lists") body = [{ id: "list", name: "Por hacer" }];
      if (url.pathname === "/1/cards") body = { id: "card", shortUrl: "https://trello.com/c/firefox-test" };
      if (url.pathname === "/1/cards/card/attachments") body = { id: "attachment" };
      return win.Promise.resolve(new win.Response(JSON.stringify(body)));
    }, win, { defineAs: "fetch" });
    const destination = doc.getElementById("destination");
    destination.value = "trello";
    destination.dispatchEvent(new win.Event("change", { bubbles: true }));
  });
  await waitInExtension("composer/", (_win, doc) => !doc.getElementById("trello-board").disabled, "tablero de Trello");
  await inExtension("composer/", (win, doc) => {
    const board = doc.getElementById("trello-board");
    board.value = "board";
    board.dispatchEvent(new win.Event("change", { bubbles: true }));
  });
  await waitInExtension("composer/", (_win, doc) => !doc.getElementById("trello-list").disabled, "lista de Trello");
  await inExtension("composer/", (win, doc) => {
    const list = doc.getElementById("trello-list");
    list.value = "list";
    list.dispatchEvent(new win.Event("change", { bubbles: true }));
    doc.getElementById("submit").click();
  });
  await waitInExtension("composer/", (_win, doc) => !doc.getElementById("done").classList.contains("hidden"), "ticket de Trello");
  assert.equal(await inExtension("composer/", (_win, doc) => doc.getElementById("done-link").href), "https://trello.com/c/firefox-test");
  assert.equal(await inExtension("composer/", (_win, doc) => doc.getElementById("done-warning").classList.contains("hidden")), true);
  await closeExtensionWindow("composer/");
  console.log("✓ Firefox crea una tarjeta simulada con adjunto sin conectar T3");

  console.log("\nOK");
} finally {
  await wd("DELETE", S).catch(() => {});
  driver.kill();
  closeMock();
}
