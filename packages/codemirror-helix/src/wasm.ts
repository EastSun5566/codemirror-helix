import { indentLess, indentMore, toggleComment } from "@codemirror/commands";
import {
  Annotation,
  EditorSelection,
  Transaction,
  type Extension,
  type StateEffect,
} from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  createWasmEngine,
  normalizeHelixKey,
  type HelixRuntime,
  type WasmHelixEngine,
} from "codemirror-helix-core/wasm";
import type {
  HelixChange,
  HelixConfig,
  HelixMode,
  HelixSelection,
} from "codemirror-helix-core";
import {
  changeTheme,
  helixPresentation,
  openHelixCommandPanel,
  openHelixPrompt,
  showHelixMessage,
  type Options,
} from "./lib.js";
import { MODE_EFF } from "./commands.js";
import { ModeType } from "./entities.js";
import { modeEffect, modeField, registersField, yankEffect } from "./state.js";

export { loadHelix } from "codemirror-helix-core/wasm";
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
}

const wasmAction = Annotation.define<boolean>();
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

function dispatch(
  view: EditorView,
  changes: readonly HelixChange[],
  ranges: readonly HelixSelection[],
  primary: number,
  mode: HelixMode,
  registers?: Readonly<Record<string, string[]>>,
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
    effects.push(yankEffect.of({ reset: { values: { ...registers }, history: {} } }));
  }
  if (!changes.length && view.state.selection.eq(selection) && !effects.length) {
    return;
  }
  view.dispatch({
    changes,
    selection,
    effects,
    annotations: [wasmAction.of(true), Transaction.addToHistory.of(false)],
    scrollIntoView: true,
  });
  if (
    currentMode === ModeType.Insert &&
    mode === "insert" &&
    view.hasFocus &&
    view.state.selection.main.empty &&
    changes.some(({ insert }) => insert.includes("\n"))
  ) {
    // Firefox can reset the DOM caret when the transaction inserts a newline before it.
    const caret = view.domAtPos(view.state.selection.main.head);
    const root = view.root as typeof view.root & { getSelection?(): Selection | null };
    const domSelection =
      root.getSelection?.() ?? view.contentDOM.ownerDocument.getSelection();
    if (
      domSelection &&
      (domSelection.focusNode !== caret.node || domSelection.focusOffset !== caret.offset)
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
                  view.scrollDOM.clientWidth / view.defaultCharacterWidth,
                ),
                tabWidth: view.state.tabSize,
                wrap: view.lineWrapping,
              }),
              getSelections: () =>
                view.state.selection.ranges.map(({ anchor, head }) => ({ anchor, head })),
              getMainSelectionIndex: () => view.state.selection.mainIndex,
              setSelections: (ranges, primary = 0) =>
                dispatch(view, [], ranges, primary, this.engine?.getMode() ?? "normal"),
              applyChanges: (changes) => view.dispatch({ changes }),
              operation: (callback) => callback(),
              setMode: () => {},
              undo: () => this.engine?.handleKey("u") ?? false,
              redo: () => this.engine?.handleKey("U") ?? false,
              readClipboard: () => navigator.clipboard.readText(),
              writeClipboard: (text) => navigator.clipboard.writeText(text),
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
              applyTransaction: (changes, ranges, primary, mode, registers) =>
                dispatch(view, changes, ranges, primary, mode, registers),
            },
            {
              config: { ...options.config },
              init,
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

      update(update: ViewUpdate) {
        const engine = this.engine;
        if (!engine) {
          return;
        }
        const batches: HelixChange[][] = [];
        let externalSelection = false;
        let externalRegisters = false;
        let externalMode = false;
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
          }
          externalSelection ||= transaction.selection !== undefined;
          externalRegisters ||= transaction.effects.some((effect) =>
            effect.is(yankEffect),
          );
          externalMode ||= transaction.effects.some((effect) => effect.is(modeEffect));
        }
        if (batches.length) {
          engine.syncChanges(batches);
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
          if (key === ":" && engine.getMode() !== "insert") {
            openHelixCommandPanel(view);
            return true;
          }
          return (
            engine.handleKey(key) ||
            (engine.getMode() !== "insert" &&
              !event.metaKey &&
              !event.ctrlKey &&
              (event.key.length === 1 || event.key.startsWith("Arrow")))
          );
        },
        beforeinput(event) {
          return Boolean(
            this.engine && this.engine.getMode() !== "insert" && event.cancelable,
          );
        },
      },
    },
  );

  return [helixPresentation(options), plugin];
}
