import type CodeMirror from "codemirror";
import {
  createHelixEngine,
  createHelixPanel,
  helixJumpLabelElement,
  isTerminalKey,
  measureHelixWindow,
  nextGraphemeBreak,
  normalizeHelixKey,
  previousGraphemeBreak,
  scrollHelixPage,
  systemClipboard,
  type HelixCommandDefinition,
  type HelixConfig,
  type HelixEditorAdapter,
  type HelixEngine,
  type HelixExternalCommand,
  type HelixMode,
  type HelixRuntime,
  type HelixShell,
  type HelixSnapshot,
  type HelixStatusEvent,
} from "codemirror-helix-core";

export { loadHelix } from "codemirror-helix-core";
export type {
  HelixCommandDefinition,
  HelixConfig,
  HelixExternalCommand,
  HelixMode,
  HelixRuntime,
  HelixShell,
  HelixSnapshot,
  HelixStatusEvent,
} from "codemirror-helix-core";

export interface HelixCm5Options {
  runtime: HelixRuntime;
  config?: HelixConfig & {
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
  /** Other names for the themes of CodeMirror. */
  themes?: Record<string, string>;
  onStatus?: (event: HelixStatusEvent) => void;
  onModeChange?: (mode: HelixMode) => void;
}

export type HelixCm5Controller = Pick<
  HelixEngine,
  | "getMode"
  | "resetMode"
  | "snapshot"
  | "applyGlobalSnapshot"
  | "readRegister"
  | "changeTheme"
  | "destroy"
>;

/** What the user does without a key binding, which only Insert mode allows. */
const directEditOrigins = new Set(["+input", "+delete", "paste", "cut"]);
/** Marks the changes of the engine, which it must not get back as edits. */
const helixOrigin = "+helix";

function linePadding(text: HTMLElement) {
  const line = text.querySelector("pre.CodeMirror-line, pre.CodeMirror-line-like");
  const style = line && getComputedStyle(line);
  return style ? parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) : 0;
}

/** As in hx, the cursor is the last character of a selection that goes forward. */
function cursorOf(
  editor: CodeMirror.Editor,
  { anchor, head }: CodeMirror.Range,
): CodeMirror.Position {
  const { line, ch } = head;
  if (line < anchor.line || (line === anchor.line && ch <= anchor.ch)) {
    return head;
  }
  return ch === 0
    ? { line: line - 1, ch: editor.getLine(line - 1).length }
    : { line, ch: previousGraphemeBreak(editor.getLine(line), ch) };
}

/**
 * Adds Helix to a CodeMirror 5 editor, with its keys, a status line and prompts.
 * Load the `runtime` once with `loadHelix()` and share it between editors.
 */
export function helix(
  editor: CodeMirror.Editor,
  options: HelixCm5Options,
): HelixCm5Controller {
  const wrapper = editor.getWrapperElement();
  const originalTheme = editor.getOption("theme");
  const originalSelectionsMayTouch = editor.getOption("selectionsMayTouch");
  const originalModeAttribute = wrapper.getAttribute("data-helix-mode");
  const hadRootClass = wrapper.classList.contains("cm-helix");
  const hadFatCursorClass = wrapper.classList.contains("cm-fat-cursor");
  const panel = createHelixPanel(wrapper.ownerDocument, () => editor.focus());
  wrapper.append(panel.element);
  const clearMessage = () => panel.setMessage("");
  // As in hx, any input clears the last message, so listen before the engine reports one.
  editor.on("mousedown", clearMessage);
  editor.on("paste", clearMessage);
  let destroyed = false;
  let renderedMode: HelixMode | undefined;

  editor.setOption("selectionsMayTouch", true);

  function setMode(mode: HelixMode) {
    if (renderedMode !== mode) {
      renderedMode = mode;
      wrapper.setAttribute("data-helix-mode", mode);
      wrapper.classList.toggle(
        "cm-helix-bar-cursor",
        mode === "insert" && options.config?.["editor.cursor-shape.insert"] === "bar",
      );
      panel.setMode(mode);
      options.onModeChange?.(mode);
      editor.refresh();
    }
  }

  let cursors: CodeMirror.TextMarker<CodeMirror.Position | CodeMirror.MarkerRange>[] = [];
  /** CodeMirror itself only draws the cursor of an empty selection. */
  function drawCursors() {
    editor.operation(() => {
      cursors.forEach((cursor) => cursor.clear());
      cursors = editor.listSelections().map((range) => {
        const from = cursorOf(editor, range);
        const line = editor.getLine(from.line);
        if (from.ch < line.length) {
          const to = { line: from.line, ch: nextGraphemeBreak(line, from.ch) };
          return editor.markText(from, to, { className: "cm-helix-cursor" });
        }
        // There is no character at the end of a line.
        const widget = wrapper.ownerDocument.createElement("span");
        widget.className = "cm-helix-end-cursor";
        const block = wrapper.ownerDocument.createElement("span");
        block.className = "cm-helix-cursor";
        block.textContent = " ";
        widget.append(block);
        return editor.setBookmark(from, { widget });
      });
      const { line, ch } = cursorOf(
        editor,
        editor.listSelections()[adapter.getMainSelectionIndex()],
      );
      panel.setPosition(line + 1, editor.getLine(line).slice(0, ch));
    });
  }

  const text = wrapper.querySelector<HTMLElement>(".CodeMirror-lines")!;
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

  const adapter: HelixEditorAdapter = {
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
    applyTransaction(changes, selections, primary, mode, cursor) {
      editor.operation(() => {
        for (const { from, to, insert } of [...changes].sort((a, b) => b.from - a.from)) {
          editor.replaceRange(
            insert,
            editor.posFromIndex(from),
            editor.posFromIndex(to),
            helixOrigin,
          );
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
    ...systemClipboard,
    changeTheme(theme) {
      editor.setOption("theme", options.themes?.[theme] ?? theme);
      return true;
    },
    showRecording: panel.setRecording,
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
      editor.scrollTo(left === undefined ? null : left * editor.defaultCharWidth(), y);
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
      return () => editor.operation(() => markers.forEach((marker) => marker.clear()));
    },
  };

  const engine = createHelixEngine(options.runtime, adapter, {
    config: options.config,
    init: options.init,
    globalInit: options.globalInit,
    commands: options.commands,
    externalCommands: options.externalCommands,
    shell: options.shell,
    onPrompt: panel.showPrompt,
    onStatus(event) {
      if (event.type !== "mode") {
        panel.setMessage(event.message, event.type === "error");
      }
      options.onStatus?.(event);
    },
  });

  // CodeMirror then hides the caret of the browser too.
  wrapper.classList.add("cm-helix", "cm-fat-cursor");
  drawCursors();
  // The panel takes some of the height that CodeMirror measured.
  editor.refresh();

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
    if (isTerminalKey(key)) {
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

  let pending: Array<{
    change: CodeMirror.EditorChange;
    from: number;
    to: number;
  }> = [];

  function onBeforeChange(
    _editor: CodeMirror.Editor,
    change: CodeMirror.EditorChangeCancellable,
  ) {
    if (engine.getMode() !== "insert" && directEditOrigins.has(change.origin ?? "")) {
      change.cancel();
    } else if (change.origin !== helixOrigin) {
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
      if (change.origin === helixOrigin) {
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

  editor.on("keydown", onKeyDown);
  editor.on("beforeChange", onBeforeChange);
  editor.on("changes", onChanges);
  editor.on("cursorActivity", onCursor);
  editor.on("cursorActivity", drawCursors);
  // The text of a cursor can change without moving it.
  editor.on("changes", drawCursors);
  editor.on("paste", onPaste);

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
      editor.off("changes", onChanges);
      editor.off("cursorActivity", onCursor);
      editor.off("cursorActivity", drawCursors);
      editor.off("changes", drawCursors);
      cursors.forEach((cursor) => cursor.clear());
      editor.off("paste", onPaste);
      panel.destroy();
      wrapper.classList.toggle("cm-fat-cursor", hadFatCursorClass);
      wrapper.classList.remove("cm-helix-bar-cursor");
      if (!hadRootClass) {
        wrapper.classList.remove("cm-helix");
      }
      if (originalModeAttribute === null) {
        wrapper.removeAttribute("data-helix-mode");
      } else {
        wrapper.setAttribute("data-helix-mode", originalModeAttribute);
      }
      if (text.style.paddingBottom !== originalPadding) {
        pad(originalPadding);
      }
      editor.setOption("theme", originalTheme);
      editor.setOption("selectionsMayTouch", originalSelectionsMayTouch);
      engine.destroy();
      editor.refresh();
    },
  };
}
