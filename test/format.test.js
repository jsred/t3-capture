import { test } from "node:test";
import assert from "node:assert/strict";
import { autoTitle, buildCaptureMessage, buildPrompt, buildTicketDescription, summarize } from "../extension/lib/format.js";
import { resolveSystemPrompt } from "../extension/lib/store.js";

const now = 1_800_000_000_000;
const capture = {
  mode: "visible",
  capturedAt: now,
  page: { url: "https://app.test/x", title: "App", viewport: { width: 800, height: 600, dpr: 2 } },
  interactions: Array.from({ length: 100 }, (_, i) => ({ t: now - (100 - i) * 100, type: "click", target: `#b${i}`, text: `B|${i}` })),
  console: [
    ...Array.from({ length: 60 }, (_, i) => ({ t: now - 9000 + i, level: "log", message: `log ${i}` })),
    { t: now - 5000, level: "error", message: "kaboom" },
  ],
  network: [
    { t: now - 3000, method: "GET", url: "https://app.test/ok", status: 200, ok: true, ms: 10 },
    { t: now - 2000, method: "POST", url: "https://app.test/fail", status: 503, ok: false, ms: 30 },
  ],
};

test("respeta los límites y prioriza errores", () => {
  const p = buildPrompt(capture, { userText: "Arreglá esto", maxEvents: 10, maxConsole: 5, maxNetwork: 1 });
  assert.match(p, /Interacciones recientes \(10 de 100/);
  assert.match(p, /#b99/);
  assert.doesNotMatch(p, /#b10`/);
  assert.match(p, /B\\\|99/, "escapa | en tablas");
  assert.match(p, /ERROR: kaboom/, "conserva errores al recortar la consola");
  assert.match(p, /\*\*503\*\*/, "conserva requests fallidos al recortar");
  assert.doesNotMatch(p, /app\.test\/ok/);
});

test("las secciones se pueden desactivar", () => {
  const p = buildPrompt(capture, { includeInteractions: false, includeConsole: false, includeNetwork: false });
  assert.doesNotMatch(p, /Interacciones|Consola|### Red/);
  assert.match(p, /Sin instrucciones adicionales/);
});

test("conserva la referencia de cada selección al truncar un mensaje con varias capturas", () => {
  const manyLogs = Array.from({ length: 110 }, () => ({ t: now, level: "log", message: "x".repeat(1200) }));
  const message = buildCaptureMessage([
    { capture: { ...capture, console: manyLogs }, options: { maxConsole: 110, screenshotNames: ["primera.png"] } },
    { capture: { ...capture, mode: "area" }, options: { screenshotNames: ["segunda.png"] } },
  ], { userText: "Revisá las dos" });
  assert.ok(message.length < 120_000);
  assert.match(message, /^Revisá las dos/);
  assert.match(message, /Captura 1[\s\S]+primera\.png[\s\S]+Captura 2[\s\S]+segunda\.png/);
});

test("un ticket sin descripción incluye el contexto elegido y respeta los límites en cero", () => {
  const ticket = buildTicketDescription(capture, { systemPrompt: "Corré los tests", maxEvents: 0, maxConsole: 0, maxNetwork: 0 });
  assert.equal(ticket.description, "");
  assert.equal(ticket.markdown, ticket.context);
  assert.match(ticket.markdown, /https:\/\/app\.test\/x/);
  assert.doesNotMatch(ticket.markdown, /Sin instrucciones|Corré los tests|Interacciones|Consola|### Red/);
});

test("título automático y resumen", () => {
  assert.equal(autoTitle(capture, "\n  primera línea\nsegunda"), "primera línea");
  assert.equal(autoTitle(capture, ""), "Captura visible: App");
  assert.deepEqual(summarize(capture), { interactions: 100, console: 61, consoleErrors: 1, network: 2, failedRequests: 1 });
});

test("no rompe bloques de código con ``` en el HTML", () => {
  const p = buildPrompt({ ...capture, mode: "element", element: { tag: "pre", selector: "pre", xpath: "/pre", outerHTML: "<pre>```js\nx\n```</pre>" } }, {});
  assert.match(p, /````html\n<pre>```js/);
});

test("instrucciones del sistema al principio del mensaje", () => {
  const p = buildPrompt(capture, { systemPrompt: "  Respondé en español.\nCorré los tests.  ", userText: "Arreglá esto" });
  assert.ok(p.startsWith("<instrucciones_del_sistema>\nRespondé en español.\nCorré los tests.\n</instrucciones_del_sistema>\n\nArreglá esto"));
  assert.doesNotMatch(buildPrompt(capture, { systemPrompt: "   ", userText: "x" }), /instrucciones_del_sistema/);
});

test("la instrucción del proyecto reemplaza a la default", () => {
  const sp = { default: "General", projects: { p1: { prompt: "Del proyecto" }, p2: { prompt: "  " } } };
  assert.deepEqual(resolveSystemPrompt(sp, "p1"), { text: "Del proyecto", source: "project" });
  assert.deepEqual(resolveSystemPrompt(sp, "p2"), { text: "General", source: "default" });
  assert.deepEqual(resolveSystemPrompt(sp, "__scratch__"), { text: "General", source: "default" });
  assert.deepEqual(resolveSystemPrompt({ default: "", projects: {} }, "p1"), { text: "", source: null });
});
