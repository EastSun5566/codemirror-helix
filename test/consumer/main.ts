import CodeMirror from "codemirror";
import { EditorView } from "@codemirror/view";
import { loadHelix, helix as cm5Helix } from "codemirror-helix-cm5";
import { helix as cm6Helix } from "@eastsun5566/codemirror-helix-cm6";
import "codemirror-helix-cm5/style.css";

async function start() {
  const runtime = await loadHelix();
  const editor = CodeMirror(document.querySelector<HTMLElement>("#cm5")!);
  const controller = cm5Helix(editor, {
    runtime,
    config: { "editor.default-yank-register": '"' },
    commands: [{ name: "log", keys: "Ctrl-l", run: ({ mode }) => console.log(mode) }],
    externalCommands: { ":write": (_context, [path]) => console.log(path) },
  });
  console.log(controller.snapshot());
  new EditorView({
    parent: document.querySelector<HTMLElement>("#cm6")!,
    extensions: cm6Helix({ runtime }),
  });
}
void start();
