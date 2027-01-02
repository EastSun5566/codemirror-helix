# CodeMirror Helix for CodeMirror 6

The editing of [Helix](https://helix-editor.com) in CodeMirror 6. It runs the Rust code of
Helix itself, as WebAssembly.

```sh
npm install @eastsun5566/codemirror-helix-cm6@alpha
```

```ts
import { EditorView } from "@codemirror/view";
import { getHelix, helix, loadHelix } from "@eastsun5566/codemirror-helix-cm6";

// Load it once, and share it between editors.
const runtime = await loadHelix();

const view = new EditorView({
  parent: document.body,
  extensions: helix({
    runtime,
    config: {
      "editor.language": "typescript",
      "editor.cursor-shape.insert": "bar",
      keys: { insert: { j: { k: "normal_mode" } } },
    },
    externalCommands: {
      file_picker: () => showFilePicker(), // Space f
      ":write": (_context, [path]) => save(path), // :write and :w
      ":buffer-next": ({ count }) => switchTab(count), // :buffer-next, :bn and gn
    },
  }),
});
```

An external command that throws shows its error in the status line.

| Option               | What it does                                                     |
| -------------------- | ---------------------------------------------------------------- |
| `runtime`            | The result of `loadHelix()`                                      |
| `config`             | The options of hx, and custom `keys`                             |
| `externalCommands`   | Runs what needs your app: files, tabs, a language server         |
| `commands`           | Binds keys to JavaScript functions                               |
| `shell`              | Runs the commands of `\|`, `!` and `:pipe`                       |
| `themes`             | Extensions by name for `:theme`; `config.theme` is the first one |
| `init`, `globalInit` | Restores a snapshot, or only what editors share                  |
| `drawSelection`      | `false` if the editor already has that extension                 |
| `onStatus`           | Gets mode changes, messages and errors                           |

`getHelix(view)` controls an editor from outside. To share registers and the theme between
tabs:

```ts
getHelix(next)?.applyGlobalSnapshot(getHelix(previous)!.snapshot(true));
```

It also has `getMode()`, `resetMode()`, `readRegister(name)` and `changeTheme(name)`.

The [core package](https://github.com/EastSun5566/codemirror-helix/blob/master/packages/codemirror-helix-core/README.md#behavior-of-the-wasm-engine)
describes the behavior and its limits. It is the same for
[CodeMirror 5](https://www.npmjs.com/package/codemirror-helix-cm5).

This package began as a fork of
[Roberto Vidal's `codemirror-helix`](https://gitlab.com/_rvidal/codemirror-helix), and is
under the same license, MPL-2.0.
