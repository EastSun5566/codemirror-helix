export type HelixMode = "normal" | "select" | "insert";

export interface HelixSelection {
  anchor: number;
  head: number;
}

export interface HelixChange {
  from: number;
  to: number;
  insert: string;
}

export interface HelixSnapshot {
  version: 1;
  mode?: HelixMode;
  selections?: HelixSelection[];
  mainIndex?: number;
  registers: Record<string, string[]>;
  search: string;
  theme?: string;
  history?: unknown;
}

/**
 * A command in an hx config: the name of a static command such as `move_line_down`, a command
 * line such as `:write`, or the keys of a macro such as `@x<A-d>`.
 */
export type HelixKeyCommand = string;

/** Keys as an hx config names them, such as `C-s`, `ret` or `A-minus`. */
export interface HelixKeyBindings {
  [key: string]: HelixKeyCommand | readonly HelixKeyCommand[] | HelixKeyBindings;
}

export interface HelixConfig {
  /** The `[keys]` section of an hx config, which the WASM engine adds to the default keys. */
  keys?: Partial<Record<HelixMode, HelixKeyBindings>>;
  "editor.default-yank-register"?: string;
  "editor.language"?: string;
  "editor.line-number"?: "absolute" | "relative";
  "editor.scrolloff"?: number;
  [key: string]: unknown;
}

export type HelixStatusEvent =
  | { type: "mode"; mode: HelixMode }
  | { type: "message"; message: string }
  | { type: "error"; message: string };

/** A command that can be typed after `:`. */
export interface HelixTypableCommand {
  name: string;
  aliases: readonly string[];
  help: string;
}

export interface HelixPromptRequest {
  kind: "command" | "search" | "selection-search" | "global-search" | "shell";
  label: string;
  initialValue: string;
  /** Earlier entries from the newest, which the arrow keys go through. */
  history?: readonly string[];
  /** What a command prompt completes. */
  commands?: readonly HelixTypableCommand[];
  /** The text that `Ctrl-r` inserts. */
  readRegister?(name: string): string | undefined;
  /** `recalled` marks a value from the history. */
  onInput(value: string, recalled?: boolean): void;
  onSubmit(value: string): void;
  onCancel(): void;
}

export interface HelixCommandContext {
  readonly adapter: HelixEditorAdapter;
  readonly mode: HelixMode;
  readonly count: number;
  readonly register: string;
  readonly engine: HelixEngine;
}

export interface HelixCommandDefinition {
  name: string;
  keys: string | readonly string[];
  modes?: readonly HelixMode[];
  run(context: HelixCommandContext): boolean | void;
}

export type HelixExternalCommand = (
  context: HelixCommandContext,
  args: readonly string[],
) => boolean | void | Promise<boolean | void>;

/** Commands of the WASM engine that only the host can run, by their name in hx. */
export type HelixHostCommand =
  // Space
  | "file_picker"
  | "file_picker_in_current_directory"
  | "file_picker_in_current_buffer_directory"
  | "file_explorer"
  | "file_explorer_in_current_buffer_directory"
  | "file_explorer_in_current_directory"
  | "buffer_picker"
  | "jumplist_picker"
  | "symbol_picker"
  | "workspace_symbol_picker"
  | "diagnostics_picker"
  | "workspace_diagnostics_picker"
  | "changed_file_picker"
  | "code_action"
  | "last_picker"
  | "global_search"
  | "hover"
  | "signature_help"
  | "rename_symbol"
  | "select_references_to_symbol_under_cursor"
  | "command_palette"
  // g
  | "goto_file"
  | "goto_definition"
  | "goto_declaration"
  | "goto_type_definition"
  | "goto_reference"
  | "goto_implementation"
  | "goto_last_accessed_file"
  | "goto_last_modified_file"
  | "goto_next_buffer"
  | "goto_previous_buffer"
  // [ and ]
  | "goto_next_diag"
  | "goto_prev_diag"
  | "goto_first_diag"
  | "goto_last_diag"
  | "goto_next_change"
  | "goto_prev_change"
  | "goto_first_change"
  | "goto_last_change"
  // Space w and Ctrl-w
  | "rotate_view"
  | "rotate_view_reverse"
  | "hsplit"
  | "vsplit"
  | "transpose_view"
  | "goto_file_hsplit"
  | "goto_file_vsplit"
  | "wclose"
  | "wonly"
  | "jump_view_left"
  | "jump_view_down"
  | "jump_view_up"
  | "jump_view_right"
  | "swap_view_left"
  | "swap_view_down"
  | "swap_view_up"
  | "swap_view_right"
  | "hsplit_new"
  | "vsplit_new"
  // Space G
  | "dap_launch"
  | "dap_restart"
  | "dap_toggle_breakpoint"
  | "dap_continue"
  | "dap_pause"
  | "dap_step_in"
  | "dap_step_out"
  | "dap_next"
  | "dap_variables"
  | "dap_terminate"
  | "dap_edit_condition"
  | "dap_edit_log"
  | "dap_switch_thread"
  | "dap_switch_stack_frame"
  | "dap_enable_exceptions"
  | "dap_disable_exceptions"
  // = and Ctrl-x in Insert mode
  | "format_selections"
  | "completion";

/**
 * Runs a shell command for the WASM engine and returns its output, or throws if it fails.
 * `input` is its standard input, which only `|`, `Alt-|` and `$` have.
 */
export type HelixShell = (
  command: string,
  input: string | undefined,
) => string | Promise<string>;

export interface HelixEngineOptions {
  config?: HelixConfig;
  init?: HelixSnapshot;
  globalInit?: HelixSnapshot;
  commands?: readonly HelixCommandDefinition[];
  externalCommands?: Record<string, HelixExternalCommand>;
  /** Only the WASM engine has the commands that use it. */
  shell?: HelixShell;
  onStatus?: (event: HelixStatusEvent) => void;
  onPrompt?: (request: HelixPromptRequest) => void;
}

export type HelixScrollCommand =
  | "cursor"
  | "line-top"
  | "line-center"
  | "line-bottom"
  | "half-page-up"
  | "half-page-down";

export interface HelixEditorAdapter {
  getDocument(): string;
  getSelections(): HelixSelection[];
  getMainSelectionIndex(): number;
  setSelections(selections: readonly HelixSelection[], mainIndex?: number): void;
  applyChanges(changes: readonly HelixChange[]): void;
  operation<T>(callback: () => T): T;
  setMode(mode: HelixMode): void;
  undo(): boolean;
  redo(): boolean;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  indent(direction: "more" | "less"): boolean;
  toggleComment(): boolean;
  scroll(command: HelixScrollCommand): boolean;
  changeTheme(theme: string): boolean;
  /** Move from an offset to the next CodeMirror character-group boundary. */
  moveByGroup?(offset: number, forward: boolean): number;
  /** Move by visual lines while preserving the editor's native goal column. */
  moveVertically?(
    offset: number,
    amount: number,
    goalColumn?: number,
  ): { offset: number; goalColumn: number };
  getHistory?(): unknown;
  setHistory?(history: unknown): void;
  syntax?: {
    selectParent?(): boolean;
    selectSibling?(direction: "next" | "previous"): boolean;
  };
}

export interface HelixEngine {
  getMode(): HelixMode;
  setMode(mode: HelixMode): void;
  resetMode(): void;
  handleKey(key: string): boolean;
  snapshot(global?: boolean): HelixSnapshot;
  applyGlobalSnapshot(snapshot: HelixSnapshot): void;
  readRegister(name: string): readonly string[] | undefined;
  changeTheme(theme: string): boolean;
  destroy(): void;
}
