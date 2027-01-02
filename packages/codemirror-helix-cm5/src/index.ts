import CodeMirror from "codemirror";
import "codemirror/addon/comment/comment.js";
import {
  createHelixEngine,
  type HelixChange,
  type HelixCommandDefinition,
  type HelixConfig,
  type HelixEditorAdapter,
  type HelixExternalCommand,
  type HelixEngineOptions,
  type HelixEngine,
  type HelixMode,
  type HelixPromptRequest,
  type HelixSelection,
  type HelixSnapshot,
  type HelixStatusEvent,
  previousGraphemeBreak,
} from "codemirror-helix-core";
import { normalizeHelixKey } from "codemirror-helix-core/wasm";

export type {
  HelixCommandDefinition,
  HelixConfig,
  HelixExternalCommand,
  HelixMode,
  HelixShell,
  HelixSnapshot,
  HelixStatusEvent,
} from "codemirror-helix-core";

export interface HelixCm5Options {
  config?: HelixConfig;
  init?: HelixSnapshot;
  globalInit?: HelixSnapshot;
  commands?: readonly HelixCommandDefinition[];
  externalCommands?: Record<string, HelixExternalCommand>;
  themes?: Record<string, string>;
  onStatus?: (event: HelixStatusEvent) => void;
  onModeChange?: (mode: HelixMode) => void;
}

export interface HelixCm5Controller {
  getMode(): HelixMode;
  resetMode(): void;
  snapshot(global?: boolean): HelixSnapshot;
  applyGlobalSnapshot(snapshot: HelixSnapshot): void;
  readRegister(name: string): readonly string[] | undefined;
  changeTheme(theme: string): boolean;
  destroy(): void;
}

const directEditOrigins = new Set(["+input", "+delete", "paste", "cut"]);

function createPanel(editor: CodeMirror.Editor) {
  const wrapper = editor.getWrapperElement();
  const panel = document.createElement("div");
  panel.className = "cm-helix-panel";

  const mode = document.createElement("span");
  mode.className = "cm-helix-mode";
  mode.setAttribute("aria-label", "Helix mode");

  const message = document.createElement("span");
  message.className = "cm-helix-message";
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  message.setAttribute("aria-atomic", "true");

  const recording = document.createElement("span");
  recording.className = "cm-helix-recording";

  const promptHost = document.createElement("div");
  promptHost.className = "cm-helix-prompt-host";
  panel.append(mode, message, promptHost, recording);
  wrapper.append(panel);

  function showPrompt(request: HelixPromptRequest, selectText: boolean) {
    promptHost.replaceChildren();
    const form = document.createElement("form");
    form.className = "cm-helix-prompt";
    const id = `cm-helix-prompt-${Math.random().toString(36).slice(2)}`;
    const label = document.createElement("label");
    label.htmlFor = id;
    label.textContent = request.label;
    const input = document.createElement("input");
    input.id = id;
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = request.initialValue;
    form.append(label, input);
    promptHost.append(form);

    const close = (restoreFocus = true) => {
      promptHost.replaceChildren();
      if (restoreFocus) {
        editor.focus();
      }
    };
    input.addEventListener("input", () => request.onInput(input.value));
    const history = request.history ?? [];
    let entry: number | undefined;
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      const key = normalizeHelixKey(event);
      const older = key === "ArrowUp" || key === "Ctrl-p";
      if ((older || key === "ArrowDown" || key === "Ctrl-n") && !event.isComposing) {
        event.preventDefault();
        if (history.length) {
          // As in hx, going forward first starts at the oldest entry.
          entry = older
            ? Math.min((entry ?? -1) + 1, history.length - 1)
            : Math.max((entry ?? history.length) - 1, 0);
          input.value = history[entry];
          request.onInput(input.value, true);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        request.onCancel();
        close();
      }
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      request.onSubmit(input.value);
      close();
    });
    input.focus();
    if (selectText) {
      input.select();
    }
  }

  return {
    element: panel,
    setMode(value: HelixMode) {
      mode.textContent = value.toUpperCase();
    },
    setMessage(value: string) {
      message.textContent = value;
    },
    setRecording(register?: string) {
      recording.textContent = register === undefined ? "" : `[${register}]`;
    },
    showPrompt,
    destroy() {
      panel.remove();
    },
  };
}

export function helix(
  editor: CodeMirror.Editor,
  options: HelixCm5Options = {},
): HelixCm5Controller {
  return attachHelix(editor, options, createHelixEngine);
}

/** @internal */
interface Cm5EditorAdapter extends HelixEditorAdapter {
  applyChanges(changes: readonly HelixChange[], origin?: string): void;
  showRecording(register: string | undefined): void;
}

/** @internal */
export function attachHelix(
  editor: CodeMirror.Editor,
  options: HelixCm5Options,
  createEngine: (adapter: Cm5EditorAdapter, options: HelixEngineOptions) => HelixEngine,
): HelixCm5Controller {
  const wrapper = editor.getWrapperElement();
  const originalTheme = editor.getOption("theme");
  const originalSelectionsMayTouch = editor.getOption("selectionsMayTouch");
  const originalModeAttribute = wrapper.getAttribute("data-helix-mode");
  const hadRootClass = wrapper.classList.contains("cm-helix");
  const hadFatCursorClass = wrapper.classList.contains("cm-fat-cursor");
  const panel = createPanel(editor);
  const clearMessage = () => panel.setMessage("");
  // As in hx, any input clears the last message, so listen before the engine reports one.
  editor.on("mousedown", clearMessage);
  editor.on("paste", clearMessage);
  let mutationDepth = 0;
  let destroyed = false;

  editor.setOption("selectionsMayTouch", true);

  function mutate<T>(callback: () => T): T {
    mutationDepth += 1;
    try {
      return callback();
    } finally {
      mutationDepth -= 1;
    }
  }

  const adapter: Cm5EditorAdapter = {
    getDocument: () => editor.getValue(),
    getSelections: () =>
      editor.listSelections().map((selection) => ({
        anchor: editor.indexFromPos(selection.anchor),
        head: editor.indexFromPos(selection.head),
      })),
    getMainSelectionIndex() {
      const anchor = editor.getCursor("anchor");
      const head = editor.getCursor("head");
      const found = editor
        .listSelections()
        .findIndex(
          (selection) =>
            selection.anchor.line === anchor.line &&
            selection.anchor.ch === anchor.ch &&
            selection.head.line === head.line &&
            selection.head.ch === head.ch,
        );
      return found < 0 ? editor.listSelections().length - 1 : found;
    },
    setSelections(
      selections: readonly HelixSelection[],
      mainIndex = selections.length - 1,
    ) {
      editor.setSelections(
        selections.map(({ anchor, head }) => ({
          anchor: editor.posFromIndex(anchor),
          head: editor.posFromIndex(head),
        })),
        Math.max(0, Math.min(selections.length - 1, mainIndex)),
      );
    },
    applyChanges(changes, origin = "+helix") {
      mutate(() => {
        editor.operation(() => {
          for (const change of [...changes].sort((a, b) => b.from - a.from)) {
            editor.replaceRange(
              change.insert,
              editor.posFromIndex(change.from),
              editor.posFromIndex(change.to),
              origin,
            );
          }
        });
      });
    },
    operation: (callback) => editor.operation(callback),
    setMode(mode) {
      wrapper.setAttribute("data-helix-mode", mode);
      wrapper.classList.toggle("cm-fat-cursor", mode !== "insert");
      panel.setMode(mode);
      options.onModeChange?.(mode);
      editor.refresh();
    },
    undo() {
      mutate(() => editor.undo());
      return true;
    },
    redo() {
      mutate(() => editor.redo());
      return true;
    },
    async readClipboard() {
      if (!navigator.clipboard?.readText) {
        throw new Error("System clipboard is unavailable");
      }
      return navigator.clipboard.readText();
    },
    async writeClipboard(text) {
      if (!navigator.clipboard?.writeText) {
        throw new Error("System clipboard is unavailable");
      }
      await navigator.clipboard.writeText(text);
    },
    indent(direction) {
      mutate(() =>
        editor.execCommand(direction === "more" ? "indentMore" : "indentLess"),
      );
      return true;
    },
    toggleComment() {
      mutate(() => editor.execCommand("toggleComment"));
      return true;
    },
    scroll(command) {
      if (command === "cursor") {
        editor.scrollIntoView(editor.getCursor(), 40);
        return true;
      }
      const info = editor.getScrollInfo();
      if (command === "half-page-up" || command === "half-page-down") {
        const direction = command === "half-page-up" ? -1 : 1;
        editor.scrollTo(info.left, info.top + direction * info.clientHeight * 0.5);
        return true;
      }
      const cursor = editor.charCoords(editor.getCursor(), "local");
      const top =
        command === "line-top"
          ? cursor.top
          : command === "line-center"
            ? cursor.top - info.clientHeight / 2
            : cursor.bottom - info.clientHeight;
      editor.scrollTo(info.left, top);
      return true;
    },
    changeTheme(theme) {
      editor.setOption("theme", options.themes?.[theme] ?? theme);
      return true;
    },
    moveByGroup(offset, forward) {
      const text = editor.getValue();
      const traversedOffset = forward ? offset : previousGraphemeBreak(text, offset);
      const startsWithWhitespace = /\s/u.test(text[traversedOffset] ?? "");
      let position = editor.findPosH(
        editor.posFromIndex(offset),
        forward ? 1 : -1,
        "group",
        false,
      );
      if (startsWithWhitespace) {
        position = editor.findPosH(position, forward ? 1 : -1, "group", false);
      }
      return editor.indexFromPos(position);
    },
    moveVertically(offset, amount, goalColumn) {
      const start = editor.posFromIndex(offset);
      const goal = goalColumn ?? editor.cursorCoords(start, "div").left;
      const position = (
        editor.findPosV as unknown as (
          start: CodeMirror.Position,
          amount: number,
          unit: string,
          goalColumn: number,
        ) => CodeMirror.Position
      )(start, amount, "line", goal);
      return { offset: editor.indexFromPos(position), goalColumn: goal };
    },
    showRecording: panel.setRecording,
    getHistory: () => editor.getHistory(),
    setHistory: (history) => editor.setHistory(history),
  };

  const engine = createEngine(adapter, {
    config: options.config,
    init: options.init,
    globalInit: options.globalInit,
    commands: options.commands,
    externalCommands: options.externalCommands,
    onPrompt: (request) => panel.showPrompt(request, createEngine === createHelixEngine),
    onStatus(event) {
      if (event.type === "mode") {
        panel.setMode(event.mode);
      } else {
        panel.setMessage(event.message);
      }
      options.onStatus?.(event);
    },
  });

  wrapper.classList.add("cm-helix");
  // The panel takes some of the height that CodeMirror measured.
  editor.refresh();
  panel.setMode(engine.getMode());

  const localKeyMap: CodeMirror.KeyMap = {
    name: `helix-${Math.random().toString(36).slice(2)}`,
    Esc() {
      engine.resetMode();
    },
  };

  function onKeyDown(_instance: CodeMirror.Editor, event: KeyboardEvent) {
    if (
      destroyed ||
      event.defaultPrevented ||
      event.isComposing ||
      panel.element.contains(event.target as Node)
    ) {
      return;
    }
    const key = normalizeHelixKey(event);
    // A terminal does not report a lone modifier or keys such as Cmd-C.
    if (!/(^|-)((Shift|Control|Alt|Meta)$|Meta-)/u.test(key)) {
      clearMessage();
    }
    const handled = engine.handleKey(key);
    if (!handled && event.metaKey && engine.getMode() !== "insert") {
      // Keep browser shortcuts such as Cmd-C without running an editor command.
      (event as KeyboardEvent & { codemirrorIgnore?: boolean }).codemirrorIgnore = true;
      return;
    }
    if (handled || engine.getMode() !== "insert") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  }

  function onBeforeChange(
    _instance: CodeMirror.Editor,
    change: CodeMirror.EditorChangeCancellable,
  ) {
    if (
      mutationDepth === 0 &&
      engine.getMode() !== "insert" &&
      change.origin !== undefined &&
      directEditOrigins.has(change.origin)
    ) {
      change.cancel();
    }
  }

  editor.addKeyMap(localKeyMap);
  editor.on("keydown", onKeyDown);
  editor.on("beforeChange", onBeforeChange);

  return {
    getMode: engine.getMode,
    resetMode: engine.resetMode,
    snapshot: engine.snapshot,
    applyGlobalSnapshot: engine.applyGlobalSnapshot,
    readRegister: engine.readRegister,
    changeTheme: engine.changeTheme,
    destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      editor.off("mousedown", clearMessage);
      editor.off("paste", clearMessage);
      editor.off("keydown", onKeyDown);
      editor.off("beforeChange", onBeforeChange);
      editor.removeKeyMap(localKeyMap);
      panel.destroy();
      wrapper.classList.toggle("cm-fat-cursor", hadFatCursorClass);
      if (!hadRootClass) {
        wrapper.classList.remove("cm-helix");
      }
      if (originalModeAttribute === null) {
        wrapper.removeAttribute("data-helix-mode");
      } else {
        wrapper.setAttribute("data-helix-mode", originalModeAttribute);
      }
      editor.setOption("theme", originalTheme);
      editor.setOption("selectionsMayTouch", originalSelectionsMayTouch);
      engine.destroy();
      editor.refresh();
    },
  };
}
