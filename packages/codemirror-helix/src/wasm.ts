import { indentLess, indentMore, toggleComment } from "@codemirror/commands";
import {
  Annotation,
  EditorSelection,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  createWasmEngine,
  helixJumpLabelElement,
  measureHelixWindow,
  normalizeHelixKey,
  scrollHelixPage,
  type HelixRuntime,
  type WasmHelixEngine,
} from "codemirror-helix-core/wasm";
import type {
  HelixChange,
  HelixConfig,
  HelixMode,
  HelixSelection,
  HelixShell,
} from "codemirror-helix-core";
import {
  changeTheme,
  externalCommands,
  helixPresentation,
  openHelixCommandPanel,
  showHelixRecording,
  runBoundHelixCommand,
  submitHelixCommand,
  openHelixPrompt,
  showHelixMessage,
  type CommandPanelMessage,
  type Options,
} from "./lib.js";
import { MODE_EFF } from "./commands.js";
import { ModeType } from "./entities.js";
import {
  modeEffect,
  modeField,
  registersField,
  registersHistoryField,
  yankEffect,
} from "./state.js";

export { loadHelix } from "codemirror-helix-core/wasm";
export type { HelixShell } from "codemirror-helix-core";
export type { HelixRuntime } from "codemirror-helix-core/wasm";
export {
  changeTheme,
  commands,
  externalCommands,
  globalStateSync,
  pathRegister,
  readRegister,
  resetMode,
  snapshot,
  themeListener,
  type Options,
  type TypableCommand,
} from "./lib.js";

export interface HelixCm6WasmOptions extends Options {
  runtime: HelixRuntime;
  config?: Options["config"] & HelixConfig;
  /** Runs the commands typed after `|`, `Alt-|`, `!`, `Alt-!` and `$`. */
  shell?: HelixShell;
}

const wasmAction = Annotation.define<boolean>();
const setJumpLabels = StateEffect.define<DecorationSet>();
const jumpLabels = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(labels, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setJumpLabels)) {
        return effect.value;
      }
    }
    return transaction.docChanged ? Decoration.none : labels;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const jumpLabelTheme = EditorView.baseTheme({
  ".cm-helix-jump-label": { position: "relative" },
  ".cm-helix-jump-label > span": {
    position: "absolute",
    inset: "0 auto auto 0",
    zIndex: "2",
    color: "#1f2430",
    background: "#9ece6a",
    pointerEvents: "none",
  },
});

class JumpLabel extends WidgetType {
  constructor(readonly label: string) {
    super();
  }

  toDOM(view: EditorView) {
    return helixJumpLabelElement(view.contentDOM.ownerDocument, this.label);
  }
}
const modeEffects = {
  normal: MODE_EFF.NORMAL,
  select: MODE_EFF.SELECT,
  insert: MODE_EFF.INSERT,
};
const modeTypes = {
  normal: ModeType.Normal,
  select: ModeType.Select,
  insert: ModeType.Insert,
};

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

function dispatch(
  view: EditorView,
  changes: readonly HelixChange[],
  ranges: readonly HelixSelection[],
  primary: number,
  mode: HelixMode,
  registers?: Readonly<Record<string, string[]>>,
  cursor?: number,
) {
  const currentMode = view.state.field(modeField).type;
  const selection = EditorSelection.create(
    ranges.map(({ anchor, head }) => EditorSelection.range(anchor, head)),
    primary,
  );
  const effects: StateEffect<unknown>[] = [];
  if (currentMode !== modeTypes[mode]) {
    effects.push(modeEffects[mode]);
  }
  if (registers) {
    const history = registers[":"] ? view.state.field(registersHistoryField) : {};
    effects.push(yankEffect.of({ reset: { values: { ...registers }, history } }));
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
    annotations: [wasmAction.of(true), Transaction.addToHistory.of(false)],
  });
  if (!changes.length || !view.hasFocus) {
    return;
  }
  const main = view.state.selection.main;
  const insertedNewline =
    currentMode === ModeType.Insert &&
    mode === "insert" &&
    main.empty &&
    changes.some(({ insert }) => insert.includes("\n"));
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
  } else if (insertedNewline) {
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

export function helix(options: HelixCm6WasmOptions): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      engine?: WasmHelixEngine;
      destroyed = false;
      /** Space below the text, so that the last line can be scrolled to the top. */
      room = 0;

      constructor(view: EditorView) {
        // A view plugin cannot dispatch from its constructor.
        queueMicrotask(() => {
          if (this.destroyed) {
            return;
          }
          const init = {
            version: 1 as const,
            registers: Object.fromEntries(
              Object.entries(view.state.field(registersField)).map(([key, values]) => [
                key,
                values.map((value) => value.toString()),
              ]),
            ),
            search: "",
          };
          this.engine = createWasmEngine(
            options.runtime,
            {
              getDocument: () => view.state.doc.toString(),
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
                    scroller.querySelector(".cm-gutters")?.getBoundingClientRect()
                      .right ?? 0,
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
                      scroller.scrollTop + scroller.clientHeight >=
                      scroller.scrollHeight - 1,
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
                if (!this.makeRoom(view, last + view.documentPadding.top)) {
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
                  view.scrollDOM.scrollTop = top
                    ? line.top + view.documentPadding.top
                    : 0;
                }
              },
              showJumpLabels: (labels) => {
                const marks = Decoration.set(
                  labels.map(({ at, label }) =>
                    Decoration.widget({ widget: new JumpLabel(label), side: -1 }).range(
                      at,
                    ),
                  ),
                );
                view.dispatch({ effects: setJumpLabels.of(marks) });
                return () =>
                  queueMicrotask(() => {
                    if (!this.destroyed && view.state.field(jumpLabels) === marks) {
                      view.dispatch({ effects: setJumpLabels.of(Decoration.none) });
                    }
                  });
              },
              getSelections: () =>
                view.state.selection.ranges.map(({ anchor, head }) => ({ anchor, head })),
              getMainSelectionIndex: () => view.state.selection.mainIndex,
              setSelections: (ranges, primary = 0) =>
                dispatch(view, [], ranges, primary, this.engine?.getMode() ?? "normal"),
              applyChanges: (changes) => view.dispatch({ changes }),
              operation: (callback) => callback(),
              setMode: () => {},
              undo: () => this.engine?.runHelixCommand("undo") ?? false,
              redo: () => this.engine?.runHelixCommand("redo") ?? false,
              readClipboard: () => navigator.clipboard.readText(),
              writeClipboard: (text) => navigator.clipboard.writeText(text),
              openCommandPanel: (run, text, commands) =>
                openHelixCommandPanel(view, run, text, commands),
              runCommandLine: (line) => runBoundHelixCommand(view, line),
              submitCommand: (run, text) => submitHelixCommand(view, run, text),
              showRecording: (register) => showHelixRecording(view, register),
              getExternalCommand(name) {
                const defined: object = view.state.facet(externalCommands);
                const handler: unknown = Object.hasOwn(defined, name)
                  ? defined[name as keyof typeof defined]
                  : undefined;
                if (typeof handler !== "function") {
                  return;
                }
                return ({ count }, args) => {
                  const message = handler(...(args.length ? args : [count])) as
                    | CommandPanelMessage
                    | undefined;
                  if (message) {
                    showHelixMessage(view, message);
                  }
                };
              },
              indent: (direction) =>
                (direction === "more" ? indentMore : indentLess)(view),
              toggleComment: () => toggleComment(view),
              scroll: () => {
                view.dispatch({ scrollIntoView: true });
                return true;
              },
              changeTheme(name) {
                changeTheme(view, name);
                return true;
              },
              applyTransaction: (changes, ranges, primary, mode, registers, cursor) =>
                dispatch(view, changes, ranges, primary, mode, registers, cursor),
            },
            {
              config: { ...options.config },
              init,
              shell: options.shell,
              onPrompt: (request) => openHelixPrompt(view, request),
              onStatus(event) {
                if (event.type !== "mode") {
                  showHelixMessage(view, {
                    message: event.message,
                    error: event.type === "error",
                  });
                }
              },
            },
          );
        });
      }

      makeRoom(view: EditorView, y: number) {
        const { clientHeight, scrollHeight } = view.scrollDOM;
        if (y <= scrollHeight - clientHeight + 1) {
          return true;
        }
        const previous = this.room;
        this.room = Math.max(0, clientHeight - view.defaultLineHeight);
        view.dispatch({});
        if (view.scrollDOM.clientHeight === clientHeight) {
          return true;
        }
        // The editor grows with its content.
        this.room = previous;
        view.dispatch({});
        return false;
      }

      update(update: ViewUpdate) {
        const engine = this.engine;
        if (!engine) {
          return;
        }
        const batches: HelixChange[][] = [];
        let externalSelection = false;
        let externalRegisters = false;
        let externalMode = false;
        let entered = false;
        let typed = false;
        for (const transaction of update.transactions) {
          if (transaction.annotation(wasmAction)) {
            continue;
          }
          if (transaction.docChanged) {
            const batch: HelixChange[] = [];
            transaction.changes.iterChanges((from, to, _from, _to, text) => {
              batch.push({ from, to, insert: text.toString() });
            });
            batches.push(batch);
            const user = ["input", "delete"].some((event) =>
              transaction.isUserEvent(event),
            );
            entered ||= user;
            // As in hx, `.` does not repeat what the mouse or the clipboard did.
            typed ||=
              user &&
              !["input.paste", "input.drop", "delete.cut"].some((event) =>
                transaction.isUserEvent(event),
              );
          }
          externalSelection ||= transaction.selection !== undefined;
          externalRegisters ||= transaction.effects.some((effect) =>
            effect.is(yankEffect),
          );
          externalMode ||= transaction.effects.some((effect) => effect.is(modeEffect));
        }
        if (batches.length) {
          engine.syncChanges(batches, typed);
          if (entered) {
            // The layout cannot be read during an update.
            queueMicrotask(() => {
              if (!this.destroyed) {
                engine.reveal();
              }
            });
          }
        } else if (externalSelection) {
          engine.syncSelection();
        }
        if (externalRegisters || externalMode) {
          queueMicrotask(() => {
            if (this.destroyed) {
              return;
            }
            if (externalRegisters) {
              const values = update.view.state.field(registersField);
              engine.applyGlobalSnapshot({
                version: 1,
                registers: Object.fromEntries(
                  Object.entries(values).map(([name, values]) => [
                    name,
                    values.map((value) => value.toString()),
                  ]),
                ),
                search: values["/"]?.[0]?.toString() ?? "",
              });
            }
            if (
              externalMode &&
              update.view.state.field(modeField).type === ModeType.Normal
            ) {
              engine.resetMode();
            }
          });
        }
      }

      destroy() {
        this.destroyed = true;
        this.engine?.destroy();
      }
    },
    {
      eventHandlers: {
        keydown(event, view) {
          const engine = this.engine;
          if (
            !engine ||
            event.isComposing ||
            event.defaultPrevented ||
            event.target !== view.contentDOM
          ) {
            return false;
          }
          const key = normalizeHelixKey(event);
          // Keys that hx does not bind do nothing outside Insert mode. Browser
          // shortcuts use Cmd on a Mac and Ctrl elsewhere.
          return (
            engine.handleKey(key) ||
            (engine.getMode() !== "insert" &&
              !event.metaKey &&
              (isMac || !event.ctrlKey) &&
              !/^F\d+$/u.test(event.key))
          );
        },
        paste(event) {
          const text = event.clipboardData?.getData("text/plain");
          if (!this.engine || !text) {
            return false;
          }
          this.engine.paste(text);
          return true;
        },
        beforeinput(event) {
          return Boolean(
            this.engine && this.engine.getMode() !== "insert" && event.cancelable,
          );
        },
      },
    },
  );

  const roomBelow = EditorView.contentAttributes.of((view): Record<string, string> => {
    const room = view.plugin(plugin)?.room;
    return room ? { style: `padding-bottom: ${room}px` } : {};
  });
  return [helixPresentation(options), jumpLabels, jumpLabelTheme, plugin, roomBelow];
}
