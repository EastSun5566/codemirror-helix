import type CodeMirror from "codemirror";
import type { HelixMode } from "codemirror-helix-core";
import {
  createWasmEngine,
  helixJumpLabelElement,
  measureHelixWindow,
  type HelixRuntime,
} from "codemirror-helix-core/wasm";
import { attachHelix, type HelixCm5Controller, type HelixCm5Options } from "./index.js";

export { loadHelix } from "codemirror-helix-core/wasm";
export type { HelixRuntime } from "codemirror-helix-core/wasm";
export type { HelixCm5Controller, HelixCm5Options } from "./index.js";

export interface HelixCm5WasmOptions extends HelixCm5Options {
  runtime: HelixRuntime;
}

const wasmOrigin = "+helix-wasm";

export function helix(
  editor: CodeMirror.Editor,
  options: HelixCm5WasmOptions,
): HelixCm5Controller {
  return attachHelix(editor, options, (adapter, engineOptions) => {
    let renderedMode: HelixMode | undefined;
    function setMode(mode: HelixMode) {
      if (renderedMode !== mode) {
        renderedMode = mode;
        adapter.setMode(mode);
      }
    }
    const engine = createWasmEngine(
      options.runtime,
      {
        ...adapter,
        setMode,
        applyTransaction(changes, selections, primary, mode) {
          adapter.operation(() => {
            if (changes.length) {
              adapter.applyChanges(changes, wasmOrigin);
            }
            const current = adapter.getSelections();
            if (
              primary !== adapter.getMainSelectionIndex() ||
              selections.length !== current.length ||
              selections.some(
                ({ anchor, head }, i) =>
                  anchor !== current[i].anchor || head !== current[i].head,
              )
            ) {
              adapter.setSelections(selections, primary);
            }
            setMode(mode);
          });
        },
        getViewport: () => ({
          columns: Math.floor(
            editor.getScrollInfo().clientWidth / editor.defaultCharWidth(),
          ),
          tabWidth: editor.getOption("tabSize") ?? 4,
          wrap: editor.getOption("lineWrapping") ?? false,
        }),
        getWindow() {
          const scroller = editor.getScrollerElement();
          const rect = scroller.getBoundingClientRect();
          const left = rect.left + editor.getGutterElement().offsetWidth + 0.5;
          return measureHelixWindow(
            {
              top: Math.max(0, rect.top),
              bottom: Math.min(
                scroller.ownerDocument.documentElement.clientHeight,
                rect.top + editor.getScrollInfo().clientHeight,
              ),
              textTop: editor.heightAtLine(editor.firstLine(), "window"),
              textBottom: editor.heightAtLine(editor.lastLine() + 1, "window"),
              lineHeight: editor.defaultTextHeight(),
            },
            (top) => editor.indexFromPos(editor.coordsChar({ left, top }, "window")),
          );
        },
        showJumpLabels(labels) {
          const doc = editor.getWrapperElement().ownerDocument;
          const markers = editor.operation(() =>
            labels.map(({ at, label }) =>
              editor.setBookmark(editor.posFromIndex(at), {
                widget: helixJumpLabelElement(doc, label),
              }),
            ),
          );
          return () =>
            editor.operation(() => markers.forEach((marker) => marker.clear()));
        },
      },
      { ...engineOptions, externalCommands: engineOptions.externalCommands ?? {} },
    );
    let pending: Array<{
      change: CodeMirror.EditorChange;
      from: number;
      to: number;
    }> = [];

    function beforeChange(_editor: CodeMirror.Editor, change: CodeMirror.EditorChange) {
      if (change.origin !== wasmOrigin) {
        if (!pending.length) {
          queueMicrotask(() => {
            pending = [];
          });
        }
        pending.push({
          change,
          from: editor.indexFromPos(change.from),
          to: editor.indexFromPos(change.to),
        });
      }
    }

    function onChanges(
      _editor: CodeMirror.Editor,
      changes: readonly CodeMirror.EditorChange[],
    ) {
      const batches = [];
      for (const change of changes) {
        // CodeMirror can flush changes after the key handler's outer operation.
        if (change.origin === wasmOrigin) {
          continue;
        }
        const planned = pending.findIndex(
          ({ change: before }) =>
            before.from.line === change.from.line &&
            before.from.ch === change.from.ch &&
            before.to.line === change.to.line &&
            before.to.ch === change.to.ch &&
            before.origin === change.origin &&
            before.text.join("\n") === change.text.join("\n"),
        );
        if (planned < 0) {
          pending = [];
          engine.resync();
          return;
        }
        const { from, to } = pending[planned];
        pending.splice(0, planned + 1);
        batches.push([{ from, to, insert: change.text.join("\n") }]);
      }
      pending = [];
      if (batches.length > 0) {
        engine.syncChanges(batches);
      }
    }

    function onCursor() {
      // Cursor changes can be signalled before the batch is delivered.
      queueMicrotask(() => engine.syncSelection());
    }

    editor.on("beforeChange", beforeChange);
    editor.on("changes", onChanges);
    editor.on("cursorActivity", onCursor);
    const destroy = engine.destroy;
    engine.destroy = () => {
      editor.off("beforeChange", beforeChange);
      editor.off("changes", onChanges);
      editor.off("cursorActivity", onCursor);
      destroy();
    };
    return engine;
  });
}
