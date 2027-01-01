# Helix WASM preview

CM5 and CM6 share one WebAssembly module, with a separate Helix session for each
editor. The build uses Helix `25.07.1` (`a05c151b`). Its patches supply
browser-compatible filesystem stubs and a monotonic clock for native Helix
history. The Rust source includes adaptations of upstream commands under MPL-2.0.
The WASM lockfile retains the native Helix versions of the editing dependencies,
including the regex and Unicode segmentation libraries.

```sh
pnpm install
rustup target add wasm32-unknown-unknown
pnpm run build:wasm
pnpm --filter helix-wasm-preview run dev
```

Try `2wd`, `wdp`, or `wdu` in either editor. The preview includes the motions,
selection, edits, history, search and text objects covered by the parity suite.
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
[external command](../../packages/codemirror-helix-core/src/types.ts) with the same name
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
Syntax selection requires a Helix Tree-sitter grammar. The default build has no
bundled grammar. Browser input, themes, UI and clipboard access use CodeMirror
and browser APIs.

## Compare with native hx

Install `expect`, Chrome, and Firefox. Build native Helix from the same pinned
commit. The test-only probe reads all selections, mode and register values after
real keys are sent over a PTY. The smoke test also drives an unmodified binary.

```sh
sh experiments/helix-wasm/build-native.sh
WASM_DIR="$PWD/experiments/helix-wasm"
CI=1 \
  HELIX_RUNTIME="$WASM_DIR/target/native/runtime" \
  HELIX_PARITY_HX="$WASM_DIR/target/native/target/debug/hx" \
  HELIX_SMOKE_HX="$WASM_DIR/target/native-hx" \
  pnpm run test:wasm
```

With `hx 25.07.1` on PATH, `pnpm run test:wasm` can also run using observable
terminal results. The native probe adds exact range, primary index and register
comparison.

## Syntax preview

With Zig and the WASI Rust target installed, the optional build links the JSON,
JavaScript, TypeScript and TSX grammars pinned by `hx 25.07.1`. Both editors
support `Alt-o`, `Alt-i`, `Alt-n`, `Alt-p` and grammar-backed text objects.
CI and the WASM alpha release workflow use this build.

```sh
rustup target add wasm32-wasip1
export HELIX_WASM_SYNTAX=1
pnpm run build:wasm
sh experiments/helix-wasm/build-native.sh
```

Open the demo with `?language=tsx` to try expanding a JSX expression with
`Alt-o`. In either WASM binding, set `config["editor.language"]` to `json`,
`javascript`, `typescript` or `tsx`. Run the native parity command above with
`HELIX_WASM_SYNTAX=1` to include syntax cases.
