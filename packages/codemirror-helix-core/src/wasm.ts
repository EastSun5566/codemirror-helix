import type {
  HelixChange,
  HelixCommandDefinition,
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
import { previousGraphemeBreak } from "./text.js";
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
  openCommandPanel?(
    run: HelixCommandLine,
    text: string,
    commands: readonly HelixTypableCommand[],
  ): void;
  /** Run the text typed after `:` in a macro as if the command panel submitted it. */
  submitCommand?(run: HelixCommandLine, text: string): void;
  /** Run the command line of a key, if Helix itself does not define its command. */
  runCommandLine?(line: string): void;
  /** Replay a macro once the editor shows the result of the current key. */
  afterKey?(run: () => void): void;
  /** Show which register records a macro. */
  showRecording?(register: string | undefined): void;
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

type PromptPhase = "update" | "recall" | "submit" | "cancel";

/**
 * Runs the text after `:`, or previews it with "update", or with "recall" if it comes from
 * the history. Pass `typed` if the user typed something else, such as nothing to repeat the
 * last command.
 */
export type HelixCommandLine = (
  phase: PromptPhase,
  text: string,
  typed?: string,
) => boolean;

/** A command typed after `:` that Helix itself runs. */
export interface HelixTypableCommand {
  name: string;
  aliases: readonly string[];
  help: string;
}

export interface WasmHelixEngine extends HelixEngine {
  /** `typed` marks changes that the user entered, which `.` repeats. */
  syncChanges(batches: readonly (readonly HelixChange[])[], typed?: boolean): void;
  syncSelection(): void;
  resync(): void;
  runCommand(command: string): boolean;
  /** Run a command by its name in an hx config, such as `undo`, whatever the keys do. */
  runHelixCommand(name: string): boolean;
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
        | "global-search"
        | "pipe"
        | "pipe-to"
        | "insert-output"
        | "append-output"
        | "keep-pipe";
      history: string[];
    }
  | {
      type: "shell";
      token: number;
      command: string;
      inputs: (string | null)[];
      keepGoing: boolean;
    }
  | { type: "command"; name: HelixHostCommand; count: number; args: string[] }
  | { type: "typed"; line: string }
  | { type: "commandLine" }
  | { type: "replay"; register: string; keys: string[]; count: number; bound: boolean };

/** A macro that is being replayed. */
interface Macro {
  register: string;
  keys: readonly string[];
  next: number;
  repeats: number;
}

/** A prompt that a macro types into, which the user only sees if the macro leaves it open. */
interface MacroPrompt {
  prompt: HelixPromptRequest;
  text: string;
  open(text: string): void;
}

interface Reply {
  mode: HelixMode;
  selection: Selections;
  cursor?: number;
  awaitingKey: "goto" | "view" | "space" | "window" | "jump" | "target" | null;
  recording?: string | null;
  /** The key has more commands, which run once the host did its part of this one. */
  more?: boolean;
  action: {
    handled: boolean;
    changes: HelixChange[];
    message?: string;
    error?: string;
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

/** Commands that need to know every visible row. */
const rowCommands = /\b(goto_window_(top|center|bottom)|goto_word|extend_to_word)\b/u;

const visibleRequests = new Set([
  "key",
  "command",
  "continue",
  "paste",
  "prompt",
  "commandLine",
  "clipboard",
  "shell",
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
  let replyGeneration = 0;
  let awaitingKey: Reply["awaitingKey"] = null;
  let removeJumpLabels: (() => void) | undefined;
  let recording: string | undefined;
  /** The innermost macro is last. */
  let macros: Macro[] = [];
  let macroPrompt: MacroPrompt | undefined;
  /** The reply from the clipboard or the shell that the macros wait for. */
  let macroReply: number | undefined;
  let replaying = false;
  let runningCustom = false;
  let lastSelection: Selections;
  const getSelection = (): Selections => ({
    selections: adapter.getSelections(),
    mainIndex: adapter.getMainSelectionIndex(),
  });
  let recoverableRegisters = { ...global?.registers };
  if (search && !recoverableRegisters["/"]) {
    recoverableRegisters["/"] = [search];
  }
  const keys = JSON.stringify(options.config?.keys ?? {});
  const bindsRows = rowCommands.test(keys);
  const bindsMeta = /(Meta|Cmd|Win)-/u.test(keys);
  const size = (option: string) => {
    const value = options.config?.[option];
    return Number.isSafeInteger(value) && (value as number) >= 0
      ? Math.min(value as number, 0xffff)
      : undefined;
  };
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
        scrolloff: size("editor.scrolloff"),
        textWidth: size("editor.text-width"),
        wrapAtTextWidth: options.config?.["editor.soft-wrap.wrap-at-text-width"],
        autoPairs: options.config?.["editor.auto-pairs"],
        smartTab: options.config?.["editor.smart-tab.enable"],
        continueComments: options.config?.["editor.continue-comments"],
        indentHeuristic: options.config?.["editor.indent-heuristic"],
        jumpLabelAlphabet: options.config?.["editor.jump-label-alphabet"],
        keys: options.config?.keys,
        search: {
          "smart-case": options.config?.["editor.search.smart-case"],
          "wrap-around": options.config?.["editor.search.wrap-around"],
        },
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
    const everyRow = bindsRows || awaitingKey === "goto";
    const reply = send!({
      op: "session",
      id,
      request: {
        ...payload,
        ...(visible && {
          viewport: measureViewport(),
          window: adapter.getWindow?.(everyRow),
        }),
        replayed: replaying,
        unrecorded: runningCustom,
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
    return {
      columns: Math.min(32767, Math.max(4, columns)),
      tabWidth: Math.min(256, Math.max(1, tabWidth)),
      wrap,
    };
  }

  function clearJumpLabels() {
    removeJumpLabels?.();
    removeJumpLabels = undefined;
  }

  function recover(error: unknown) {
    stopMacros();
    setRecording(undefined);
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
    if (registers) {
      search = registers["/"]?.[0] ?? "";
    }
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
    setRecording(reply.recording ?? undefined);
    if (modeChanged) {
      options.onStatus?.({ type: "mode", mode });
    }
    if (action.message) {
      options.onStatus?.({ type: "message", message: action.message });
    }
    if (action.error) {
      report(action.error);
    }
    if (action.scroll) {
      adapter.scrollWindow?.(action.scroll);
    }
    const { effect } = action;
    // As in hx, a macro only starts after all commands of the key that runs it.
    const replay = effect?.type === "replay";
    if (effect && !replay) {
      handleEffect(effect);
    }
    if (reply.more && !destroyed && !suspended) {
      apply(request({ type: "continue" }));
    }
    if (effect && replay) {
      handleEffect(effect);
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

  function setRecording(register: string | undefined) {
    if (recording !== register) {
      recording = register;
      adapter.showRecording?.(register);
    }
  }

  function stopMacros() {
    macros = [];
    macroPrompt = undefined;
    macroReply = undefined;
  }

  // As in hx, a macro replays inside the key that started it, before any later key.
  function runMacros() {
    if (replaying) {
      return;
    }
    replaying = true;
    try {
      let macro = macros.at(-1);
      while (macro && macroReply === undefined) {
        if (macro.next === macro.keys.length) {
          macro.next = 0;
          macro.repeats -= 1;
        }
        if (macro.repeats > 0 && macro.keys.length) {
          const key = macro.keys[macro.next];
          macro.next += 1;
          if (macroPrompt) {
            typeInPrompt(macroPrompt, key);
          } else {
            handleKey(key);
          }
        } else {
          macros.pop();
        }
        macro = macros.at(-1);
      }
    } finally {
      replaying = false;
    }
    if (!macros.length && macroPrompt) {
      const { open, text } = macroPrompt;
      macroPrompt = undefined;
      open(text);
    }
  }

  function typeInPrompt(current: MacroPrompt, key: string) {
    const { prompt, text } = current;
    if (key === "Enter") {
      macroPrompt = undefined;
      prompt.onSubmit(text);
    } else if (key === "Escape" || key === "Ctrl-c") {
      macroPrompt = undefined;
      prompt.onCancel();
    } else {
      const character = key === "Space" ? " " : key;
      if (["Backspace", "Shift-Backspace", "Ctrl-h"].includes(key)) {
        current.text = text.slice(0, previousGraphemeBreak(text, text.length));
      } else if (key === "Ctrl-u") {
        current.text = "";
      } else if (Array.from(character).length === 1) {
        current.text += character;
      } else {
        return;
      }
      prompt.onInput(current.text);
    }
  }

  function openPrompt(
    prompt: HelixPromptRequest,
    open = (text: string) => options.onPrompt?.({ ...prompt, initialValue: text }),
  ) {
    if (replaying) {
      macroPrompt = { prompt, text: "", open };
    } else {
      open("");
    }
  }

  function handleEffect(effect: HostEffect) {
    if (effect.type === "replay") {
      const { register, keys, count, bound } = effect;
      if (macros.some((macro) => macro.register === register)) {
        report(
          bound
            ? `Cannot execute macro because the [${register}] register is already playing a macro`
            : `Cannot replay from register [${register}] because already replaying from same register`,
        );
        return;
      }
      macros.push({ register, keys, next: 0, repeats: count });
      if (adapter.afterKey && !replaying) {
        adapter.afterKey(runMacros);
      } else {
        runMacros();
      }
      return;
    }
    if (effect.type === "command") {
      const handler = hostCommand(effect.name);
      if (handler) {
        runExternal(handler, effect.args, effect.count);
      }
      return;
    }
    if (effect.type === "typed") {
      if (adapter.runCommandLine) {
        adapter.runCommandLine(effect.line);
      } else {
        runHostLine(effect.line);
      }
      return;
    }
    if (effect.type === "commandLine") {
      openCommandLine();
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
        pipe: "pipe:",
        "pipe-to": "pipe-to:",
        "insert-output": "insert-output:",
        "append-output": "append-output:",
        "keep-pipe": "keep-pipe:",
      };
      const sendPrompt = (phase: PromptPhase, text: string) => {
        if (!destroyed && !suspended) {
          apply(request({ type: "prompt", phase, text }));
        }
      };
      const kinds: Partial<Record<typeof effect.kind, HelixPromptRequest["kind"]>> = {
        search: "search",
        "backward-search": "search",
        "global-search": "global-search",
        pipe: "shell",
        "pipe-to": "shell",
        "insert-output": "shell",
        "append-output": "shell",
        "keep-pipe": "shell",
      };
      openPrompt({
        kind: kinds[effect.kind] ?? "selection-search",
        label: labels[effect.kind],
        initialValue: "",
        history: effect.history,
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
    if (effect.type === "shell") {
      awaitReply(
        runShell(effect),
        (outputs) => ({ type: "shell", token: effect.token, outputs }),
        "Shell output discarded because the editor changed",
      );
      return;
    }
    awaitReply(
      adapter.readClipboard(),
      (text) => ({ type: "clipboard", token: effect.token, text }),
      "Clipboard edit discarded because the editor changed",
    );
  }

  /** Pass a reply on to the session, unless the user went on without it. */
  function awaitReply<T>(
    reply: Promise<T>,
    payload: (value: T) => object,
    discarded: string,
  ) {
    const generation = ++replyGeneration;
    if (macros.length) {
      macroReply = generation;
    }
    void reply
      .then((value) => {
        const resume = macroReply === generation;
        if (destroyed || suspended || generation !== replyGeneration) {
          if (resume) {
            stopMacros();
          }
          report(discarded);
          return;
        }
        if (resume) {
          macroReply = undefined;
        }
        apply(request(payload(value)));
        if (resume) {
          runMacros();
        }
      })
      .catch((error: unknown) => {
        if (macroReply === generation) {
          stopMacros();
        }
        report(error);
      });
  }

  /** As in hx, run the command for one selection after the other. */
  async function runShell(effect: Extract<HostEffect, { type: "shell" }>) {
    const { shell } = options;
    if (!shell) {
      throw new Error("Shell commands are not available in this editor");
    }
    const outputs: (string | null)[] = [];
    for (const input of effect.inputs) {
      try {
        outputs.push(await shell(effect.command, input ?? undefined));
      } catch (error) {
        if (!effect.keepGoing) {
          throw error;
        }
        outputs.push(null);
      }
    }
    return outputs;
  }

  function commandLine(phase: PromptPhase, text: string, typed = text) {
    if (destroyed || suspended) {
      return false;
    }
    const reply = request({ type: "commandLine", phase, text, typed });
    if (!reply.action.handled) {
      return false;
    }
    apply(reply);
    return true;
  }

  const commandHistory = () => state().registers[":"] ?? [];

  /** Run a command line, or the last one again if nothing was typed. */
  function submitCommand(typed: string) {
    if (destroyed || suspended) {
      return;
    }
    const { registers } = state();
    const history = registers[":"] ?? [];
    if (typed && typed !== history[0]) {
      request({
        type: "registers",
        registers: { ...registers, ":": [typed, ...history] },
      });
    }
    const line = typed || history[0] || "";
    if (!commandLine("submit", line, typed)) {
      runHostLine(line);
    }
  }

  function runHostLine(line: string) {
    if (line.trim() && !engine.runCommand(line)) {
      report(`no such command: '${line.trim().split(/\s+/u)[0]}'`);
    }
  }

  const hasCommandLine =
    adapter.openCommandPanel !== undefined ||
    (options.onPrompt !== undefined && options.externalCommands !== undefined);

  function openCommandLine() {
    if (!hasCommandLine) {
      return;
    }
    let typed = "";
    const prompt: HelixPromptRequest = {
      kind: "command",
      label: ":",
      initialValue: "",
      history: commandHistory(),
      onInput(text, recalled) {
        typed = text;
        commandLine(recalled ? "recall" : "update", text);
      },
      onCancel: () => void commandLine("cancel", typed),
      onSubmit(command) {
        if (adapter.submitCommand) {
          adapter.submitCommand(commandLine, command);
        } else {
          submitCommand(command);
        }
      },
    };
    openPrompt(
      prompt,
      adapter.openCommandPanel &&
        ((text) =>
          adapter.openCommandPanel?.(
            commandLine,
            text,
            send!({ op: "commands" }) as HelixTypableCommand[],
          )),
    );
  }

  function syncSelection() {
    if (destroyed || suspended) {
      return;
    }
    const selection = getSelection();
    if (!sameSelection(lastSelection, selection)) {
      replyGeneration += 1;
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
    replyGeneration += 1;
    try {
      request({ type: "edit", batches, typed, ...selection });
      lastSelection = selection;
    } catch (error) {
      recover(error);
    }
  }

  function runCustom(command: HelixCommandDefinition) {
    // A macro stores the key of the command, not the keys that it sends.
    const previous = runningCustom;
    runningCustom = true;
    try {
      return (
        command.run({
          adapter,
          engine,
          mode,
          count: 1,
          register: options.config?.["editor.default-yank-register"] ?? '"',
        }) !== false
      );
    } finally {
      runningCustom = previous;
    }
  }

  function handleKey(key: string) {
    if (destroyed || suspended) {
      return false;
    }
    if (!replaying && !/(^|-)(Shift|Control|Alt|Meta)$/u.test(key)) {
      // A key from the user interrupts a macro that waits for the clipboard or the shell.
      runMacros();
      stopMacros();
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
      if (command && runCustom(command)) {
        request({ type: "record", key });
        return true;
      }
      // hx never sees keys such as Cmd-C, which the terminal handles itself.
      if (!bindsMeta && /(^|-)Meta-/u.test(key)) {
        return false;
      }
      const reply = request({ type: "key", key });
      if (reply.action.handled) {
        if (key === "Escape") {
          replyGeneration += 1;
        }
        apply(reply);
      }
      return (
        reply.action.handled &&
        (hasCommandLine || reply.action.effect?.type !== "commandLine")
      );
    } catch (error) {
      recover(error);
      return false;
    }
  }

  function runHelixCommand(name: string) {
    if (destroyed || suspended) {
      return false;
    }
    try {
      syncSelection();
      const reply = request({ type: "command", name });
      apply(reply);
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
      replyGeneration += 1;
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
    stopMacros();
    try {
      syncSelection();
      replyGeneration += 1;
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
          runHelixCommand(next === "select" ? "select_mode" : "insert_mode");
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
    runHelixCommand,
    runCommand(command) {
      const [name, ...args] = command.trim().split(/\s+/u);
      const handler = externalCommand(name);
      return handler ? runExternal(handler, args) : false;
    },
    changeTheme,
    destroy() {
      if (!destroyed) {
        destroyed = true;
        stopMacros();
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
