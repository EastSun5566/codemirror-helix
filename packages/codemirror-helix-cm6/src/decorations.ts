import {
  type EditorState,
  StateEffect,
  StateField,
  type Extension,
  type SelectionRange,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  nextGraphemeBreak,
  previousGraphemeBreak,
  type HelixMode,
} from "codemirror-helix-core";
import { helixJumpLabelElement } from "codemirror-helix-core/wasm";

export const setMode = StateEffect.define<HelixMode>();
export const modeField = StateField.define<HelixMode>({
  create: () => "normal",
  update: (mode, { effects }) =>
    effects.reduce((mode, effect) => (effect.is(setMode) ? effect.value : mode), mode),
});

class JumpLabel extends WidgetType {
  constructor(readonly label: string) {
    super();
  }

  eq(other: JumpLabel) {
    return other.label === this.label;
  }

  toDOM(view: EditorView) {
    return helixJumpLabelElement(view.contentDOM.ownerDocument, this.label);
  }
}

export const setJumpLabels = StateEffect.define<DecorationSet>();
export const jumpLabelField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(labels, { effects, docChanged }) {
    const shown = effects.find((effect) => effect.is(setJumpLabels));
    return shown ? shown.value : docChanged ? Decoration.none : labels;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function jumpLabelSet(labels: readonly { at: number; label: string }[]) {
  return Decoration.set(
    labels.map(({ at, label }) =>
      Decoration.widget({ widget: new JumpLabel(label), side: -1 }).range(at),
    ),
  );
}

/** A cursor on a line break or at the end of the document, where no character is. */
class EndCursor extends WidgetType {
  eq() {
    return true;
  }

  toDOM(view: EditorView) {
    const element = view.contentDOM.ownerDocument.createElement("span");
    element.className = "cm-helix-cursor";
    element.textContent = " ";
    return element;
  }
}

const cursorMark = Decoration.mark({ class: "cm-helix-cursor" });
const endCursor = Decoration.widget({ widget: new EndCursor(), side: 1 });

/** As in hx, the cursor is the last character of a selection that goes forward. */
export function cursorOf({ doc }: EditorState, { anchor, head }: SelectionRange) {
  if (head <= anchor) {
    return head;
  }
  const line = doc.lineAt(head);
  return head === line.from
    ? head - 1
    : line.from + previousGraphemeBreak(line.text, head - line.from);
}

function blockCursors(state: EditorState) {
  const cursors = state.selection.ranges.map((range) => {
    const from = cursorOf(state, range);
    const line = state.doc.lineAt(from);
    return from === line.to
      ? endCursor.range(from)
      : cursorMark.range(
          from,
          line.from + nextGraphemeBreak(line.text, from - line.from),
        );
  });
  return Decoration.set(cursors, true);
}

/** Draws the cursors as blocks, which a browser cannot do itself. */
export function blockCursor(insertShape: "block" | "bar"): Extension {
  const isBar = (state: EditorState) =>
    insertShape === "bar" && state.field(modeField) === "insert";
  return [
    EditorView.decorations.compute(["doc", "selection", modeField], (state) =>
      isBar(state) ? Decoration.none : blockCursors(state),
    ),
    EditorView.editorAttributes.compute([modeField], (state) => ({
      class: isBar(state) ? "" : "cm-helix-block-cursor",
    })),
  ];
}

export const helixTheme = EditorView.baseTheme({
  "&.cm-helix-block-cursor .cm-cursor": { display: "none !important" },
  ".cm-helix-cursor": { background: "#ccc" },
  "&dark .cm-helix-cursor": { background: "#777" },
  ".cm-helix-jump-label": { position: "relative" },
  ".cm-helix-jump-label > span": {
    position: "absolute",
    inset: "0 auto auto 0",
    zIndex: "2",
    color: "#1f2430",
    background: "#9ece6a",
    pointerEvents: "none",
  },
  ".cm-helix-panel": {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "0.75rem",
    minHeight: "1.75rem",
    padding: "0 0.5rem",
    fontFamily: "monospace",
  },
  ".cm-helix-mode, .cm-helix-recording, .cm-helix-selected": { fontWeight: "bold" },
  ".cm-helix-message": {
    flex: "1",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-helix-message:empty": { flex: "0" },
  ".cm-helix-position": { marginLeft: "auto" },
  ".cm-helix-error": { color: "#b00020" },
  "&dark .cm-helix-error": { color: "#ff8a80" },
  ".cm-helix-prompt-host:empty, .cm-helix-recording:empty, .cm-helix-completions:empty": {
    display: "none",
  },
  ".cm-helix-prompt-host": { flex: "4" },
  ".cm-helix-prompt label": { display: "flex", gap: "0.375rem" },
  ".cm-helix-prompt input": {
    flex: "1",
    minWidth: "0",
    padding: "0",
    border: "none",
    outline: "none",
    font: "inherit",
    color: "inherit",
    background: "transparent",
  },
  ".cm-helix-completions": {
    position: "absolute",
    bottom: "100%",
    left: "0",
    right: "0",
    boxSizing: "border-box",
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(11rem, 1fr))",
    columnGap: "1rem",
    maxHeight: "12rem",
    overflow: "auto",
    padding: "0.25rem 0.5rem",
    background: "#f5f5f5",
  },
  "&dark .cm-helix-completions": { background: "#333338" },
  ".cm-helix-completion-help": {
    gridColumn: "1 / -1",
    borderBottom: "1px solid #777",
    whiteSpace: "pre-wrap",
  },
  "&light .cm-helix-selected": { background: "#ccc" },
  "&dark .cm-helix-selected": { background: "#777" },
});
