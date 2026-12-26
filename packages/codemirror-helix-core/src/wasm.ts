import type {
  HelixChange,
  HelixEditorAdapter,
  HelixEngine,
  HelixEngineOptions,
  HelixMode,
  HelixExternalCommand,
  HelixHostCommand,
  HelixPromptRequest,
  HelixSelection,
  HelixSnapshot,
} from "./types.js";
import { browserWasi } from "./wasm-wasi.js";

declare const runtimeBrand: unique symbol;

export interface HelixRuntime {
  readonly [runtimeBrand]: true;
}

export interface LoadHelixOptions {
  /** Supply bytes when hosting the asset outside the npm package. */
  source?: BufferSource | WebAssembly.Module;
}

type Request = (payload: object) => unknown;
const runtimes = new WeakMap<HelixRuntime, Request>();
let defaultRuntime: Promise<HelixRuntime> | undefined;

async function instantiate(source?: LoadHelixOptions["source"]): Promise<HelixRuntime> {
  if (!source) {
    const response = await fetch(new URL("./helix.wasm", import.meta.url));
    if (!response.ok) {
      throw new Error(`Could not load Helix WASM (HTTP ${response.status})`);
    }
    source = await response.arrayBuffer();
  }

  const module =
    source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
  const wasi = WebAssembly.Module.imports(module).some(
    ({ module }) => module === "wasi_snapshot_preview1",
  )
    ? browserWasi()
    : undefined;
  const instance = await WebAssembly.instantiate(module, {
    helix_host: { helix_monotonic_millis: () => performance.now() },
    ...(wasi && { wasi_snapshot_preview1: wasi.imports }),
  });
  wasi?.initialize(instance);
  const wasm = instance.exports as {
    memory: WebAssembly.Memory;
    input_buffer(length: number): number;
    run_request(): number;
    output_length(): number;
  };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const runtime = Object.freeze({}) as HelixRuntime;
  runtimes.set(runtime, (payload) => {
    const bytes = encoder.encode(JSON.stringify(payload));
    const input = wasm.input_buffer(bytes.length);
    new Uint8Array(wasm.memory.buffer, input, bytes.length).set(bytes);
    const output = wasm.run_request();
    const { value, error } = JSON.parse(
      decoder.decode(new Uint8Array(wasm.memory.buffer, output, wasm.output_length())),
    ) as { value?: unknown; error?: string };
    if (error !== undefined) {
      throw new Error(error);
    }
    return value;
  });
  return runtime;
}

export function loadHelix(options: LoadHelixOptions = {}): Promise<HelixRuntime> {
  if (options.source) {
    return instantiate(options.source);
  }
  return (defaultRuntime ??= instantiate().catch((error: unknown) => {
    defaultRuntime = undefined;
    throw error;
  }));
}

export interface HelixWindow {
  height: number;
  /** Document offsets where the visible rows start. */
  rows: number[];
  /** Whether the editor cannot scroll further down. */
  atEnd?: boolean;
  /** The first visible column. */
  left?: number;
}

export interface WasmEditorAdapter extends HelixEditorAdapter {
  getViewport?(): { columns: number; tabWidth: number; wrap: boolean };
  /** Measure the visible rows, or only the first one unless `everyRow` is set. */
  getWindow?(everyRow: boolean): HelixWindow | undefined;
  showJumpLabels?(labels: readonly { at: number; label: string }[]): () => void;
  /** Put the row starting at `top` and the column `left` at the edges of the view. */
  scrollWindow?(target: { top?: number; left?: number }): void;
  /** `run` returns whether Helix itself defines the command. */
  openCommandPanel?(run: HelixCommandLine): void;
  /** Find a command that `externalCommands` does not define. */
  getExternalCommand?(name: string): HelixExternalCommand | undefined;
  applyTransaction?(
    changes: readonly HelixChange[],
    selections: readonly HelixSelection[],
    mainIndex: number,
    mode: HelixMode,
    registers: Readonly<Record<string, string[]>> | undefined,
    /** Where hx draws the primary cursor, if the editor should reveal it. */
    cursor: number | undefined,
  ): void;
}

type PromptPhase = "update" | "submit" | "cancel";

/** Runs the text typed after `:`, or previews it with "update". */
export type HelixCommandLine = (phase: PromptPhase, text: string) => boolean;

export interface WasmHelixEngine extends HelixEngine {
  /** `typed` marks changes that the user entered, which `.` repeats. */
  syncChanges(batches: readonly (readonly HelixChange[])[], typed?: boolean): void;
  syncSelection(): void;
  resync(): void;
  runCommand(command: string): boolean;
  /** Paste text as a terminal does, in any mode. */
  paste(text: string): void;
  /** Apply the scroll margins after the user edited the text without a key binding. */
  reveal(): void;
}

interface Selections {
  selections: HelixSelection[];
  mainIndex: number;
}

type HostEffect =
  | { type: "readClipboard"; token: number }
  | { type: "writeClipboard"; text: string }
  | { type: "jumpLabels"; labels: { at: number; label: string }[] }
  | {
      type: "prompt";
      kind:
        | "search"
        | "backward-search"
        | "selection-search"
        | "split-selection"
        | "keep-selections"
        | "remove-selections"
        | "global-search";
    }
  | { type: "command"; name: HelixHostCommand; count: number; args: string[] };

interface Reply {
  mode: HelixMode;
  selection: Selections;
  cursor?: number;
  awaitingKey: "goto" | "view" | "space" | "window" | "jump" | "target" | null;
  action: {
    handled: boolean;
    changes: HelixChange[];
    message?: string;
    registersChanged?: boolean;
    effect?: HostEffect;
    scroll?: { top?: number; left?: number };
  };
}

interface SessionState {
  mode: HelixMode;
  selection: Selections;
  registers: Record<string, string[]>;
}

/** The typable command that does the same as a key, for hosts that only define that. */
const typableCommands: Partial<Record<HelixHostCommand, string>> = {
  goto_next_buffer: ":buffer-next",
  goto_previous_buffer: ":buffer-previous",
};

const visibleRequests = new Set([
  "key",
  "paste",
  "prompt",
  "commandLine",
  "clipboard",
  "reveal",
]);

function sameSelection(a: Selections, b: Selections) {
  return (
    a.mainIndex === b.mainIndex &&
    a.selections.length === b.selections.length &&
    a.selections.every(
      (range, i) =>
        range.anchor === b.selections[i].anchor && range.head === b.selections[i].head,
    )
  );
}

export function normalizeHelixKey(event: KeyboardEvent) {
  const key = event.key === " " ? "Space" : event.key === "Esc" ? "Escape" : event.key;
  return [
    ...(event.ctrlKey ? ["Ctrl"] : []),
    ...(event.altKey ? ["Alt"] : []),
    ...(event.metaKey ? ["Meta"] : []),
    ...(event.shiftKey && key.length > 1 ? ["Shift"] : []),
    key,
  ].join("-");
}

/** @internal Measure the text rows of a vertically scrolled CodeMirror view. */
export function measureHelixWindow(
  bounds: {
    top: number;
    bottom: number;
    textTop: number;
    textBottom: number;
    lineHeight: number;
  },
  positionAt: (y: number) => number | undefined,
  everyRow = true,
): HelixWindow | undefined {
  const { top, bottom, textTop, textBottom, lineHeight } = bounds;
  if (lineHeight <= 0 || bottom <= top) {
    return;
  }
  const height = Math.max(1, Math.floor((bottom - top + 0.5) / lineHeight));
  const rows: number[] = [];
  for (let i = 0; i < (everyRow ? height : 1); i += 1) {
    const y = Math.max(top, textTop) + i * lineHeight + 0.5;
    if (y >= Math.min(bottom, textBottom)) {
      break;
    }
    const position = positionAt(y);
    if (position !== undefined && rows.at(-1) !== position) {
      rows.push(position);
    }
  }
  return { height, rows };
}

/** @internal Scroll the page for an editor that grows with its content instead. */
export function scrollHelixPage(scroller: Element, y: number) {
  const { documentElement, defaultView } = scroller.ownerDocument;
  const { top, bottom } = scroller.getBoundingClientRect();
  const distance = y - Math.max(0, top);
  const below = Math.max(0, bottom - documentElement.clientHeight);
  const above = Math.min(0, top);
  defaultView?.scrollBy(0, Math.max(above, Math.min(below, distance)));
}

/** @internal Render a label without moving the text or changing its wrapping. */
export function helixJumpLabelElement(doc: Document, label: string) {
  const wrapper = doc.createElement("span");
  wrapper.className = "cm-helix-jump-label";
  wrapper.setAttribute("aria-hidden", "true");
  const text = doc.createElement("span");
  text.textContent = label;
  wrapper.append(text);
  return wrapper;
}

/** Connect an editor transaction adapter to a private Rust session. */
export function createWasmEngine(
  runtime: HelixRuntime,
  adapter: WasmEditorAdapter,
  options: HelixEngineOptions = {},
): WasmHelixEngine {
  const send = runtimes.get(runtime);
  if (!send) {
    throw new Error("Use a runtime returned by loadHelix()");
  }
  const global = options.globalInit ?? options.init;
  let search = global?.search ?? "";
  let theme = global?.theme;
  let mode = options.init?.mode ?? "normal";
  let destroyed = false;
  let suspended = false;
  let pendingClipboard = 0;
  let awaitingKey: Reply["awaitingKey"] = null;
  let removeJumpLabels: (() => void) | undefined;
  let lastSelection: Selections;
  const getSelection = (): Selections => ({
    selections: adapter.getSelections(),
    mainIndex: adapter.getMainSelectionIndex(),
  });
  let recoverableRegisters = { ...global?.registers };
  if (search && !recoverableRegisters["/"]) {
    recoverableRegisters["/"] = [search];
  }
  const scrolloff = options.config?.["editor.scrolloff"];
  const open = (selection = getSelection(), registers = recoverableRegisters) =>
    send({
      op: "open",
      init: {
        text: adapter.getDocument(),
        ...selection,
        mode,
        registers,
        defaultRegister: options.config?.["editor.default-yank-register"],
        lineComment: options.config?.["language.line-comment"],
        blockComments: options.config?.["language.block-comment-tokens"],
        language: options.config?.["editor.language"],
        scrolloff:
          scrolloff !== undefined &&
          Number.isSafeInteger(scrolloff) &&
          scrolloff >= 0 &&
          scrolloff <= 0xffff
            ? scrolloff
            : undefined,
        autoPairs: options.config?.["editor.auto-pairs"],
        smartTab: options.config?.["editor.smart-tab.enable"],
      },
    }) as number;
  let id = open(
    options.init?.selections
      ? {
          selections: options.init.selections,
          mainIndex: options.init.mainIndex ?? 0,
        }
      : undefined,
  );

  function state() {
    return send!({ op: "session", id, request: { type: "state" } }) as SessionState;
  }

  function report(error: unknown) {
    options.onStatus?.({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  function request(payload: object) {
    // Reveal the cursor as hx does, except for edits that the host only reports.
    const visible = "type" in payload && visibleRequests.has(String(payload.type));
    const everyRow = awaitingKey === "goto";
    const reply = send!({
      op: "session",
      id,
      request: {
        ...payload,
        ...(visible && {
          viewport: measureViewport(),
          window: adapter.getWindow?.(everyRow),
        }),
      },
    }) as Reply;
    awaitingKey = reply.awaitingKey;
    if (awaitingKey !== "jump") {
      clearJumpLabels();
    }
    return reply;
  }

  function measureViewport() {
    const measured = adapter.getViewport?.();
    if (!measured) {
      return;
    }
    const { tabWidth, wrap } = measured;
    // hx wraps a word that ends at the last column, to leave room for a cursor after
    // it. A browser does not, as if it had one more column.
    const columns = measured.columns + (wrap ? 1 : 0);
    const textWidth = options.config?.["editor.text-width"];
    const cap =
      typeof textWidth === "number" &&
      Number.isFinite(textWidth) &&
      options.config?.["editor.soft-wrap.wrap-at-text-width"] === true;
    return {
      columns: Math.min(32767, Math.max(4, cap ? Math.min(textWidth, columns) : columns)),
      tabWidth: Math.min(256, Math.max(1, tabWidth)),
      wrap,
      wrapAtTextWidth: Boolean(cap && textWidth < columns),
    };
  }

  function clearJumpLabels() {
    removeJumpLabels?.();
    removeJumpLabels = undefined;
  }

  function recover(error: unknown) {
    try {
      const registers = state().registers;
      const previous = id;
      id = open(undefined, registers);
      awaitingKey = null;
      clearJumpLabels();
      send!({ op: "close", id: previous });
      lastSelection = getSelection();
      report(`Helix resynchronized with fresh undo history: ${String(error)}`);
    } catch (recoveryError) {
      send!({ op: "close", id });
      suspended = true;
      report(recoveryError);
    }
  }

  function apply(reply: Reply) {
    const { action, selection } = reply;
    const modeChanged = mode !== reply.mode;
    mode = reply.mode;
    const registers = action.registersChanged ? state().registers : undefined;
    search = registers?.["/"]?.[0] ?? search;
    if (adapter.applyTransaction) {
      adapter.applyTransaction(
        action.changes,
        selection.selections,
        selection.mainIndex,
        mode,
        registers,
        reply.cursor,
      );
    } else {
      adapter.operation(() => {
        if (action.changes.length) {
          adapter.applyChanges(action.changes);
        }
        if (!sameSelection(getSelection(), selection)) {
          adapter.setSelections(selection.selections, selection.mainIndex);
        }
        if (modeChanged) {
          adapter.setMode(mode);
        }
      });
    }
    lastSelection = getSelection();
    if (modeChanged) {
      options.onStatus?.({ type: "mode", mode });
    }
    if (action.message) {
      options.onStatus?.({ type: "message", message: action.message });
    }
    if (action.scroll) {
      adapter.scrollWindow?.(action.scroll);
    }
    if (action.effect) {
      handleEffect(action.effect);
    }
  }

  function externalCommand(name: string) {
    const commands = options.externalCommands ?? {};
    return Object.hasOwn(commands, name)
      ? commands[name]
      : adapter.getExternalCommand?.(name);
  }

  function hostCommand(name: HelixHostCommand) {
    const typable = typableCommands[name];
    const handler = externalCommand(name) ?? (typable && externalCommand(typable));
    if (!handler) {
      report(`${name} is not available in this editor`);
    }
    return handler;
  }

  function runExternal(
    handler: HelixExternalCommand,
    args: readonly string[],
    count = 1,
  ) {
    try {
      const result = handler({ adapter, engine, mode, count, register: '"' }, args);
      if (result instanceof Promise) {
        void result.catch(report);
      }
      return result !== false;
    } catch (error) {
      report(error);
      return true;
    }
  }

  function handleEffect(effect: HostEffect) {
    if (effect.type === "command") {
      const handler = hostCommand(effect.name);
      if (handler) {
        runExternal(handler, effect.args, effect.count);
      }
      return;
    }
    if (effect.type === "jumpLabels") {
      clearJumpLabels();
      removeJumpLabels = adapter.showJumpLabels?.(effect.labels);
      return;
    }
    if (effect.type === "prompt") {
      const labels = {
        search: "search:",
        "backward-search": "search:",
        "selection-search": "select:",
        "split-selection": "split:",
        "keep-selections": "keep:",
        "remove-selections": "remove:",
        "global-search": "global-search:",
      };
      const sendPrompt = (phase: PromptPhase, text: string) => {
        if (!destroyed && !suspended) {
          apply(request({ type: "prompt", phase, text }));
        }
      };
      const kinds = {
        search: "search",
        "backward-search": "search",
        "global-search": "global-search",
      } as const;
      if (effect.kind === "global-search" && !hostCommand("global_search")) {
        sendPrompt("cancel", "");
        return;
      }
      options.onPrompt?.({
        kind:
          effect.kind in kinds
            ? kinds[effect.kind as keyof typeof kinds]
            : "selection-search",
        label: labels[effect.kind],
        initialValue: "",
        onInput: (text) => sendPrompt("update", text),
        onSubmit: (text) => sendPrompt("submit", text),
        onCancel: () => sendPrompt("cancel", ""),
      });
      return;
    }
    if (effect.type === "writeClipboard") {
      void adapter.writeClipboard(effect.text).catch(report);
      return;
    }
    const generation = ++pendingClipboard;
    void adapter
      .readClipboard()
      .then((text) => {
        if (destroyed || suspended || generation !== pendingClipboard) {
          report("Clipboard edit discarded because the editor changed");
          return;
        }
        apply(request({ type: "clipboard", token: effect.token, text }));
      })
      .catch(report);
  }

  function commandLine(phase: PromptPhase, text: string) {
    if (destroyed || suspended) {
      return false;
    }
    const reply = request({ type: "commandLine", phase, text });
    if (!reply.action.handled) {
      return false;
    }
    const { message, ...action } = reply.action;
    apply({ ...reply, action });
    if (message) {
      report(message);
    }
    return true;
  }

  function syncSelection() {
    if (destroyed || suspended) {
      return;
    }
    const selection = getSelection();
    if (!sameSelection(lastSelection, selection)) {
      pendingClipboard += 1;
      try {
        request({ type: "select", ...selection });
        lastSelection = selection;
      } catch (error) {
        recover(error);
      }
    }
  }

  function snapshot(globalOnly = false): HelixSnapshot {
    const current = state();
    return {
      version: 1,
      registers: current.registers,
      search,
      theme,
      ...(!globalOnly && { mode, ...current.selection }),
    };
  }

  function changeTheme(name: string) {
    if (!adapter.changeTheme(name)) {
      return false;
    }
    theme = name;
    return true;
  }

  function syncChanges(batches: readonly (readonly HelixChange[])[], typed = false) {
    if (destroyed || suspended) {
      return;
    }
    const selection = getSelection();
    pendingClipboard += 1;
    try {
      request({ type: "edit", batches, typed, ...selection });
      lastSelection = selection;
    } catch (error) {
      recover(error);
    }
  }

  function handleKey(key: string) {
    if (destroyed || suspended) {
      return false;
    }
    try {
      syncSelection();
      const command =
        !awaitingKey &&
        options.commands?.find(
          (command) =>
            (!command.modes || command.modes.includes(mode)) &&
            (typeof command.keys === "string"
              ? command.keys === key
              : command.keys.includes(key)),
        );
      if (
        command &&
        command.run({
          adapter,
          engine,
          mode,
          count: 1,
          register: options.config?.["editor.default-yank-register"] ?? '"',
        }) !== false
      ) {
        return true;
      }
      if (!awaitingKey && key === ":" && mode !== "insert") {
        // The host opens the prompt, but the key still ends a count or register.
        if (adapter.openCommandPanel) {
          request({ type: "key", key });
          adapter.openCommandPanel(commandLine);
          return true;
        }
        if (options.onPrompt && options.externalCommands) {
          request({ type: "key", key });
          let typed = "";
          const prompt: HelixPromptRequest = {
            kind: "command",
            label: ":",
            initialValue: "",
            onInput(text) {
              typed = text;
              commandLine("update", text);
            },
            onCancel: () => void commandLine("cancel", typed),
            onSubmit(command) {
              if (!commandLine("submit", command) && !engine.runCommand(command)) {
                report("Unknown command");
              }
            },
          };
          options.onPrompt(prompt);
          return true;
        }
      }
      // hx never sees keys such as Cmd-C, which the terminal handles itself.
      if (/(^|-)Meta-/u.test(key)) {
        return false;
      }
      const reply = request({ type: "key", key });
      if (reply.action.handled) {
        if (key === "Escape") {
          pendingClipboard += 1;
        }
        apply(reply);
      }
      return reply.action.handled;
    } catch (error) {
      recover(error);
      return false;
    }
  }

  function paste(text: string) {
    if (destroyed || suspended) {
      return;
    }
    try {
      syncSelection();
      pendingClipboard += 1;
      apply(request({ type: "paste", text }));
    } catch (error) {
      recover(error);
    }
  }

  function reveal() {
    if (destroyed || suspended) {
      return;
    }
    const { scroll } = request({ type: "reveal" }).action;
    if (scroll) {
      adapter.scrollWindow?.(scroll);
    }
  }

  function resetMode() {
    if (destroyed || suspended) {
      return;
    }
    try {
      syncSelection();
      pendingClipboard += 1;
      apply(request({ type: "reset" }));
    } catch (error) {
      recover(error);
    }
  }

  const engine: WasmHelixEngine = {
    getMode: () => mode,
    setMode(next) {
      if (next !== mode) {
        if (next === "normal") {
          resetMode();
        } else {
          handleKey(next === "select" ? "v" : "i");
        }
      }
    },
    resetMode,
    handleKey,
    syncChanges,
    syncSelection,
    resync: () => recover("Unexpected editor transaction"),
    paste,
    reveal,
    snapshot,
    readRegister: (register) => state().registers[register],
    applyGlobalSnapshot(next) {
      request({ type: "registers", registers: next.registers });
      search = next.search;
      if (next.theme) {
        changeTheme(next.theme);
      }
    },
    runCommand(command) {
      const [name, ...args] = command.trim().split(/\s+/u);
      const handler = externalCommand(name);
      return handler ? runExternal(handler, args) : false;
    },
    changeTheme,
    destroy() {
      if (!destroyed) {
        destroyed = true;
        clearJumpLabels();
        send({ op: "close", id });
      }
    },
  };
  const initial = state();
  lastSelection = getSelection();
  // Opening an editor must not scroll the page to it.
  apply({
    mode,
    selection: initial.selection,
    awaitingKey: null,
    action: { handled: true, changes: [] },
  });
  adapter.setMode(mode);
  recoverableRegisters = initial.registers;
  if (theme) {
    changeTheme(theme);
  }
  return engine;
}
