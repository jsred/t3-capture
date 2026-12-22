// Menú propio para todos los <select> de la página. El <select> sigue siendo el
// control (valor, label, foco, disabled y evento change); solo se reemplaza la
// lista que abre el sistema, que no se puede estilar en Firefox ni en Zen.
const GAP = 4;
const MARGIN = 8;
const MAX_HEIGHT = 320;
const OPEN_KEYS = new Set([" ", "Enter", "ArrowDown", "ArrowUp", "F4"]);

const menu = document.createElement("div");
menu.id = "select-menu";
menu.className = "select-menu";
menu.popover = "manual";
menu.tabIndex = -1;
menu.setAttribute("role", "listbox");
document.body.append(menu);

let select = null; // el <select> abierto
let items = []; // [{ option, node }] de las opciones elegibles
let active = null;
let typed = "";
let typedAt = 0;

const contentObserver = new MutationObserver(() => {
  if (select.disabled) close();
  else render(active?.option.value);
});
// También avisa cuando el <select> se oculta o sale del documento.
const sizeObserver = new ResizeObserver(() => {
  if (select?.getClientRects().length) place();
  else close();
});

function setActive(item, scroll = true) {
  active?.node.classList.remove("active");
  active = item ?? null;
  if (!active) return menu.removeAttribute("aria-activedescendant");
  active.node.classList.add("active");
  menu.setAttribute("aria-activedescendant", active.node.id);
  if (scroll) active.node.scrollIntoView({ block: "nearest" });
}

function renderOption(option) {
  const node = document.createElement("div");
  node.id = `select-menu-${option.index}`;
  node.className = "select-option";
  node.textContent = option.label;
  node.setAttribute("role", "option");
  node.setAttribute("aria-selected", String(option.selected));
  if (option.disabled || option.parentElement.disabled) node.setAttribute("aria-disabled", "true");
  else items.push({ option, node });
  return node;
}

function render(activeValue) {
  items = [];
  const nodes = [];
  for (const child of select.children) {
    if (child.hidden) continue;
    if (child.localName === "option") nodes.push(renderOption(child));
    if (child.localName !== "optgroup") continue;
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", child.label);
    const heading = document.createElement("div");
    heading.className = "select-group";
    heading.setAttribute("aria-hidden", "true");
    heading.textContent = child.label;
    group.append(heading, ...[...child.children].filter((option) => !option.hidden).map(renderOption));
    nodes.push(group);
  }
  menu.replaceChildren(...nodes);
  place();
  setActive(items.find((i) => i.option.value === activeValue) ?? items.find((i) => i.option.selected) ?? items[0]);
}

function place() {
  const rect = select.getBoundingClientRect();
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  const below = height - rect.bottom - GAP - MARGIN;
  const above = rect.top - GAP - MARGIN;
  menu.style.minWidth = `${rect.width}px`;
  menu.style.maxWidth = `${Math.min(Math.max(rect.width, 420), width - 2 * MARGIN)}px`;
  menu.style.maxHeight = `${MAX_HEIGHT}px`;
  const up = menu.offsetHeight > below && above > below;
  menu.style.maxHeight = `${Math.max(0, Math.min(MAX_HEIGHT, up ? above : below))}px`;
  menu.style.top = `${up ? rect.top - GAP - menu.offsetHeight : rect.bottom + GAP}px`;
  // Si no entra hacia la derecha, se alinea con el borde derecho del control.
  const fits = rect.left + menu.offsetWidth <= width - MARGIN;
  menu.style.left = `${Math.max(MARGIN, fits ? rect.left : rect.right - menu.offsetWidth)}px`;
}

function open(target) {
  close();
  select = target;
  typed = "";
  const label = [...(select.labels[0]?.childNodes ?? [])].filter((node) => !node.contains(select));
  menu.setAttribute("aria-label", select.ariaLabel || label.map((node) => node.textContent).join(" ").trim());
  select.dataset.open = "";
  menu.showPopover();
  render();
  menu.focus({ preventScroll: true });
  contentObserver.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden", "label"] });
  sizeObserver.observe(select);
}

function close({ refocus = false } = {}) {
  if (!select) return;
  const closed = select;
  select = null;
  contentObserver.disconnect();
  sizeObserver.disconnect();
  delete closed.dataset.open;
  if (refocus) closed.focus({ preventScroll: true });
  menu.hidePopover();
  items = [];
  setActive(null);
}

function commit(item) {
  const target = select;
  const changed = item && !item.option.selected;
  if (changed) target.selectedIndex = item.option.index;
  close({ refocus: true });
  if (!changed) return;
  target.dispatchEvent(new Event("input", { bubbles: true }));
  target.dispatchEvent(new Event("change", { bubbles: true }));
}

function typeahead(char) {
  const now = Date.now();
  typed = now - typedAt > 700 ? char : typed + char;
  typedAt = now;
  // Repetir una letra recorre las opciones que empiezan con ella.
  const repeated = [...typed].every((c) => c === typed[0]);
  const search = (repeated ? typed[0] : typed).toLowerCase();
  const start = items.indexOf(active) + (repeated ? 1 : 0);
  const match = [...items.slice(start), ...items.slice(0, start)].find((i) => i.option.label.trim().toLowerCase().startsWith(search));
  if (match) setActive(match);
}

const isMenuSelect = (node) => node instanceof HTMLSelectElement && !node.multiple && node.size <= 1 && !node.disabled;

// En fase de burbujeo, preventDefault evita que el navegador abra su lista.
document.addEventListener("mousedown", (event) => {
  if (event.button !== 0 || !isMenuSelect(event.target)) return;
  event.preventDefault();
  if (select === event.target) close({ refocus: true });
  else open(event.target);
});

document.addEventListener("keydown", (event) => {
  if (!isMenuSelect(event.target) || !OPEN_KEYS.has(event.key) || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  open(event.target);
});

menu.addEventListener("keydown", (event) => {
  if (!select) return;
  event.stopPropagation();
  const { key } = event;
  const index = items.indexOf(active);
  const page = Math.max(1, Math.floor(menu.clientHeight / (active?.node.offsetHeight || 32)) - 1);
  const move = { ArrowDown: index + 1, ArrowUp: index - 1, PageDown: index + page, PageUp: index - page, Home: 0, End: items.length - 1 }[key];
  if (key === "Tab") return commit(active); // el foco sigue desde el <select>
  if (move !== undefined) setActive(items[Math.max(0, Math.min(items.length - 1, move))]);
  else if (key === "Escape") close({ refocus: true });
  else if (key === "Enter" || (key === " " && (!typed || Date.now() - typedAt > 700))) commit(active);
  else if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) typeahead(key);
  else return;
  event.preventDefault();
});

const itemAt = (event) => items.find((i) => i.node === event.target);
menu.addEventListener("pointermove", (event) => {
  const item = itemAt(event);
  if (item && item !== active) setActive(item, false);
});
// mouseup permite apretar en el <select>, arrastrar y soltar en una opción.
for (const type of ["mouseup", "click"]) {
  menu.addEventListener(type, (event) => {
    const item = itemAt(event);
    if (select && item && event.button === 0) commit(item);
  });
}

menu.addEventListener("blur", () => close());
addEventListener("resize", () => select && place());
document.addEventListener("scroll", (event) => select && event.target !== menu && place(), { capture: true, passive: true });
