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
  /** The `[keys]` section of an hx config, which the engine adds to the default keys. */
  keys?: Partial<Record<HelixMode, HelixKeyBindings>>;
  "editor.default-yank-register"?: string;
  "editor.language"?: string;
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

/** Commands that only the host can run, by their name in hx. */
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
 * Runs a shell command and returns its output, or throws if it fails.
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
  /** Runs the commands typed after `|`, `Alt-|`, `!`, `Alt-!` and `$`. */
  shell?: HelixShell;
  onStatus?: (event: HelixStatusEvent) => void;
  onPrompt?: (request: HelixPromptRequest) => void;
}

/** What the engine needs from an editor. */
export interface HelixEditorAdapter {
  getDocument(): string;
  getSelections(): HelixSelection[];
  getMainSelectionIndex(): number;
  applyTransaction(
    changes: readonly HelixChange[],
    /** The selections after the changes. */
    selections: readonly HelixSelection[],
    mainIndex: number,
    mode: HelixMode,
    /** Where hx draws the primary cursor, if the editor should reveal it. */
    cursor: number | undefined,
  ): void;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  changeTheme(theme: string): boolean;
  getViewport?(): { columns: number; tabWidth: number; wrap: boolean };
  /** Measure the visible rows, or only the first one unless `everyRow` is set. */
  getWindow?(everyRow: boolean): HelixWindow | undefined;
  /** Put the row starting at `top` and the column `left` at the edges of the view. */
  scrollWindow?(target: { top?: number; left?: number }): void;
  /** Returns how to remove the labels. */
  showJumpLabels?(labels: readonly { at: number; label: string }[]): () => void;
  /** Show which register records a macro. */
  showRecording?(register: string | undefined): void;
  /** Replay a macro once the editor shows the result of the current key. */
  afterKey?(run: () => void): void;
}

/** What is visible of an editor. */
export interface HelixWindow {
  height: number;
  /** Document offsets where the visible rows start. */
  rows: number[];
  /** Whether the editor cannot scroll further down. */
  atEnd?: boolean;
  /** The first visible column. */
  left?: number;
}

export interface HelixEngine {
  getMode(): HelixMode;
  setMode(mode: HelixMode): void;
  resetMode(): void;
  /** Returns whether the key did something. */
  handleKey(key: string): boolean;
  /** Run a command by its name in an hx config, such as `undo`, whatever the keys do. */
  runHelixCommand(name: string): boolean;
  /** Run a command of the host as if it was typed after `:`. */
  runCommand(command: string): boolean;
  /** Paste text as a terminal does, in any mode. */
  paste(text: string): void;
  /** `typed` marks changes that the user entered, which `.` repeats. */
  syncChanges(batches: readonly (readonly HelixChange[])[], typed?: boolean): void;
  syncSelection(): void;
  /** Read the whole text again after changes that are not known. */
  resync(): void;
  /** Apply the scroll margins after the user edited the text without a key binding. */
  reveal(): void;
  snapshot(global?: boolean): HelixSnapshot;
  applyGlobalSnapshot(snapshot: HelixSnapshot): void;
  readRegister(name: string): readonly string[] | undefined;
  changeTheme(theme: string): boolean;
  destroy(): void;
}
