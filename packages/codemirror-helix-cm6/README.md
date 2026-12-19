# CodeMirror 6 Helix WASM preview

```ts
import { EditorView } from "@codemirror/view";
import { helix, loadHelix } from "@eastsun5566/codemirror-helix-cm6";

const runtime = await loadHelix();
const view = new EditorView({ parent, extensions: helix({ runtime }) });
```

The runtime can also be passed to the CodeMirror 5 binding. See the
[preview test setup](https://github.com/EastSun5566/codemirror-helix/tree/master/experiments/helix-wasm)
for coverage and current limitations.

The CodeMirror 6 integration builds on
[Roberto Vidal's original binding](https://gitlab.com/_rvidal/codemirror-helix).
