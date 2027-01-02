import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, lineNumbers } from "@codemirror/view";
import { solarizedLight } from "@ddietr/codemirror-themes/solarized-light";
import { tokyoNight } from "@ddietr/codemirror-themes/tokyo-night";
import {
  getHelix,
  helix,
  loadHelix,
  type HelixRuntime,
} from "@eastsun5566/codemirror-helix-cm6";
import type { SlTabPanel } from "@shoelace-style/shoelace";
import type { SlTabGroup } from "@shoelace-style/shoelace";

import { Picker } from "./components/picker";
import { Debug } from "./components/debug";

// @ts-ignore
import fileNames from "folder:../..?names";
import { SlTab } from "@shoelace-style/shoelace";

const filePickerOptions = fileNames.map((value: string) => ({ value }));

window.customElements.define("hx-picker", Picker);
window.customElements.define("hx-debug", Debug);

let runtime: HelixRuntime;

let currentTheme =
  localStorage.getItem("cm-hx-theme") ??
  (window.matchMedia("(prefers-color-scheme: dark)").matches ? "one-dark" : "default");

const debugEl = document.querySelector("hx-debug")!;
let tabGroup: SlTabGroup;

function initShoelace() {
  document.querySelector("#editor")!.outerHTML =
    `<sl-tab-group activation="manual"></sl-tab-group>`;

  tabGroup = document.querySelector("sl-tab-group")!;

  tabGroup.addEventListener("sl-tab-show", (e) => {
    const old = state.active;
    const panels = [...tabGroup.querySelectorAll("sl-tab-panel")];
    const changed = panels.length > 1;

    if (changed) {
      state.active = panels.indexOf(
        tabGroup.querySelector(`sl-tab-panel[name="${(e as any).detail.name}"]`)!,
      );
    }

    const view = state.editors.get(state.tabs[state.active])!.view;

    updateDebug(debugEl, view);
    setTimeout(() => view.focus());

    (window as any).view = view;

    if (changed) {
      const previous = getHelix(state.editors.get(state.tabs[old])!.view)!;
      const helix = getHelix(view)!;
      helix.applyGlobalSnapshot(previous.snapshot(true));
      helix.resetMode();
    }

    const callback = state.callback;
    state.callback = () => {};

    callback();
  });
}

const debugPlugin = EditorView.updateListener.of(({ view }) =>
  updateDebug(debugEl, view),
);

const state = {
  editors: new Map<string, { view: EditorView; panel: SlTabPanel; tab: SlTab }>(),
  tabs: [] as string[],
  set(file: string, view: EditorView, panel: SlTabPanel, tab: SlTab) {
    state.tabs.push(file);
    state.editors.set(file, { view, panel, tab });
  },
  active: 0,
  callback: () => {},
};

if (import.meta.env.DEV) {
  Object.defineProperty(window, "state", {
    get() {
      return state;
    },
  });
}

const themes: Record<string, Extension> = {
  default: syntaxHighlighting(defaultHighlightStyle),
  "one-dark": oneDark,
  "solarized-light": solarizedLight,
  "tokyo-night": tokyoNight,
};

const isDark = (theme: string) => ["one-dark", "tokyo-night"].includes(theme);

if (!Object.hasOwn(themes, currentTheme)) {
  currentTheme = "default";
}

{
  if (isDark(currentTheme)) {
    document.documentElement.style.colorScheme = "dark";
  }

  const loaded = Promise.all([
    loadHelix().then((loaded) => {
      runtime = loaded;
    }),
    import("./shoelace").then(() => initShoelace()),
    // @ts-ignore
    import("folder:../.."),
  ]);

  if (import.meta.env.DEV) {
    main("packages/codemirror-helix-cm6/src/index.ts").catch((error) => {
      console.error(error);
    });
  } else {
    const picker = createPicker(undefined, async (file) => {
      await main(file);
    });

    picker.initOptions(filePickerOptions);
  }

  async function main(file: string) {
    await loaded;
    const view = await createViewPanel(file);
    (window as any).view = view;

    view.focus();
    document.body.classList.add("hud-active");
  }
}

async function createViewPanel(file: string) {
  const name = file.split("/").at(-1)!;

  const tab = document.createElement("sl-tab");
  tab.panel = file;
  tab.textContent = name;
  tab.slot = "nav";

  tabGroup.append(tab);

  const tabPanel = document.createElement("sl-tab-panel");
  tabPanel.name = file;
  tabGroup.append(tabPanel);

  const view = await createView(
    file,
    getPersistedFile(file) ?? (await getFiles())[file],
    tabPanel,
  );

  state.set(file, view, tabPanel, tab);

  // seems like we need a tick for `show()` to take effect
  await Promise.resolve();
  tabGroup.show(file);

  return view;
}

async function createView(file: string, doc: string, parent: HTMLElement) {
  debugEl.theme = currentTheme;

  const config = configFromInput();

  return new EditorView({
    doc,
    extensions: [
      helix({
        runtime,
        themes,
        config: {
          ...config,
          theme: currentTheme,
          "editor.language": helixLanguage(file),
        },
        externalCommands: {
          file_picker: () => pickFile(),
          buffer_picker: () => pickBuffer(),
          ":buffer-next": () => showBuffer(1),
          ":buffer-previous": () => showBuffer(-1),
          ":buffer-close": (_context, names) => closeBuffers(names),
          ":theme": (_context, [name]) => changeTheme(name),
          ":write": ({ adapter }) => setPersistedFile(file, adapter.getDocument()),
          ":reset": () => resetStorage(),
        },
      }),
      config?.["playground.line-wrap"] ? EditorView.lineWrapping : [],
      debugPlugin,
      await chooseSyntax(file),
      lineNumbers(),
    ],
    parent,
    root: document,
  });
}

function activeView() {
  return state.editors.get(state.tabs[state.active])!.view;
}

function pickBuffer() {
  const picker = createPicker(activeView(), (value) => tabGroup.show(value));
  picker.initOptions(
    state.tabs.map((value, i) => ({
      value,
      label: `${i === state.active ? "⁎" : " "} ${value}`,
    })),
  );
}

function pickFile() {
  const picker = createPicker(activeView(), (value) => {
    if (state.editors.has(value)) {
      tabGroup.show(value);
    } else {
      createViewPanel(value).catch((error) => console.error(error));
    }
  });
  picker.initOptions(filePickerOptions);
}

function showBuffer(step: number) {
  const { length } = state.tabs;
  tabGroup.show(state.tabs[(state.active + step + length) % length]);
}

function closeBuffers(buffers: readonly string[]) {
  const nonexistent = buffers.filter((name) => !state.tabs.includes(name));

  const nonexistentError = nonexistent?.length
    ? `cannot close non-existent buffers: ${nonexistent.join(", ")}`
    : undefined;
  const error = new Error(nonexistentError ?? "Unable to close last buffer");

  if (state.editors.size <= 1) {
    throw error;
  }

  const toClose = buffers.length
    ? buffers.flatMap((name) => {
        const index = state.tabs.indexOf(name);
        return index >= 0 ? [[index, state.tabs[index]] as const] : [];
      })
    : [[state.active, state.tabs[state.active]] as const];

  toClose.sort(([indexA], [indexB]) => (indexA < indexB ? -1 : indexA > indexB ? 1 : 0));

  let closeError = false;

  if (toClose.length >= state.editors.size) {
    closeError = true;

    toClose.length = state.editors.size - 1;
  }

  if (toClose.length === 0) {
    throw error;
  }

  let next = -1;

  const toCloseSet = new Set(toClose.map(([index]) => index));

  {
    for (let i = 0; i < state.tabs.length; i++) {
      if (toCloseSet.has(i)) {
        continue;
      }

      if (i > state.active) {
        if (next === -1) {
          next = i;
        }

        break;
      } else {
        next = i;
      }
    }
  }

  const nextFile = state.tabs[next];

  const callback = () => {
    for (const [, file] of toClose) {
      const editor = state.editors.get(file)!;
      state.editors.delete(file);

      state.tabs.splice(state.tabs.indexOf(file), 1);

      editor.panel.remove();
      editor.tab.remove();

      editor.view.destroy();
    }

    state.active = state.tabs.indexOf(nextFile);
  };

  if (next !== state.active) {
    state.callback = callback;
    tabGroup.show(state.tabs[next]);
  } else {
    callback();
  }

  if (closeError) {
    throw error;
  }
}

function changeTheme(name?: string) {
  if (!name || !getHelix(activeView())!.changeTheme(name)) {
    throw new Error(`Choose a theme: ${Object.keys(themes).join(", ")}`);
  }
  localStorage.setItem("cm-hx-theme", name);
  debugEl.theme = name;
  const reload = isDark(name) !== isDark(currentTheme);
  currentTheme = name;
  if (reload) {
    window.location.reload();
  }
}

function resetStorage() {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("cm-hx-")) {
      localStorage.removeItem(key);
    }
  }
  window.location.reload();
}

/** The language of the Tree-sitter grammar for a file, if the WASM build includes one. */
function helixLanguage(file: string) {
  return { json: "json", js: "javascript", mjs: "javascript", ts: "typescript" }[
    file.split(".").at(-1)!
  ];
}

function getPersistedFile(file: string) {
  return localStorage.getItem(`cm-hx-doc/${file}`);
}

function setPersistedFile(file: string, contents: string) {
  localStorage.setItem(`cm-hx-doc/${file}`, contents);
}

function createPicker(view: EditorView | undefined, onSelect: (value: string) => void) {
  const picker = document.createElement("hx-picker");

  document.body.append(picker);

  picker.focus();

  picker.addEventListener(
    "picker-cancel",
    () => {
      view?.focus();
      picker.remove();
    },
    { once: true },
  );

  picker.addEventListener(
    "picker-select",
    (e) => {
      picker.remove();

      onSelect(e.value);
    },
    { once: true },
  );

  return picker;
}

async function getFiles(): Promise<Record<string, string>> {
  // @ts-ignore
  const mod = await import("folder:../..");
  return mod.default;
}

const optionsEl = document.querySelector("#options")! as HTMLElement;

{
  const currentConfig = configFromStorage();

  if (currentConfig != null) {
    for (const [key, value] of Object.entries(currentConfig)) {
      const el = optionsEl.querySelector(`[name="${key}"]`);

      if (!el) {
        continue;
      }

      if (el instanceof HTMLSelectElement || el instanceof HTMLInputElement) {
        if (el.type === "checkbox") {
          el.checked = value as boolean;
        } else {
          el.value = value as string;
        }
      }
    }
  }

  function onChange() {
    const config = configFromInput();
    if (config) {
      localStorage.setItem("cm-hx-config", JSON.stringify(config));
      window.location.reload();
    }
  }

  for (const control of optionsEl.querySelectorAll("[data-option]")) {
    if (control instanceof HTMLSelectElement) {
      control.onchange = onChange;
    } else if (control instanceof HTMLInputElement) {
      control.oninput = onChange;
    }
  }
}

function configFromInput() {
  const config: Record<string, string | boolean> = {};
  const controls = optionsEl.querySelectorAll("[data-option]");

  for (const control of controls) {
    if (control instanceof HTMLSelectElement) {
      config[control.name] = ([...control.children] as HTMLOptionElement[]).find(
        (opt) => opt.selected,
      )!.value;
    } else if (control instanceof HTMLInputElement) {
      if (!control.validity.valid) {
        return null;
      }

      config[control.name] =
        control.type === "checkbox" ? control.checked : control.value;
    }
  }

  return config;
}

function configFromStorage() {
  const config = localStorage.getItem("cm-hx-config");

  return config && JSON.parse(config);
}

function updateDebug(el: Debug, view: EditorView) {
  el.registers = getHelix(view)?.snapshot(true).registers ?? {};
  el.selection = view.state.selection;
}

async function chooseSyntax(file: string) {
  const ext = file.split(".").at(-1);

  switch (ext) {
    case "ts": {
      return import("@codemirror/lang-javascript").then(({ javascript }) => [
        javascript({ typescript: true }),
      ]);
    }
    case "html": {
      return import("@codemirror/lang-html").then(({ html }) => [html()]);
    }
    case "md": {
      return import("@codemirror/lang-markdown").then(({ markdown }) => [markdown()]);
    }
    case "css": {
      return import("@codemirror/lang-css").then(({ css }) => [css()]);
    }
    case "yml": {
      return import("@codemirror/lang-yaml").then(({ yaml }) => [yaml()]);
    }
    case "json": {
      return import("@codemirror/lang-json").then(({ json }) => [json()]);
    }
  }

  return [];
}
