# codemirror-helix-cm5

CodeMirror 5 adapter for
[`codemirror-helix`](https://gitlab.com/_rvidal/codemirror-helix).

```ts
import CodeMirror from "codemirror";
import "codemirror/lib/codemirror.css";
import "codemirror-helix-cm5/style.css";
import { helix } from "codemirror-helix-cm5";

const editor = CodeMirror(document.querySelector("#editor")!, {
  value: "Hello, Helix!",
});

const controller = helix(editor, {
  config: { "editor.default-yank-register": '"' },
  commands: [],
  externalCommands: {},
});

controller.snapshot();
controller.readRegister('"');
controller.changeTheme("default");
controller.resetMode();
controller.destroy();
```

Requires CodeMirror `>=5.65.0 <6`. Import both CSS files shown above. See the
[CM5 parity notes](https://github.com/EastSun5566/codemirror-helix/blob/master/packages/codemirror-helix-cm5/PARITY.md)
for the syntax-tree limitation.

## WASM preview

```ts
import { helix, loadHelix } from "codemirror-helix-cm5/wasm";

const runtime = await loadHelix();
const controller = helix(editor, { runtime });
```

Commands that need more than one editor, such as `Space f` or `gd`, call the function in
`externalCommands` with their hx name:

```ts
helix(editor, {
  runtime,
  externalCommands: {
    file_picker: () => showFilePicker(),
    goto_next_buffer: ({ count }) => switchTab(count),
    global_search: (_context, [query]) => searchProject(query),
  },
  // For `|`, `Alt-|`, `!`, `Alt-!`, `$` and `:pipe`. Throw if the command fails.
  shell: (command, input) => runOnServer(command, input),
});
```

Commands typed after `:` that Helix does not run itself, such as `:write`, call the function
with that name: `write: (_context, [path]) => save(path)`.

Preview sessions restore compatible snapshot state and start fresh undo history.
See the [preview parity notes](./PARITY.md#wasm-preview) for supported behavior.
