import CodeMirror from "codemirror";
import { EditorView } from "@codemirror/view";
import { loadHelix, helix as cm5Helix } from "codemirror-helix-cm5/wasm";
import { helix as cm6Helix } from "@eastsun5566/codemirror-helix-cm6";
import "codemirror-helix-cm5/style.css";

async function start() {
  const runtime = await loadHelix();
  const editor = CodeMirror(document.querySelector<HTMLElement>("#cm5")!);
  cm5Helix(editor, { runtime });
  new EditorView({
    parent: document.querySelector<HTMLElement>("#cm6")!,
    extensions: cm6Helix({ runtime }),
  });
}
void start();
