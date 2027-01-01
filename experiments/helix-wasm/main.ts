import CodeMirror from "codemirror";
import "codemirror/lib/codemirror.css";
import "codemirror-helix-cm5/style.css";
import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import type { HelixConfig } from "codemirror-helix-core";
import { helix as cm5Helix, loadHelix } from "codemirror-helix-cm5/wasm";
import {
  externalCommands,
  helix as cm6Helix,
  readRegister,
} from "@eastsun5566/codemirror-helix-cm6";

const samples = new Map([
  ["json", ['{"key": [1, 2], "other": true}\n', "1"]],
  ["javascript", ["function greet(name) {\n  return `hi ${name}`;\n}\n", "name"]],
  ["typescript", ["type Pair = [Alpha, Beta];\n", "Alpha"]],
  [
    "tsx",
    ['const page = <Card title="Hello"><strong>{value}</strong></Card>;\n', "value"],
  ],
]);

/** What the shell commands of the comparison with native hx do. */
const shellCommands = new Map<string, (input: string) => string>([
  ["echo hi", () => "hi\n"],
  ["printf 'a\\nb'", () => "a\nb"],
  ["printf ''", () => ""],
  ["cat", (input) => input],
  ["tr a-z A-Z", (input) => input.replace(/[a-z]/gu, (ch) => ch.toUpperCase())],
  ["sed s/e/EE/g", (input) => input.replaceAll("e", "EE")],
  [
    "grep o",
    (input) => {
      const lines = input.split("\n").filter((line) => line.includes("o"));
      if (!lines.length) {
        throw new Error("Shell command failed: status 1");
      }
      return lines.map((line) => line + "\n").join("");
    },
  ],
]);
function shell(command: string, input = "") {
  const run = shellCommands.get(command);
  if (!run) {
    throw new Error("Shell command failed: status 1");
  }
  return run(input);
}

async function start() {
  const runtime = await loadHelix();
  const cm5Host = document.querySelector<HTMLElement>("#cm5")!;
  const cm6Host = document.querySelector<HTMLElement>("#cm6")!;
  const cm5 = CodeMirror(cm5Host);
  let controller: ReturnType<typeof cm5Helix> | undefined;
  let cm6: EditorView | undefined;
  /** The commands that the editors passed on to this page. */
  const calls: [name: string, argument: unknown][] = [];
  const record = (name: string) => (argument: unknown) => {
    calls.push([name, argument]);
  };

  function reset(
    text: string,
    cursor: number,
    wrapWidth?: number,
    language?: string,
    scrolloff?: number,
    keys?: HelixConfig["keys"],
  ) {
    controller?.destroy();
    cm5.setSize("", 110);
    cm5.setOption("lineWrapping", wrapWidth !== undefined);
    const config = {
      keys,
      "editor.language": language,
      "editor.scrolloff": scrolloff,
      ...(wrapWidth === undefined
        ? {}
        : {
            "editor.text-width": wrapWidth,
            "editor.soft-wrap.wrap-at-text-width": true,
          }),
    };
    cm5.setValue(text);
    cm5.setCursor(cm5.posFromIndex(cursor), undefined, { scroll: false });
    controller = cm5Helix(cm5, {
      runtime,
      config,
      shell,
      externalCommands: {
        file_picker: ({ count }) => record("file_picker")(count),
        ":buffer-next": ({ count }) => record(":buffer-next")(count),
        global_search: (_context, [query]) => record("global_search")(query),
      },
    });
    cm6?.destroy();
    cm6 = new EditorView({
      doc: text,
      selection: EditorSelection.cursor(cursor),
      parent: cm6Host,
      extensions: [
        cm6Helix({ runtime, config, shell }),
        externalCommands.of({
          file_picker: record("file_picker"),
          ":buffer-next": record(":buffer-next"),
          global_search: record("global_search"),
        }),
        ...(wrapWidth ? [EditorView.lineWrapping] : []),
      ],
    });
  }

  const language = new URLSearchParams(location.search).get("language") ?? "";
  const sample = samples.get(language);
  if (sample) {
    const [text, token] = sample;
    reset(text, text.lastIndexOf(token), undefined, language);
  } else {
    reset("move to     test\n", 5);
  }
  return {
    cm5,
    calls,
    get cm6() {
      return cm6!;
    },
    reset,
    getMode(name: "cm5" | "cm6") {
      if (name === "cm5") {
        return controller?.getMode();
      }
      const status = cm6Host.querySelector(".cm-hx-status-panel span")?.textContent;
      return status === "INS" ? "insert" : status === "SEL" ? "select" : "normal";
    },
    readRegister(name: "cm5" | "cm6", register: string) {
      return name === "cm5"
        ? controller!.readRegister(register)
        : readRegister(cm6!.state, register)?.map((value) => value.toString());
    },
  };
}

const status = document.querySelector<HTMLElement>("#status")!;
void start().then(
  (editors) => {
    Object.assign(window, { helixWasmPoc: editors });
    status.textContent = "Helix WASM ready";
  },
  (error: unknown) => {
    status.textContent = `Could not load Helix WASM: ${String(error)}`;
  },
);
