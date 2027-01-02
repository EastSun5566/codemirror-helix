# codemirror-helix-core

What the Helix bindings for [CodeMirror 5](https://www.npmjs.com/package/codemirror-helix-cm5)
and [CodeMirror 6](https://www.npmjs.com/package/@eastsun5566/codemirror-helix-cm6) share: the
engine of Helix as WebAssembly, and the status line with its prompts. Use one of those
packages for an editor.

To connect another editor, write a
[`HelixEditorAdapter`](https://github.com/EastSun5566/codemirror-helix/blob/master/packages/codemirror-helix-core/src/types.ts).
It reads the text and the selections, and applies what the engine answers:

```ts
import { createHelixEngine, loadHelix } from "codemirror-helix-core";

const engine = createHelixEngine(await loadHelix(), adapter);
engine.handleKey("w");
```

The `.wasm` contains MPL-2.0 code from [Helix 25.07.1](https://github.com/helix-editor/helix/tree/a05c151bb6e8e9c65ec390b0ae2afe7a5efd619b).
The [build scripts, Rust source, patches and dependency lockfile](https://github.com/EastSun5566/codemirror-helix/tree/master/engine)
are also available under MPL-2.0. For a particular npm release, use the matching
`wasm-v<version>` Git tag. The licences of the Rust crates
and Tree-sitter grammars that it contains are in `dist/licenses`.

## Behavior

The keys do what they do in hx 25.07.1, with these notes. The comparison with native hx covers
the motions, selections, edits, history, search and text objects.

Try `2xJ` to join two lines or `o` to open an indented line below the selection.
Use `C` to copy a selection onto the next line, `K` or `Alt-K` to keep or remove
selections by regex, and `&` to align them.
Use `Ctrl-d` and `Ctrl-u` to move by half a page, and `zt`, `zz` or `zb` to place the
current row. As in hx, the cursor keeps five rows from the edge (`editor.scrolloff`) and
the view can scroll until the last line is at the top.
Use `I` to insert before the first non-whitespace character, or `A` at line end.
In Insert mode, `Enter` follows Helix indentation and comment continuation.
Brackets and quotes are closed automatically unless `editor.auto-pairs` is `false`, and
`Tab` after text moves past the parent syntax node unless `editor.smart-tab.enable` is
`false`. Pasting in Normal mode inserts the text before the selection.
Use `.` to repeat the last insertion, including the command that started it: `cX`,
`Escape`, `w`, `.` changes the next word too. As in hx, it repeats typed keys but not
pasted text, and `3.` is one step to undo.
`Ctrl-o` and `Ctrl-i` (or `Tab`) go back and forward through the jumplist. As in hx, `gg`,
`ge`, `3G` and searches add to it, `Ctrl-s` saves the current selections, and edits move
the saved ones. It covers one editor and keeps 30 entries.
`:5`, `:g 5` and `:goto 5` go to a line, and preview it while you type. `Escape` returns to
the previous selection, and `Ctrl-o` does so after `Enter`. `Enter` alone repeats the last
command, and `ArrowUp` goes back through the history of any prompt.
These commands run as in hx, with its aliases, flags, quotes and variables such as
`%{cursor_line}`, but without `%sh{…}`:

- text: `:sort`, `:reflow`, `:earlier`, `:later`, `:pipe`, `:pipe-to`, `:insert-output`,
  `:append-output`
- registers: `:yank-join`, `:clear-register`, `:clipboard-yank`, `:clipboard-paste-after`
  and the other clipboard commands
- information: `:character-info`, `:tree-sitter-scopes`, `:tree-sitter-subtree`, `:echo`
- settings: `:indent-style`, `:set-language`, `:set-option`, `:toggle-option`,
  `:get-option`

`:set-language` accepts the languages listed below and `text`. It changes what Helix does,
not the highlighting of CodeMirror. The options are `scrolloff`, `auto-pairs`, `text-width`,
`default-yank-register`, `smart-tab.enable`, `continue-comments`, `indent-heuristic`,
`jump-label-alphabet`, `search.smart-case` and `search.wrap-around`, and change for one
editor only. Their first values come from the configuration, such as
`config["editor.search.smart-case"]`. The text width where lines wrap stays as configured,
and an external `global_search` command decides itself which matches ignore case. Other commands, such as `:write`, call the
external command with that name. `:line-ending` is one of them, because CodeMirror does not
keep line endings in its text.
`Q` records a macro in register `@`, or in the one selected with `"`, until the next `Q`,
and `q` replays it. As in hx, the register holds the keys as text, such as `wd` or
`ihi<esc>`, so `"@p` pastes them and yanked text can be replayed. Keys typed in prompts and
in Insert mode are included, and pasted text is not. `[@]` in the status line shows that a
macro is being recorded.
In Insert mode, `Ctrl-r` and a register insert its text, as one step to undo. As in hx, `.`
does not repeat the register but takes the next key as one.
`Space` opens the hx menu: `y`, `Y`, `p`, `P` and `R` use the system clipboard, and `c`,
`C` and `Alt-c` toggle comments. Commands on files, windows, a language server, a diff or a
debugger, such as `Space f`, `gd`, `]d`, `]g`, `=`, `Ctrl-w v` or `Space G`, call the
[external command](https://github.com/EastSun5566/codemirror-helix/blob/master/packages/codemirror-helix-core/src/types.ts) with the same name
as in hx (`file_picker`, `goto_definition`, `goto_next_buffer`, `vsplit`). Without one
they show an error. In Insert mode, `Ctrl-x` calls `completion`.
`config.keys` changes the keys as [in hx](https://docs.helix-editor.com/25.07/remapping.html),
with the same key names, on top of the default keys:

```js
config: {
  keys: {
    normal: {
      "C-s": ":write", // a command line, for Helix or the external command with that name
      ret: ["open_below", "normal_mode"], // several commands, which are one step to undo
      "A-x": "@x<A-d>", // the keys of a macro
      g: { a: "code_action" }, // added to the `g` menu
    },
    insert: { j: { k: "normal_mode" } },
  },
},
```

Every [static command](https://docs.helix-editor.com/25.07/commands.html) of hx has its name
here, also those without a default key, such as `extend_line_above`. Those on files or a
language server call the external command. `copy_between_registers` copies the text that
Helix last wrote to or read from the clipboard, because browsers only read it
asynchronously. A key or command that does not exist throws an
error when the editor opens. The `commands` option still binds keys to JavaScript functions.
`|`, `Alt-|`, `!`, `Alt-!` and `$` prompt for a shell command, as in hx. A browser has no
shell, so the `shell` option runs it: `shell: (command, input) => output`, which can return
a promise and throws if the command fails. Unlike in hx, a key pressed before the command
ends discards its output.
Syntax selection (`Alt-o`, `Alt-i`, `Alt-n`, `Alt-p`) and the text objects for functions,
classes and parameters need a Tree-sitter grammar. The npm package includes those for JSON,
JavaScript, TypeScript and TSX: set `config["editor.language"]` to `json`, `javascript`,
`typescript` or `tsx`.

The host names a command typed after `:` with the colon, such as `":write"`. hx aliases such
as `:w` then call it too, and the prompt completes it.
