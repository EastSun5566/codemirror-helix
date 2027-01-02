// What the bindings for CodeMirror 5 and 6 share of the browser.
import type { HelixMode, HelixPromptRequest, HelixWindow } from "./types.js";

/**
 * @internal The system clipboard. Browsers only have it on HTTPS pages and localhost, and
 * these functions then reject instead of throwing.
 */
export const systemClipboard = {
  async readClipboard() {
    if (!navigator.clipboard) {
      throw new Error("System clipboard is unavailable");
    }
    return navigator.clipboard.readText();
  },
  async writeClipboard(text: string) {
    if (!navigator.clipboard) {
      throw new Error("System clipboard is unavailable");
    }
    await navigator.clipboard.writeText(text);
  },
};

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

/** Whether a terminal reports the key, unlike a lone modifier or keys such as Cmd-C. */
export function isTerminalKey(key: string) {
  return !/(^|-)((Shift|Control|Alt|Meta)$|Meta-)/u.test(key);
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

export interface HelixPanel {
  readonly element: HTMLElement;
  setMode(mode: HelixMode): void;
  setMessage(text: string, error?: boolean): void;
  setRecording(register?: string): void;
  /** `before` is the text of the line before the cursor. */
  setPosition(line: number, before: string): void;
  showPrompt(request: HelixPromptRequest): void;
  destroy(): void;
}

const graphemes = new Intl.Segmenter();

/** @internal The status line and the prompts of both editors. */
export function createHelixPanel(doc: Document, focusEditor: () => void): HelixPanel {
  const create = <K extends keyof HTMLElementTagNameMap>(tag: K, name: string) => {
    const element = doc.createElement(tag);
    element.className = `cm-helix-${name}`;
    return element;
  };
  const element = create("div", "panel");
  const mode = create("span", "mode");
  mode.setAttribute("aria-label", "Helix mode");
  const message = create("span", "message");
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  message.setAttribute("aria-atomic", "true");
  const host = create("div", "prompt-host");
  const recording = create("span", "recording");
  const position = create("span", "position");
  element.append(mode, message, host, recording, position);

  /** Removes the open prompt without telling the engine. */
  let closePrompt: (() => void) | undefined;

  function showPrompt(request: HelixPromptRequest) {
    closePrompt?.();
    const { history = [], commands = [] } = request;
    const prompt = create("form", "prompt");
    const label = doc.createElement("label");
    const input = doc.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = request.initialValue;
    label.append(request.label, input);
    prompt.append(label);
    const popup = create("div", "completions");
    const help = create("div", "completion-help");
    // Keep the focus in the prompt.
    popup.addEventListener("mousedown", (event) => event.preventDefault());
    host.replaceChildren(prompt, popup);

    let entry: number | undefined;
    let options: HTMLElement[] = [];
    let selected: number | undefined;
    let readingRegister = false;

    function showHelp() {
      const name = input.value.split(/\s/u)[0];
      const command = commands.find(
        (command) => command.name === name || command.aliases.includes(name),
      );
      const aliases = command?.aliases.length
        ? `\nAliases: ${command.aliases.join(", ")}`
        : "";
      help.textContent = command ? `${command.help}${aliases}`.trim() : "";
      popup.replaceChildren(...(help.textContent ? [help] : []), ...options);
    }

    function complete() {
      const { value } = input;
      selected = undefined;
      options = commands
        .filter(({ name, aliases }) =>
          [name, ...aliases].some((known) => known.startsWith(value)),
        )
        .map(({ name }) => {
          const option = create("span", "completion");
          option.textContent = name;
          return option;
        });
      showHelp();
    }

    function select(step: number) {
      if (!options.length) {
        return;
      }
      const from = selected ?? (step > 0 ? -1 : 0);
      if (selected !== undefined) {
        options[selected].classList.remove("cm-helix-selected");
      }
      selected = (from + step + options.length) % options.length;
      const option = options[selected];
      option.classList.add("cm-helix-selected");
      input.value = option.textContent!;
      showHelp();
      option.scrollIntoView({ block: "nearest" });
      request.onInput(input.value);
    }

    function close() {
      closePrompt = undefined;
      host.replaceChildren();
    }
    closePrompt = close;

    function edited(recalled?: boolean) {
      complete();
      request.onInput(input.value, recalled);
    }

    input.addEventListener("input", () => edited());
    input.addEventListener("blur", () => {
      // Keep the prompt while another window has the focus.
      if (closePrompt === close && doc.hasFocus()) {
        close();
        request.onCancel();
      }
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) {
        return;
      }
      const key = normalizeHelixKey(event);
      if (readingRegister) {
        if (!isTerminalKey(key)) {
          return;
        }
        readingRegister = false;
        if (event.key.length === 1) {
          const text = request.readRegister?.(event.key) ?? "";
          const { selectionStart, selectionEnd } = input;
          input.setRangeText(text, selectionStart!, selectionEnd!, "end");
          edited();
        }
      } else if (key === "Ctrl-r" && request.readRegister) {
        readingRegister = true;
      } else if (["ArrowUp", "Ctrl-p", "ArrowDown", "Ctrl-n"].includes(key)) {
        if (history.length) {
          // As in hx, going forward first starts at the oldest entry.
          entry =
            key === "ArrowUp" || key === "Ctrl-p"
              ? Math.min((entry ?? -1) + 1, history.length - 1)
              : Math.max((entry ?? history.length) - 1, 0);
          input.value = history[entry];
          edited(true);
        }
      } else if (key === "Tab" || key === "Shift-Tab") {
        select(key === "Tab" ? 1 : -1);
      } else if (key === "Escape" || key === "Ctrl-c") {
        close();
        focusEditor();
        request.onCancel();
      } else {
        return;
      }
      event.preventDefault();
    });
    // The keyboard of a phone can submit without a key event.
    prompt.addEventListener("submit", (event) => {
      event.preventDefault();
      // As in hx, the next key already belongs to the editor.
      close();
      focusEditor();
      request.onSubmit(input.value);
    });
    complete();
    input.focus();
  }

  return {
    element,
    setMode(value) {
      mode.textContent = value.toUpperCase();
    },
    setMessage(text, error = false) {
      message.textContent = text;
      message.classList.toggle("cm-helix-error", error);
    },
    setRecording(register) {
      recording.textContent = register === undefined ? "" : `[${register}]`;
    },
    setPosition(line, before) {
      position.textContent = `${line}:${[...graphemes.segment(before)].length + 1}`;
    },
    showPrompt,
    destroy() {
      closePrompt?.();
      element.remove();
    },
  };
}
