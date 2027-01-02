import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Transaction,
  type Extension,
  type StateEffect,
} from "@codemirror/state";
import {
  EditorView,
  ViewPlugin,
  drawSelection,
  showPanel,
  type PluginValue,
  type ViewUpdate,
} from "@codemirror/view";
import type {
  HelixChange,
  HelixCommandDefinition,
  HelixConfig,
  HelixExternalCommand,
  HelixMode,
  HelixSelection,
  HelixShell,
  HelixSnapshot,
  HelixStatusEvent,
} from "codemirror-helix-core";
import {
  createHelixPanel,
  createWasmEngine,
  isTerminalKey,
  measureHelixWindow,
  normalizeHelixKey,
  scrollHelixPage,
  type HelixRuntime,
  type WasmEditorAdapter,
  type WasmHelixEngine,
} from "codemirror-helix-core/wasm";
import {
  blockCursor,
  cursorOf,
  helixTheme,
  jumpLabelField,
  jumpLabelSet,
  modeField,
  setJumpLabels,
  setMode,
} from "./decorations.js";

export { loadHelix } from "codemirror-helix-core/wasm";
export type { HelixRuntime } from "codemirror-helix-core/wasm";
export type {
  HelixCommandDefinition,
  HelixConfig,
  HelixExternalCommand,
  HelixMode,
  HelixShell,
  HelixSnapshot,
  HelixStatusEvent,
} from "codemirror-helix-core";

export interface HelixCm6Options {
  runtime: HelixRuntime;
  config?: HelixConfig & {
    /** One of `themes`. */
    theme?: string;
    "editor.cursor-shape.insert"?: "block" | "bar";
  };
  /** Restores what `snapshot()` returned. */
  init?: HelixSnapshot;
  /** Restores only what editors share: the registers and the theme. */
  globalInit?: HelixSnapshot;
  /** Binds keys to JavaScript functions. */
  commands?: readonly HelixCommandDefinition[];
  /** Runs the commands that need the host, such as `file_picker` or `:write`. */
  externalCommands?: Record<string, HelixExternalCommand>;
  /** Runs the commands typed after `|`, `Alt-|`, `!`, `Alt-!` and `$`. */
  shell?: HelixShell;
  /** What `:theme` and `changeTheme()` choose from. */
  themes?: Record<string, Extension>;
  /** Set to `false` if the editor already has the `drawSelection` extension. */
  drawSelection?: boolean;
  onStatus?: (event: HelixStatusEvent) => void;
}

export type HelixCm6Controller = Pick<
  WasmHelixEngine,
  | "getMode"
  | "resetMode"
  | "snapshot"
  | "applyGlobalSnapshot"
  | "readRegister"
  | "changeTheme"
>;

/** Marks the transactions of the engine, which it must not get back as edits. */
const fromEngine = Annotation.define<boolean>();

const graphemes = new Intl.Segmenter();
const isMac = /Mac|iPhone|iPad/u.test(globalThis.navigator?.platform ?? "");

function gutterWidth(view: EditorView) {
  const gutters = view.scrollDOM.querySelector<HTMLElement>(".cm-gutters");
  return gutters?.offsetWidth ?? 0;
}

function linePadding(view: EditorView) {
  const line = view.contentDOM.querySelector(".cm-line");
  const style = line && getComputedStyle(line);
  return style ? parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) : 0;
}

/** Connects one editor to its session of the WASM engine. */
class HelixPlugin implements PluginValue {
  readonly panel;
  /** Space below the text, so that the last line can be scrolled to the top. */
  room = 0;
  private engine?: WasmHelixEngine;
  private starting = false;
  private destroyed = false;
  private theme: string | undefined;

  constructor(
    private readonly view: EditorView,
    private readonly options: HelixCm6Options,
    private readonly themeCompartment: Compartment,
  ) {
    this.theme = initialTheme(options);
    this.panel = createHelixPanel(view.dom.ownerDocument, () => view.focus());
    this.panel.setMode(view.state.field(modeField));
    this.showPosition();
    // A plugin cannot dispatch from its constructor.
    queueMicrotask(() => this.start());
  }

  /** Opens the session, unless that happened before or the editor is gone. */
  start() {
    if (!this.engine && !this.starting && !this.destroyed) {
      // Opening the session updates the editor, whose listeners can ask for it.
      this.starting = true;
      const { config, init, globalInit, commands, shell } = this.options;
      this.engine = createWasmEngine(this.options.runtime, this.adapter(), {
        config,
        init,
        globalInit,
        commands,
        shell,
        externalCommands: {
          ...(this.options.themes && { ":theme": (_, args) => this.runTheme(args) }),
          ...this.options.externalCommands,
        },
        onPrompt: (request) => this.panel.showPrompt(request),
        onStatus: (event) => {
          if (event.type !== "mode") {
            this.panel.setMessage(event.message, event.type === "error");
          }
          this.options.onStatus?.(event);
        },
      });
    }
    return this.engine;
  }

  private adapter(): WasmEditorAdapter {
    const { view } = this;
    const run = (command: string) => () => this.engine?.runHelixCommand(command) ?? false;
    const scrolls = {
      cursor: () => {
        this.engine?.reveal();
        return true;
      },
      "line-top": run("align_view_top"),
      "line-center": run("align_view_center"),
      "line-bottom": run("align_view_bottom"),
      "half-page-up": run("page_cursor_half_up"),
      "half-page-down": run("page_cursor_half_down"),
    };
    return {
      getDocument: () => view.state.doc.toString(),
      getSelections: () =>
        view.state.selection.ranges.map(({ anchor, head }) => ({ anchor, head })),
      getMainSelectionIndex: () => view.state.selection.mainIndex,
      setSelections: (ranges, primary = ranges.length - 1) =>
        view.dispatch({ selection: toSelection(ranges, primary) }),
      applyChanges: (changes) => view.dispatch({ changes }),
      applyTransaction: (changes, ranges, primary, mode, _registers, cursor) =>
        this.apply(changes, ranges, primary, mode, cursor),
      operation: (callback) => callback(),
      // Part of `applyTransaction`.
      setMode: () => {},
      undo: run("undo"),
      redo: run("redo"),
      indent: (direction) => run(direction === "more" ? "indent" : "unindent")(),
      toggleComment: run("toggle_comments"),
      scroll: (command) => scrolls[command](),
      readClipboard: () => navigator.clipboard.readText(),
      writeClipboard: (text) => navigator.clipboard.writeText(text),
      changeTheme: (name) => this.changeTheme(name),
      showRecording: (register) => this.panel.setRecording(register),
      showJumpLabels: (labels) => this.showJumpLabels(labels),
      getViewport: () => ({
        columns: Math.floor(
          (view.scrollDOM.clientWidth - gutterWidth(view) - linePadding(view)) /
            view.defaultCharacterWidth,
        ),
        tabWidth: view.state.tabSize,
        wrap: view.lineWrapping,
      }),
      getWindow(everyRow) {
        // Finish any scrolling that is waiting for the next frame.
        view.elementAtHeight(0);
        const scroller = view.scrollDOM;
        const rect = scroller.getBoundingClientRect();
        const x =
          Math.max(
            rect.left,
            view.contentDOM.getBoundingClientRect().left,
            scroller.querySelector(".cm-gutters")?.getBoundingClientRect().right ?? 0,
          ) + 0.5;
        const window = measureHelixWindow(
          {
            top: Math.max(0, rect.top),
            bottom: Math.min(
              scroller.ownerDocument.documentElement.clientHeight,
              rect.top + scroller.clientHeight * view.scaleY,
            ),
            textTop: view.documentTop,
            textBottom:
              view.documentTop +
              view.contentHeight -
              view.documentPadding.top -
              view.documentPadding.bottom,
            lineHeight: view.defaultLineHeight * view.scaleY,
          },
          (y) => view.posAtCoords({ x, y }) ?? undefined,
          everyRow,
        );
        return (
          window && {
            ...window,
            atEnd:
              scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1,
            left: Math.round(scroller.scrollLeft / view.defaultCharacterWidth),
          }
        );
      },
      scrollWindow: ({ top, left }) => {
        view.elementAtHeight(0);
        if (left !== undefined) {
          view.scrollDOM.scrollLeft = left * view.defaultCharacterWidth;
        }
        if (top === undefined) {
          return;
        }
        const line = view.lineBlockAt(top);
        const last = line.bottom - view.defaultLineHeight;
        if (!this.makeRoom(last + view.documentPadding.top)) {
          const y = view.coordsAtPos(top, 1)?.top;
          if (y !== undefined) {
            scrollHelixPage(view.scrollDOM, y);
          }
        } else if (view.lineWrapping) {
          const row = EditorSelection.cursor(top, 1);
          view.dispatch({
            effects: EditorView.scrollIntoView(row, { y: "start", yMargin: 0 }),
          });
        } else {
          // Keep the horizontal position, which scrollIntoView would reset.
          view.scrollDOM.scrollTop = top ? line.top + view.documentPadding.top : 0;
        }
      },
    };
  }

  private apply(
    changes: readonly HelixChange[],
    ranges: readonly HelixSelection[],
    primary: number,
    mode: HelixMode,
    cursor?: number,
  ) {
    const { view } = this;
    const previousMode = view.state.field(modeField);
    const selection = toSelection(ranges, primary);
    const effects: StateEffect<unknown>[] = [];
    if (previousMode !== mode) {
      effects.push(setMode.of(mode));
    }
    if (!changes.length && view.state.selection.eq(selection) && !effects.length) {
      return;
    }
    // The default vertical margin would leave part of a row above the view.
    if (cursor !== undefined) {
      effects.push(
        EditorView.scrollIntoView(EditorSelection.cursor(cursor, 1), { yMargin: 0 }),
      );
    }
    view.dispatch({
      changes,
      selection,
      effects,
      annotations: [fromEngine.of(true), Transaction.addToHistory.of(false)],
    });
    if (changes.length && view.hasFocus) {
      const typed = previousMode === "insert" && mode === "insert";
      repairDomSelection(
        view,
        typed && changes.some(({ insert }) => insert.includes("\n")),
      );
    }
  }

  private showJumpLabels(labels: readonly { at: number; label: string }[]) {
    const { view } = this;
    const shown = jumpLabelSet(labels);
    view.dispatch({ effects: setJumpLabels.of(shown) });
    return () =>
      queueMicrotask(() => {
        if (!this.destroyed && view.state.field(jumpLabelField) === shown) {
          view.dispatch({ effects: setJumpLabels.of(jumpLabelSet([])) });
        }
      });
  }

  private changeTheme(name: string) {
    const { themes = {} } = this.options;
    if (!Object.hasOwn(themes, name)) {
      return false;
    }
    if (this.theme !== name) {
      this.theme = name;
      this.view.dispatch({ effects: this.themeCompartment.reconfigure(themes[name]) });
    }
    return true;
  }

  private runTheme([name]: readonly string[]) {
    if (name === undefined) {
      this.panel.setMessage(this.theme ?? "");
    } else if (!this.engine?.changeTheme(name)) {
      throw new Error(`Could not load theme: ${name}`);
    }
  }

  private makeRoom(y: number) {
    const { clientHeight, scrollHeight } = this.view.scrollDOM;
    if (y <= scrollHeight - clientHeight + 1) {
      return true;
    }
    const previous = this.room;
    this.room = Math.max(0, clientHeight - this.view.defaultLineHeight);
    this.view.dispatch({});
    if (this.view.scrollDOM.clientHeight === clientHeight) {
      return true;
    }
    // The editor grows with its content.
    this.room = previous;
    this.view.dispatch({});
    return false;
  }

  private showPosition() {
    const { state } = this.view;
    const cursor = cursorOf(state, state.selection.main);
    const line = state.doc.lineAt(cursor);
    const before = [...graphemes.segment(line.text.slice(0, cursor - line.from))];
    this.panel.setPosition(`${line.number}:${before.length + 1}`);
  }

  clearMessage() {
    this.panel.setMessage("");
  }

  update({ state, startState, docChanged, selectionSet, transactions }: ViewUpdate) {
    if (docChanged || selectionSet) {
      this.showPosition();
    }
    if (state.field(modeField) !== startState.field(modeField, false)) {
      this.panel.setMode(state.field(modeField));
    }
    const { engine } = this;
    const external = transactions.filter(
      (transaction) => !transaction.annotation(fromEngine),
    );
    const edits = external.filter((transaction) => transaction.docChanged);
    if (!engine || !edits.length) {
      if (external.some((transaction) => transaction.selection)) {
        engine?.syncSelection();
      }
      return;
    }
    const isUser = (transaction: Transaction) =>
      ["input", "delete"].some((event) => transaction.isUserEvent(event));
    // As in hx, `.` does not repeat what the mouse or the clipboard did.
    const isTyped = (transaction: Transaction) =>
      isUser(transaction) &&
      !["input.paste", "input.drop", "delete.cut"].some((event) =>
        transaction.isUserEvent(event),
      );
    const batches = edits.map(({ changes }) => {
      const batch: HelixChange[] = [];
      changes.iterChanges((from, to, _from, _to, text) => {
        batch.push({ from, to, insert: text.toString() });
      });
      return batch;
    });
    engine.syncChanges(batches, edits.some(isTyped));
    if (edits.some(isUser)) {
      // The layout cannot be read during an update.
      queueMicrotask(() => {
        if (!this.destroyed) {
          engine.reveal();
        }
      });
    }
  }

  keydown(event: KeyboardEvent) {
    const { engine, view } = this;
    if (
      !engine ||
      event.isComposing ||
      event.defaultPrevented ||
      event.target !== view.contentDOM
    ) {
      return false;
    }
    const key = normalizeHelixKey(event);
    // As in hx, any input clears the last message.
    if (isTerminalKey(key)) {
      this.clearMessage();
    }
    // Keys that hx does not bind do nothing outside Insert mode. Browser
    // shortcuts use Cmd on a Mac and Ctrl elsewhere.
    return (
      engine.handleKey(key) ||
      (engine.getMode() !== "insert" &&
        !event.metaKey &&
        (isMac || !event.ctrlKey) &&
        !/^F\d+$/u.test(event.key))
    );
  }

  paste(event: ClipboardEvent) {
    const text = event.clipboardData?.getData("text/plain");
    if (!this.engine || !text) {
      return false;
    }
    this.clearMessage();
    this.engine.paste(text);
    return true;
  }

  beforeinput(event: InputEvent) {
    return Boolean(this.engine && this.engine.getMode() !== "insert" && event.cancelable);
  }

  destroy() {
    this.destroyed = true;
    if (plugins.get(this.view) === this) {
      plugins.delete(this.view);
    }
    this.panel.destroy();
    this.engine?.destroy();
  }
}

function toSelection(ranges: readonly HelixSelection[], primary: number) {
  return EditorSelection.create(
    ranges.map(({ anchor, head }) => EditorSelection.range(anchor, head)),
    primary,
  );
}

/** Firefox can lose the selection when the text around it changes. */
function repairDomSelection(view: EditorView, insertedNewline: boolean) {
  const main = view.state.selection.main;
  const root = view.root as typeof view.root & { getSelection?(): Selection | null };
  const domSelection =
    root.getSelection?.() ?? view.contentDOM.ownerDocument.getSelection();
  if (!domSelection) {
    return;
  }
  // Firefox can collapse a range when editing its text without moving its bounds.
  if (
    !main.empty &&
    domSelection.isCollapsed &&
    view.visibleRanges.some(({ from, to }) => from <= main.from && to >= main.to)
  ) {
    const anchor = view.domAtPos(main.anchor);
    const head = view.domAtPos(main.head);
    domSelection.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
  } else if (insertedNewline && main.empty) {
    // A newline inserted before the caret can reset its DOM position in Firefox.
    const caret = view.domAtPos(main.head);
    if (
      domSelection.focusNode !== caret.node ||
      domSelection.focusOffset !== caret.offset
    ) {
      domSelection.collapse(caret.node, caret.offset);
    }
  }
}

function initialTheme({ init, globalInit, config }: HelixCm6Options) {
  return (globalInit ?? init)?.theme ?? config?.theme;
}

const plugins = new WeakMap<EditorView, HelixPlugin>();

/**
 * Adds Helix to a CodeMirror 6 editor, with its keys, a status line and prompts.
 * Load the `runtime` once with `loadHelix()` and share it between editors.
 */
export function helix(options: HelixCm6Options): Extension {
  const { config, themes = {} } = options;
  const theme = initialTheme(options);
  if (theme !== undefined && !Object.hasOwn(themes, theme)) {
    throw new Error(`Unknown theme: ${theme}`);
  }
  const insertShape = config?.["editor.cursor-shape.insert"] ?? "block";
  const themeCompartment = new Compartment();
  const plugin = ViewPlugin.define(
    (view) => {
      const value = new HelixPlugin(view, options, themeCompartment);
      plugins.set(view, value);
      return value;
    },
    {
      eventHandlers: {
        keydown(event) {
          return this.keydown(event);
        },
        paste(event) {
          return this.paste(event);
        },
        beforeinput(event) {
          return this.beforeinput(event);
        },
        mousedown() {
          this.clearMessage();
        },
      },
    },
  );
  return [
    themeCompartment.of(theme === undefined ? [] : themes[theme]),
    helixTheme,
    EditorState.allowMultipleSelections.of(true),
    options.drawSelection === false
      ? []
      : drawSelection({ cursorBlinkRate: 0, drawRangeCursor: insertShape === "bar" }),
    modeField,
    blockCursor(insertShape),
    jumpLabelField,
    plugin,
    showPanel.of((view) => ({ dom: view.plugin(plugin)!.panel.element })),
    EditorView.contentAttributes.of((view): Record<string, string> => {
      const room = view.plugin(plugin)?.room;
      return room ? { style: `padding-bottom: ${room}px` } : {};
    }),
  ];
}

/** Returns the controls of an editor that uses `helix()`, or `undefined` for others. */
export function getHelix(view: EditorView): HelixCm6Controller | undefined {
  return plugins.get(view)?.start();
}
