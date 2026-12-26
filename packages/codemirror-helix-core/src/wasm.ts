import type {
  HelixChange,
  HelixEditorAdapter,
  HelixEngine,
  HelixEngineOptions,
  HelixMode,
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

export interface WasmEditorAdapter extends HelixEditorAdapter {
  getViewport?(): { columns: number; tabWidth: number; wrap: boolean };
  getWindow?(): { height: number; rows: number[] } | undefined;
  showJumpLabels?(labels: readonly { at: number; label: string }[]): () => void;
  openCommandPanel?(): void;
  applyTransaction?(
    changes: readonly HelixChange[],
    selections: readonly HelixSelection[],
    mainIndex: number,
    mode: HelixMode,
    registers?: Readonly<Record<string, string[]>>,
  ): void;
}

export interface WasmHelixEngine extends HelixEngine {
  syncChanges(batches: readonly (readonly HelixChange[])[]): void;
  syncSelection(): void;
  resync(): void;
  runCommand(command: string): boolean;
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
        | "remove-selections";
    };

interface Reply {
  mode: HelixMode;
  selection: Selections;
  awaitingKey: "goto" | "jump" | "target" | null;
  action: {
    handled: boolean;
    changes: HelixChange[];
    message?: string;
    registersChanged?: boolean;
    effect?: HostEffect;
  };
}

interface SessionState {
  mode: HelixMode;
  selection: Selections;
  registers: Record<string, string[]>;
}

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
) {
  const { top, bottom, textTop, textBottom, lineHeight } = bounds;
  if (lineHeight <= 0 || bottom <= top) {
    return;
  }
  const height = Math.max(1, Math.floor((bottom - top + 0.5) / lineHeight));
  const rows: number[] = [];
  for (let i = 0; i < height; i += 1) {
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
        language: options.config?.["editor.language"],
        scrolloff:
          scrolloff !== undefined &&
          Number.isSafeInteger(scrolloff) &&
          scrolloff >= 0 &&
          scrolloff <= 0xffff
            ? scrolloff
            : undefined,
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
    const reply = send!({ op: "session", id, request: payload }) as Reply;
    awaitingKey = reply.awaitingKey;
    if (awaitingKey !== "jump") {
      clearJumpLabels();
    }
    return reply;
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
    if (action.effect) {
      handleEffect(action.effect);
    }
  }

  function handleEffect(effect: HostEffect) {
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
      };
      const sendPrompt = (phase: "update" | "submit" | "cancel", text: string) => {
        if (!destroyed && !suspended) {
          apply(request({ type: "prompt", phase, text }));
        }
      };
      options.onPrompt?.({
        kind:
          effect.kind === "search" || effect.kind === "backward-search"
            ? "search"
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

  function syncChanges(batches: readonly (readonly HelixChange[])[]) {
    if (destroyed || suspended) {
      return;
    }
    const selection = getSelection();
    pendingClipboard += 1;
    try {
      request({ type: "edit", batches, ...selection });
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
        if (adapter.openCommandPanel) {
          adapter.openCommandPanel();
          return true;
        }
        if (options.onPrompt && options.externalCommands) {
          const prompt: HelixPromptRequest = {
            kind: "command",
            label: ":",
            initialValue: "",
            onInput() {},
            onCancel() {},
            onSubmit(command) {
              if (!engine.runCommand(command)) {
                report("Unknown command");
              }
            },
          };
          options.onPrompt(prompt);
          return true;
        }
      }
      const measured = ["j", "k", "ArrowUp", "ArrowDown"].includes(key)
        ? adapter.getViewport?.()
        : undefined;
      const textWidth = options.config?.["editor.text-width"];
      const cap =
        typeof textWidth === "number" &&
        Number.isFinite(textWidth) &&
        options.config?.["editor.soft-wrap.wrap-at-text-width"] === true;
      const viewport = measured && {
        columns: Math.min(
          32767,
          Math.max(4, cap ? Math.min(textWidth, measured.columns) : measured.columns),
        ),
        tabWidth: Math.min(256, Math.max(1, measured.tabWidth)),
        wrap: measured.wrap,
        wrapAtTextWidth: Boolean(cap && textWidth < measured.columns),
      };
      const window =
        awaitingKey === "goto" && ["t", "c", "b", "w"].includes(key)
          ? adapter.getWindow?.()
          : undefined;
      const reply = request({ type: "key", key, viewport, window });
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
      const handler = Object.hasOwn(options.externalCommands ?? {}, name)
        ? options.externalCommands?.[name]
        : undefined;
      if (!handler) {
        return false;
      }
      try {
        const result = handler({ adapter, engine, mode, count: 1, register: '"' }, args);
        if (result instanceof Promise) {
          void result.catch(report);
        }
        return result !== false;
      } catch (error) {
        report(error);
        return true;
      }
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
