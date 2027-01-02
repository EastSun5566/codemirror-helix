import type CodeMirror from "codemirror";
import type { HelixMode, HelixShell } from "codemirror-helix-core";
import {
  createWasmEngine,
  helixJumpLabelElement,
  measureHelixWindow,
  scrollHelixPage,
  type HelixRuntime,
} from "codemirror-helix-core/wasm";
import { attachHelix, type HelixCm5Controller, type HelixCm5Options } from "./index.js";

export { loadHelix } from "codemirror-helix-core/wasm";
export type { HelixRuntime } from "codemirror-helix-core/wasm";
export type { HelixCm5Controller, HelixCm5Options } from "./index.js";

export interface HelixCm5WasmOptions extends HelixCm5Options {
  runtime: HelixRuntime;
  /** Runs the commands typed after `|`, `Alt-|`, `!`, `Alt-!` and `$`. */
  shell?: HelixShell;
}

const wasmOrigin = "+helix-wasm";

function linePadding(text: HTMLElement) {
  const line = text.querySelector("pre.CodeMirror-line, pre.CodeMirror-line-like");
  const style = line && getComputedStyle(line);
  return style ? parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) : 0;
}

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
    const text = editor
      .getWrapperElement()
      .querySelector<HTMLElement>(".CodeMirror-lines")!;
    const originalPadding = text.style.paddingBottom;
    function pad(padding: string) {
      text.style.paddingBottom = padding;
      editor.setSize(null, null);
    }
    /** hx scrolls until the last line is at the top, so leave room below the text. */
    function makeRoom(y: number) {
      const { height, clientHeight } = editor.getScrollInfo();
      if (y <= height - clientHeight + 1) {
        return true;
      }
      const previous = text.style.paddingBottom;
      pad(`${Math.max(0, clientHeight - editor.defaultTextHeight())}px`);
      if (editor.getScrollInfo().clientHeight === clientHeight) {
        return true;
      }
      // The editor grows with its content.
      pad(previous);
      return false;
    }

    const engine = createWasmEngine(
      options.runtime,
      {
        ...adapter,
        setMode,
        applyTransaction(changes, selections, primary, mode, _registers, cursor) {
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
              editor.setSelections(
                selections.map(({ anchor, head }) => ({
                  anchor: editor.posFromIndex(anchor),
                  head: editor.posFromIndex(head),
                })),
                primary,
                { scroll: false },
              );
            }
            if (cursor !== undefined) {
              editor.scrollIntoView(editor.posFromIndex(cursor));
            }
            setMode(mode);
          });
        },
        getViewport: () => ({
          columns: Math.floor(
            (editor.getScrollInfo().clientWidth -
              editor.getGutterElement().offsetWidth -
              linePadding(text)) /
              editor.defaultCharWidth(),
          ),
          tabWidth: editor.getOption("tabSize") ?? 4,
          wrap: editor.getOption("lineWrapping") ?? false,
        }),
        // CodeMirror runs a key handler as one operation, which delays scrolling.
        afterKey: (run) => queueMicrotask(run),
        getWindow(everyRow) {
          const scroller = editor.getScrollerElement();
          const rect = scroller.getBoundingClientRect();
          const left = rect.left + editor.getGutterElement().offsetWidth + 0.5;
          const info = editor.getScrollInfo();
          const window = measureHelixWindow(
            {
              top: Math.max(0, rect.top),
              bottom: Math.min(
                scroller.ownerDocument.documentElement.clientHeight,
                rect.top + info.clientHeight,
              ),
              textTop: editor.heightAtLine(editor.firstLine(), "window"),
              textBottom: editor.heightAtLine(editor.lastLine() + 1, "window"),
              lineHeight: editor.defaultTextHeight(),
            },
            (top) => editor.indexFromPos(editor.coordsChar({ left, top }, "window")),
            everyRow,
          );
          return (
            window && {
              ...window,
              atEnd: info.top + info.clientHeight >= info.height - 1,
              left: Math.round(info.left / editor.defaultCharWidth()),
            }
          );
        },
        scrollWindow({ top, left }) {
          let y: number | null = null;
          if (top !== undefined) {
            const row = editor.posFromIndex(top);
            y = top && editor.charCoords(row, "local").top;
            if (!makeRoom(y)) {
              scrollHelixPage(
                editor.getScrollerElement(),
                editor.charCoords(row, "window").top,
              );
            }
          }
          editor.scrollTo(
            left === undefined ? null : left * editor.defaultCharWidth(),
            y,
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
      {
        ...engineOptions,
        externalCommands: engineOptions.externalCommands ?? {},
        shell: options.shell,
      },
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
        const typed = changes.some(({ origin }) =>
          /^(\+input|\+delete|\*compose|complete)/u.test(origin ?? ""),
        );
        engine.syncChanges(batches, typed);
        if (typed || changes.some(({ origin }) => origin === "cut")) {
          engine.reveal();
        }
      }
    }

    function onPaste(_editor: CodeMirror.Editor, event: ClipboardEvent) {
      const pasted = event.clipboardData?.getData("text/plain");
      if (pasted && !event.defaultPrevented) {
        event.preventDefault();
        engine.paste(pasted);
      }
    }

    function onCursor() {
      // Cursor changes can be signalled before the batch is delivered.
      queueMicrotask(() => engine.syncSelection());
    }

    editor.on("beforeChange", beforeChange);
    editor.on("changes", onChanges);
    editor.on("cursorActivity", onCursor);
    editor.on("paste", onPaste);
    const destroy = engine.destroy;
    engine.destroy = () => {
      editor.off("beforeChange", beforeChange);
      editor.off("changes", onChanges);
      editor.off("cursorActivity", onCursor);
      editor.off("paste", onPaste);
      if (text.style.paddingBottom !== originalPadding) {
        pad(originalPadding);
      }
      destroy();
    };
    return engine;
  });
}
