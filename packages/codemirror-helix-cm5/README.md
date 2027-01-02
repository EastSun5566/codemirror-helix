# CodeMirror Helix for CodeMirror 5

The editing of [Helix](https://helix-editor.com) in CodeMirror 5. It runs the Rust code of
Helix itself, as WebAssembly.

```sh
npm install codemirror@5 codemirror-helix-cm5@alpha
```

```ts
import CodeMirror from "codemirror";
import "codemirror/lib/codemirror.css";
import "codemirror-helix-cm5/style.css";
import { helix, loadHelix } from "codemirror-helix-cm5";

// Load it once, and share it between editors.
const runtime = await loadHelix();

const editor = CodeMirror(document.body, { value: "Hello, Helix!" });
const controller = helix(editor, {
  runtime,
  config: {
    "editor.language": "typescript",
    "editor.cursor-shape.insert": "bar", // "block" by default, as in hx
    keys: { insert: { j: { k: "normal_mode" } } },
  },
  externalCommands: {
    file_picker: () => showFilePicker(), // Space f
    ":write": (_context, [path]) => save(path), // :write and :w
    ":buffer-next": ({ count }) => switchTab(count), // :buffer-next, :bn and gn
  },
});
```

An external command that throws shows its error in the status line.

| Option                     | What it does                                             |
| -------------------------- | -------------------------------------------------------- |
| `runtime`                  | The result of `loadHelix()`                              |
| `config`                   | The options of hx, and custom `keys`                     |
| `externalCommands`         | Runs what needs your app: files, tabs, a language server |
| `commands`                 | Binds keys to JavaScript functions                       |
| `shell`                    | Runs the commands of `\|`, `!` and `:pipe`               |
| `themes`                   | Other names for the themes of CodeMirror                 |
| `init`, `globalInit`       | Restores a snapshot, or only what editors share          |
| `onStatus`, `onModeChange` | Get mode changes, messages and errors                    |

The controller has `getMode()`, `resetMode()`, `readRegister(name)`, `changeTheme(name)`,
`snapshot()`, `applyGlobalSnapshot(snapshot)` and `destroy()`, which removes Helix from the
editor.

The [core package](https://github.com/EastSun5566/codemirror-helix/blob/master/packages/codemirror-helix-core/README.md#behavior)
describes the behavior and its limits. It is the same for
[CodeMirror 6](https://www.npmjs.com/package/@eastsun5566/codemirror-helix-cm6).

## Upgrade from 0.1

Version 0.1 had an engine in TypeScript. Now load the one of Helix first:

```diff
-import { helix } from "codemirror-helix-cm5";
+import { helix, loadHelix } from "codemirror-helix-cm5";

-helix(editor);
+helix(editor, { runtime: await loadHelix() });
```

- Keys do what they do in hx 25.07.1, also where version 0.1 differed.
- Snapshots no longer contain the undo history.
- The `adapter` of a command only reads the editor. Change the text with `editor` itself, or
  run a command of hx with `engine.runHelixCommand("undo")`.

## License

MPL-2.0. This package began as an adapter for
[Roberto Vidal's `codemirror-helix`](https://gitlab.com/_rvidal/codemirror-helix).
