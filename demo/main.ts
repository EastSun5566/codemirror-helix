import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, lineNumbers } from "@codemirror/view";
import { getHelix, helix as cm6Helix } from "@eastsun5566/codemirror-helix-cm6";
import CodeMirror from "codemirror";
import { helix as cm5Helix, loadHelix } from "codemirror-helix-cm5";
import type { HelixExternalCommand, HelixSnapshot } from "codemirror-helix-core";
import "codemirror/lib/codemirror.css";
import "codemirror/mode/javascript/javascript.js";
import "codemirror/mode/jsx/jsx.js";
import "codemirror/theme/material-darker.css";
import "codemirror-helix-cm5/style.css";
import { samples, type Language } from "./samples";
import "./style.css";

interface Options {
  language: Language;
  theme: "light" | "dark";
  wrap: boolean;
}

interface Editor {
  snapshot(): HelixSnapshot;
  changeTheme(name: string): void;
  focus(): void;
  destroy(): void;
}

const form = document.querySelector<HTMLFormElement>("#options")!;
const language = form.elements.namedItem("language") as HTMLSelectElement;
const theme = form.elements.namedItem("theme") as HTMLSelectElement;
const wrap = form.elements.namedItem("wrap") as HTMLInputElement;
const host = document.querySelector<HTMLElement>("#host")!;
// Both editors share it, and each has a session of its own in it.
const runtime = await loadHelix();

const cm6Languages = {
  typescript: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  javascript: () => javascript(),
  json,
  text: () => [],
};
const cm5Languages = {
  typescript: "text/typescript",
  tsx: "text/typescript-jsx",
  javascript: "text/javascript",
  json: "application/json",
  text: "text/plain",
};

/** What Helix leaves to the page: files, themes and everything else around an editor. */
function externalCommands(editor: string): Record<string, HelixExternalCommand> {
  const show = (text: string) => {
    host.textContent = `${editor}: ${text}`;
  };
  const showSample = (step: number) => {
    const { length } = language.options;
    language.selectedIndex = (language.selectedIndex + step + length) % length;
    open(editor);
  };
  return {
    file_picker: () => {
      show("Space f opens your file picker");
      language.focus();
    },
    global_search: (_context, [query]) => show(`search all files for “${query}”`),
    ":buffer-next": ({ count }) => showSample(count),
    ":buffer-previous": ({ count }) => showSample(-count),
    ":write": ({ adapter }) => show(`save ${adapter.getDocument().length} characters`),
    ":theme": (_context, [name]) => {
      if (name !== "light" && name !== "dark") {
        throw new Error("Choose a theme: light, dark");
      }
      theme.value = name;
      changeTheme();
    },
  };
}

function openCm6(parent: HTMLElement, { language, theme, wrap }: Options): Editor {
  const view = new EditorView({
    parent,
    doc: samples[language],
    extensions: [
      cm6Helix({
        runtime,
        config: { theme, "editor.language": language },
        themes: { light: syntaxHighlighting(defaultHighlightStyle), dark: oneDark },
        externalCommands: externalCommands("CodeMirror 6"),
        onStatus: update,
      }),
      lineNumbers(),
      cm6Languages[language](),
      wrap ? EditorView.lineWrapping : [],
      EditorView.updateListener.of(update),
    ],
  });
  const controller = getHelix(view)!;
  return {
    snapshot: controller.snapshot,
    changeTheme: controller.changeTheme,
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}

function openCm5(parent: HTMLElement, { language, theme, wrap }: Options): Editor {
  const editor = CodeMirror(parent, {
    value: samples[language],
    mode: cm5Languages[language],
    lineNumbers: true,
    lineWrapping: wrap,
  });
  const controller = cm5Helix(editor, {
    runtime,
    config: { "editor.language": language },
    themes: { light: "default", dark: "material-darker" },
    externalCommands: externalCommands("CodeMirror 5"),
    onStatus: update,
  });
  controller.changeTheme(theme);
  editor.on("cursorActivity", update);
  return {
    snapshot: controller.snapshot,
    changeTheme: controller.changeTheme,
    focus: () => editor.focus(),
    destroy() {
      controller.destroy();
      editor.getWrapperElement().remove();
    },
  };
}

const editors = new Map<string, Editor>();

/** Opens the sample in both editors, and gives `focused` the focus. */
function open(focused = "CodeMirror 6") {
  const options: Options = {
    language: language.value as Language,
    theme: theme.value as Options["theme"],
    wrap: wrap.checked,
  };
  for (const editor of editors.values()) {
    editor.destroy();
  }
  editors.clear();
  for (const [name, id, create] of [
    ["CodeMirror 6", "cm6", openCm6],
    ["CodeMirror 5", "cm5", openCm5],
  ] as const) {
    const parent = document.querySelector<HTMLElement>(`#${id} .editor`)!;
    editors.set(name, create(parent, options));
  }
  savePage();
  host.textContent = "";
  editors.get(focused)!.focus();
  update();
}

/** Applies the theme to the page, and keeps the options in its address. */
function savePage() {
  document.documentElement.dataset.theme = theme.value;
  const query = new URLSearchParams({
    language: language.value,
    theme: theme.value,
    ...(wrap.checked && { wrap: "on" }),
  });
  history.replaceState(null, "", `?${query}`);
}

function changeTheme() {
  savePage();
  for (const editor of editors.values()) {
    editor.changeTheme(theme.value);
  }
}

let updating = false;
/** Shows the state of both engines once the current key is done. */
function update() {
  if (updating) {
    return;
  }
  updating = true;
  requestAnimationFrame(() => {
    updating = false;
    [...editors.values()].forEach((editor, i) => {
      const { mode, selections = [], mainIndex, registers } = editor.snapshot();
      const lines = [
        `mode        ${mode}`,
        ...selections.map(
          ({ anchor, head }, i) =>
            `selection   ${anchor} → ${head}${selections.length > 1 && i === mainIndex ? " (primary)" : ""}`,
        ),
        ...Object.entries(registers)
          .filter(([, values]) => values.length)
          .map(([name, values]) => `register ${name}  ${JSON.stringify(values)}`),
      ];
      document.querySelectorAll(".state")[i].textContent = lines.join("\n");
    });
  });
}

const query = new URLSearchParams(location.search);
const dark = matchMedia("(prefers-color-scheme: dark)").matches;
language.value = Object.hasOwn(samples, query.get("language") ?? "")
  ? query.get("language")!
  : "typescript";
theme.value =
  query.get("theme") === "dark" || (!query.has("theme") && dark) ? "dark" : "light";
wrap.checked = query.has("wrap");
open();

form.addEventListener("submit", (event) => event.preventDefault());
form.addEventListener("change", (event) => {
  if (event.target === theme) {
    changeTheme();
  } else {
    open();
  }
});
form.addEventListener("reset", (event) => {
  event.preventDefault();
  open();
});
// Registers can change without the text or the selection.
document.addEventListener("keydown", update, true);
