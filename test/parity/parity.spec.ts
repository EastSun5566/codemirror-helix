import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Key } from "webdriverio";
import { parts } from "./wdio.conf.ts";
import type CodeMirror from "codemirror";
import type { EditorView } from "@codemirror/view";
import type { HelixConfig, HelixKeyBindings } from "codemirror-helix-core";
import type { HelixCm6Controller } from "@eastsun5566/codemirror-helix-cm6";

declare global {
  interface Window {
    helixParity: {
      cm5: CodeMirror.Editor;
      cm6: EditorView;
      calls: [name: string, argument: unknown][];
      reset(
        text: string,
        cursor: number,
        wrapWidth?: number,
        language?: string,
        scrolloff?: number,
        keys?: HelixConfig["keys"],
      ): void;
      controller(name: "cm5" | "cm6"): HelixCm6Controller;
    };
  }
}

interface Fixture {
  text: string;
  start: readonly [number, number];
  keys: string | readonly string[];
  register?: string;
  yank?: readonly string[];
  wrapWidth?: number;
  language?: "json" | "javascript" | "typescript" | "tsx";
  syntaxFragment?: string;
  window?: { rows: number; scrolloff?: number; scrollAtCursorLine?: boolean };
  jumpLabel?: string;
  /** The `[keys]` section of the config. */
  bindings?: HelixConfig["keys"];
}

const words = "one two three\n";
const lines = "alpha\n  beta\n \n🙂 gamma\nomega\n";
const indented = "root\n  inside\nnext\n";
const navigation = "alpha\n  beta 🙂 end\n\n  gamma\nomega\n";
const wrapped = "one two three four five six seven eight nine ten\nsecond line\nlast\n";
const separators = "a,b,c,,d\nnext, end\n";
const paragraphs = "alpha, beta\nfirst\n\nsecond 🙂\n   \n\n\nthird\nlast";
const viewportText = Array.from(
  { length: 32 },
  (_, i) => `line${i} alpha beta gamma\n`,
).join("");
const windowed = { rows: 8, scrolloff: 0 };
const scrolled = { ...windowed, scrollAtCursorLine: true };
const columns = "zero ab\nx\nnext ab\nlast ab\n";
const multiLines = "alpha\nbravo\ncharl\ndelta\nechoo\nfoxtt\n";
const adjacent = ["%", "s", "x", "|", "y", "|", "z", "Enter"];
const table = "a = 1\nlong = 22\nmid = 3 = 4\n";
const equals = ["%", "s", "=", "Enter"];
const eachField = ["%", "s", "\\", "S", "+", "Enter"];
const eachWord = ["%", "s", "\\", "w", "+", "Enter"];
const numbers = "7 -1 0x0f\n1_000 é 99\n";
const branches = ["r", "a", "l", "r", "b", "u", "l", "l", "r", "c"];
const margins = { rows: 12 };
// These lines wrap at the same words with and without the marker that hx adds.
const longLines = Array.from(
  { length: 10 },
  (_, i) => `row${i} one two three fourteen sixteen\n`,
).join("");
// A motion to a window row after each scroll shows which row is at the top.
const scrolling: Fixture[] = [
  ["Ctrl-d"],
  ["Ctrl-d", "Ctrl-d", "g", "t"],
  ["Ctrl-d", "Ctrl-d", "Ctrl-u", "g", "b"],
  ["Ctrl-f"],
  ["Ctrl-f", "Ctrl-f", "g", "b"],
  ["PageDown", "PageDown", "PageUp", "g", "t"],
  ["v", "Ctrl-d"],
  ["v", "Ctrl-f", "g", "b"],
  ["5", "z", "j", "g", "t"],
  ["z", "5", "j", "3", "z", "k", "g", "t"],
  ["Ctrl-f", "z", "b", "g", "t"],
  ["Ctrl-f", "z", "z", "g", "t"],
  ["Ctrl-f", "z", "t", "g", "b"],
  ["z", " ", "z", "Ctrl-f", "z", "Backspace", "g", "t"],
  ["Z", "j", "3", "j", "x", "k", "Escape", "l", "g", "t"],
  ["v", "Z", "j", "Escape", "l"],
  ["z", "Escape", "l"],
  ["z", "/", ..."line2", "Enter", "z", "n"],
].flatMap((keys) =>
  [windowed, margins].map((window) => ({
    text: viewportText,
    start: [1, 3] as const,
    keys,
    window,
  })),
);
const roomy = { rows: 16 };
// Every key keeps the scroll margins and searches centre a match out of view.
const following: Fixture[] = [
  ["1", "2", "j", "g", "t"],
  ["2", "0", "G", "g", "t"],
  ["2", "0", "G", "8", "k", "g", "t"],
  ["v", "2", "0", "j", "g", "t"],
  ["g", "e", "g", "t"],
  ["g", "e", "6", "k", "g", "t"],
  ["g", "e", "z", "t", "g", "c"],
  ["Ctrl-f", "Ctrl-f", "Ctrl-f", "g", "t"],
  ["Ctrl-f", "Ctrl-f", "Ctrl-f", "Ctrl-b", "g", "t"],
  ["/", ..."line25", "Enter", "g", "t"],
  ["/", ..."line25", "Escape", "g", "b"],
  ["/", ..."line1", "Enter", "4", "n", "g", "t"],
  ["2", "5", "G", "?", ..."line3", "Enter", "g", "b"],
  ["2", "0", "G", "x", "d", "u", "g", "t"],
  ["2", "0", "G", "%", "d", "u", "g", "t"],
  ["2", "0", "G", "x", "g", "t"],
  ["2", "0", "G", "3", "x", "g", "t"],
  ["3", "0", "G", "o", "x", "Escape", "g", "t"],
  ["i", "PageDown", "x", "Escape", "g", "t"],
  ["i", "PageDown", "PageDown", "PageUp", "x", "Escape", "g", "b"],
  ["1", "1", "G", "i", "Enter", "Enter", "Enter", "Escape", "g", "t"],
].flatMap((keys) =>
  [windowed, roomy].map((window) => ({
    text: viewportText,
    start: [1, 3] as const,
    keys,
    window,
  })),
);
const pairs = 'foo bar\n  \nfoo(baz)\n"q" end\n';
// `.` repeats the last insertion.
const repeating: Fixture[] = [
  ...[
    [".", "l"],
    ["v", ".", "l"],
    ["i", "X", "Escape", "j", "."],
    ["a", "X", "Y", "Escape", "j", "."],
    ["i", "X", "Escape", "3", "."],
    ["a", "X", "Escape", "3", ".", "u"],
    ["a", "X", "Escape", "3", ".", "u", "U"],
    ["I", "X", "Escape", "j", "."],
    ["A", "X", "Escape", "j", "."],
    ["o", "X", "Escape", "."],
    ["2", "o", "X", "Escape", "."],
    ["O", "X", "Escape", "2", "."],
    ["o", "Escape", "2", "."],
    ["e", "c", "X", "Escape", "j", "b", "."],
    ["x", "c", "X", "Escape", "j", "x", "."],
    ["x", "c", "X", "Escape", "j", "x", "2", "."],
    ["x", "Alt-c", "X", "Escape", "j", "x", "."],
    ["v", "l", "c", "X", "Escape", "j", "v", "l", "l", "."],
    ["i", "(", "x", ")", "Escape", "j", "."],
    ["a", "'", "Escape", "g", "l", "."],
    ["i", "a", "b", "Backspace", "c", "Escape", "j", "."],
    ["i", "Backspace", "X", "Escape", "j", "l", "l", "."],
    ["a", "X", "Ctrl-w", "Y", "Escape", "j", "."],
    ["i", "X", "ArrowLeft", "Y", "Escape", "j", "."],
    ["i", "X", "Enter", "Y", "Escape", "j", "."],
    ["i", "X", "Home", "Y", "End", "Z", "Escape", "j", "."],
    ["i", "X", "Ctrl-s", "Y", "Escape", "j", "2", ".", "u"],
    ["i", " ", "你", "é", "Escape", "j", "."],
    ["i", "Paste:XY", "Escape", "j", "."],
    ["i", "a", "Paste:XY", "b", "Escape", "j", "."],
    ["C", "i", "X", "Escape", "j", "."],
    ["i", "X", "Escape", "C", "l", "."],
    ["i", "X", "Escape", "Escape", "d", "."],
    ["i", "X", "Escape", "z", ".", "l"],
    ["i", "X", "Escape", "g", ".", "l"],
    ["i", "X", "Escape", "f", ".", "l"],
    ["i", "X", "Escape", "Z", ".", "l"],
    ["i", "h", "Enter", "Tab", "e", "Escape", "Z", ".", "l"],
  ].map((keys): Fixture => ({ text: lines, start: [1, 2], keys })),
  ...[
    ['"', "a", "c", "X", "Escape", "w", ".", "g", "g"],
    ["c", "X", "Escape", "w", '"', "a", ".", "y"],
  ].map((keys): Fixture => ({ text: words, start: [1, 1], keys, register: "a" })),
  { text: words, start: [1, 1], keys: ["c", "X", "Escape", "w", "."] },
  { text: "", start: [1, 1], keys: ["i", "X", "Escape", "2", "."] },
  { text: "one", start: [1, 3], keys: ["a", "X", "Escape", "2", "."] },
  {
    text: viewportText,
    start: [1, 3],
    keys: ["i", "j", "t", "x", "Escape", "2", "0", "G", "Z", ".", "g", "t"],
    window: windowed,
  },
  {
    text: viewportText,
    start: [1, 3],
    keys: ["i", "PageDown", "x", "Escape", "2", ".", "g", "t"],
    window: windowed,
  },
];
const script = "let a = 1;\n  let b = 2;\n\nlet c = 3;\n";
// The Space menu. Neither side uses the system clipboard here.
const spacing: Fixture[] = [
  ...[
    ["w", " ", "y", "w", " ", "p"],
    ["w", " ", "y", "w", " ", "P"],
    ["w", " ", "y", "w", "3", " ", "p", "u"],
    ["w", " ", "y", "w", " ", "3", "p"],
    ["w", " ", "y", "w", " ", "R"],
    ["w", " ", "y", "w", " ", "2", "R"],
    ["x", " ", "y", "g", "e", " ", "p"],
    ["v", "l", " ", "y", "l"],
    ["v", "l", " ", "Y", "l"],
    [...eachWord, " ", "y"],
    [...eachWord, " ", "Y"],
    [...eachWord, " ", "y", " ", "p"],
    [...eachWord, " ", "y", "l", " ", "R"],
    [...eachWord, " ", "y", ",", " ", "p"],
    [...eachWord, '"', "+", "y", '"', "+", "P"],
    [...eachWord, " ", "Y", " ", "p"],
    ["w", '"', "a", " ", "y", "w", '"', "a", " ", "p"],
    [" ", "Escape", "w", " ", "y"],
    ["3", " ", "Escape", "w", " ", "y"],
  ].map((keys): Fixture => ({
    text: "one two three\n",
    start: [1, 1],
    keys,
    register: "+",
  })),
  { text: words, start: [1, 1], keys: ["w", " ", "x", "d"] },
  { text: words, start: [1, 1], keys: ["w", " ", "w", "n", "Escape", "d"] },
  { text: words, start: [1, 1], keys: ["w", "Ctrl-w", "Escape", "d"] },
  { text: words, start: [1, 1], keys: [" ", "c"] },
  { text: words, start: [1, 1], keys: ["w", " ", "C", "l"] },
  { text: words, start: [1, 1], keys: ["w", " ", "Alt-c"] },
  ...[
    [" ", "c"],
    [" ", "c", " ", "c"],
    ["w", " ", "C"],
    ["w", " ", "C", " ", "C"],
    ["w", " ", "C", " ", "c"],
    ["w", " ", "C", "Ctrl-c"],
    ["x", "x", " ", "c"],
    ["%", " ", "c", "u"],
    ["%", " ", "C"],
    ["%", " ", "C", " ", "c"],
    ["%", " ", "Alt-c", " ", "Alt-c"],
    ["%", "Alt-s", " ", "C"],
    ["%", "Alt-s", "_", " ", "C", " ", "c"],
    ["v", "l", " ", "c", "l"],
  ].map((keys): Fixture => ({
    text: script,
    start: [1, 1],
    keys,
    language: "javascript",
  })),
];
const saves = (count: number) =>
  Array.from({ length: count }, () => ["l", "Ctrl-s"]).flat();
const jumping: Fixture[] = [
  ...[
    ["Ctrl-o"],
    ["Ctrl-i"],
    ["Tab"],
    ["g", "e", "Ctrl-o"],
    ["g", "e", "Ctrl-o", "Ctrl-o"],
    ["g", "e", "Ctrl-o", "Ctrl-i"],
    ["g", "e", "Ctrl-o", "Tab"],
    ["g", "e", "Ctrl-o", "Ctrl-i", "Ctrl-i"],
    ["g", "e", "k", "Ctrl-o", "Ctrl-i"],
    ["g", "g", "Ctrl-o"],
    ["3", "g", "g", "Ctrl-o"],
    ["3", "G", "Ctrl-o"],
    ["G", "Ctrl-o"],
    ["3", "G", "4", "G", "5", "G", "2", "Ctrl-o"],
    ["3", "G", "4", "G", "5", "G", "3", "Ctrl-o", "2", "Ctrl-i"],
    ["3", "G", "4", "G", "5", "G", "4", "Ctrl-o"],
    ["3", "G", "4", "G", "5", "G", "3", "Ctrl-o", "4", "Ctrl-i"],
    ["3", "G", "4", "G", "Ctrl-o", "Ctrl-o", "5", "G", "Ctrl-o", "Ctrl-i", "Ctrl-i"],
    ["3", "G", "4", "G", "Ctrl-o", "2", "G", "Ctrl-o", "Ctrl-o"],
    ["w", "Ctrl-s", "j", "Ctrl-o"],
    ["w", "Ctrl-s", "Ctrl-s", "j", "Ctrl-s", "Ctrl-o", "Ctrl-o"],
    ["w", "Ctrl-s", "Ctrl-o"],
    ["Ctrl-s", "w", "Ctrl-s", "Ctrl-o", "Ctrl-i"],
    ["w", "Alt-;", "Ctrl-s", "g", "e", "Ctrl-o"],
    ["%", "s", "a", "Enter", ")", "Ctrl-s", ",", "g", "e", "2", "Ctrl-o"],
    ["%", "s", "a", "Enter", "g", "e", "Ctrl-o"],
    ["/", "g", "a", "Enter", "Ctrl-o"],
    ["/", "g", "a", "Enter", "n", "Ctrl-o"],
    ["/", "g", "a", "Escape", "Ctrl-o"],
    ["/", "z", "z", "Enter", "j", "Ctrl-o"],
    ["/", "[", "Enter", "j", "Ctrl-o"],
    ["/", "g", "a", "Enter", "g", "g", "/", "Enter", "Ctrl-o", "Ctrl-o"],
    ["%", "s", "a", "Enter", "Ctrl-o"],
    ["%", "S", "a", "Enter", "Ctrl-o"],
    ["%", "Alt-s", "K", "a", "Enter", "Ctrl-o"],
    ["%", "Alt-s", "Alt-K", "a", "Enter", "Ctrl-o"],
    ["v", "l", "l", "g", "e", "Ctrl-o"],
    ["v", "l", "g", "e", "Ctrl-o", "Ctrl-i", "l"],
    ["v", "l", "Ctrl-s", "Escape", "g", "e", "Ctrl-o", "l"],
    // Edits move the saved selections.
    ["j", "w", "Ctrl-s", "g", "g", "x", "d", "Ctrl-o"],
    ["j", "w", "Ctrl-s", "x", "d", "g", "e", "2", "Ctrl-o"],
    ["j", "w", "Ctrl-s", "x", "d", "u", "g", "e", "2", "Ctrl-o"],
    ["j", "w", "Ctrl-s", "g", "g", "x", "d", "u", "U", "Ctrl-o"],
    ["j", "w", "Ctrl-s", "g", "g", "x", "d", "d", "2", "u", "Ctrl-o"],
    ["w", "Ctrl-s", "i", "X", "Y", "Escape", "g", "e", "2", "Ctrl-o"],
    ["w", "Ctrl-s", "a", "X", "Backspace", "Escape", "g", "e", "2", "Ctrl-o"],
    ["w", "Ctrl-s", "i", "X", "Ctrl-s", "Y", "Escape", "g", "e", "2", "Ctrl-o"],
    ["j", "w", "Ctrl-s", "g", "g", "i", "X", "Escape", ".", "Ctrl-o"],
    [
      "j",
      "Ctrl-s",
      "g",
      "g",
      "x",
      "d",
      "u",
      "w",
      "d",
      "2",
      "Alt-u",
      "g",
      "e",
      "Ctrl-o",
      "Ctrl-o",
    ],
    ["j", "Ctrl-s", "g", "g", "x", "y", "p", "P", "2", "u", "2", "U", "Ctrl-o"],
    // The list keeps 30 entries.
    [...saves(33), "g", "e", "2", "9", "Ctrl-o"],
    [...saves(33), "3", "0", "Ctrl-o"],
    [...saves(33), "3", "1", "Ctrl-o"],
    [...saves(30), "l", "3", "0", "Ctrl-o"],
  ].map((keys): Fixture => ({
    text: "alpha beta gamma delta epsilon\n  beta 🙂 end\n\n  gamma\nomega\n",
    start: [1, 1],
    keys,
  })),
  ...[
    ["g", "e", "Ctrl-o", "g", "t"],
    ["3", "0", "G", "Ctrl-o", "g", "t"],
    ["2", "G", "Ctrl-o", "g", "t"],
    ["2", "0", "G", "Ctrl-o", "Ctrl-i", "g", "t"],
  ].flatMap((keys): Fixture[] => [
    { text: viewportText, start: [12, 4], keys, window: scrolled },
    { text: viewportText, start: [12, 4], keys, window: margins },
  ]),
];
const typed = (command: string, end = "Enter") => [":", ...command, end];
const commanding: Fixture[] = [
  ...[
    typed("3"),
    typed("goto 3"),
    typed("g 3"),
    typed("goto  3 "),
    typed("3 "),
    typed("+3"),
    typed("0"),
    typed("99"),
    typed("99999999999"),
    typed("goto"),
    typed("goto x"),
    typed("goto 3 4"),
    typed("goto '3'"),
    typed("3x"),
    typed("3", "Escape"),
    typed("goto 3", "Escape"),
    typed("goto x", "Escape"),
    typed("goto 3x", "Escape"),
    // hx keeps the previewed line once the text is no longer a command.
    typed("3x", "Escape"),
    [":", "3", "Backspace", "Escape"],
    [":", "3", "Backspace", "4", "Enter", "Ctrl-o"],
    [":", ..."goto 3", "Backspace", "Escape"],
    [":", ..."goto 3", "Backspace", "4", "Enter", "Ctrl-o"],
    [":", "3", "Backspace", "Escape", "l", ...typed("4"), "Ctrl-o"],
    [...typed("3"), "Ctrl-o"],
    [...typed("3"), "Ctrl-o", "Ctrl-i"],
    [...typed("3", "Escape"), "g", "e", "Ctrl-o", "Ctrl-o"],
    [...typed("0"), "l", "Ctrl-o"],
    [...typed("goto x"), "l", "Ctrl-o"],
    [...typed("goto 3 4"), "Ctrl-o"],
    [...typed("3"), ...typed("4"), "2", "Ctrl-o"],
    ["v", "l", ...typed("3")],
    ["v", "l", ...typed("3"), "Ctrl-o"],
    ["v", "l", ...typed("3", "Escape"), "l"],
    ["%", "s", "a", "Enter", ")", ...typed("3")],
    ["%", "s", "a", "Enter", ")", ...typed("3"), "Ctrl-o"],
    ["%", "s", "a", "Enter", ")", ...typed("3", "Escape"), "d"],
    ["2", ...typed("3"), "l"],
    ["w", '"', ":", "y", "w", '"', ":", "p"],
    [...typed("3"), "x", "d", "u"],
    // The history is in the `:` register.
    [...typed("3"), "g", "g", ":", "Enter"],
    [...typed("3"), "g", "g", ":", "Enter", "Ctrl-o"],
    [":", "Enter", "l"],
    // The next key belongs to the editor again, whatever became of the command.
    [...typed("nope"), "l"],
    [":", "n", "Escape", "l"],
    [":", "ArrowUp", "3", "Enter"],
    [...typed("3"), ...typed("4"), "g", "g", ":", "ArrowUp", "Enter"],
    [...typed("3"), ...typed("4"), "g", "g", ":", "ArrowUp", "ArrowUp", "Enter"],
    [
      ...typed("3"),
      ...typed("4"),
      "g",
      "g",
      ":",
      "ArrowUp",
      "ArrowUp",
      "ArrowUp",
      "ArrowDown",
      "Escape",
      "l",
    ],
    [...typed("3"), ...typed("4"), "g", "g", ":", "5", "ArrowUp", "ArrowUp", "Enter"],
    [...typed("goto x"), ...typed("4"), "g", "g", ":", "ArrowUp", "ArrowUp", "Enter"],
    // Going through the history first restores the previous selection.
    [...typed("goto x"), "g", "g", "l", ":", "4", "ArrowUp", "Enter"],
    [...typed("4"), "g", "g", ":", "ArrowUp", "Backspace", "3", "Enter", "Ctrl-o"],
    ["/", "m", "Enter", "/", "p", "Enter", "g", "e", "/", "ArrowUp", "ArrowUp", "Enter"],
    ["/", "m", "Enter", "g", "g", "/", "ArrowUp", "Escape", "l"],
    ["/", "m", "Enter", "%", "s", "ArrowUp", "Enter", "d"],
    ["w", '"', "a", "y", '"', "a", "/", "ArrowUp", "Enter"],
  ].map((keys): Fixture => ({ text: lines, start: [2, 4], keys })),
  ...[
    [...typed("30"), "g", "t"],
    [...typed("2"), "g", "t"],
    [...typed("30", "Escape"), "g", "t"],
    [...typed("30"), "Ctrl-o", "g", "t"],
    [":", "3", "0", "Backspace", "Enter", "g", "b"],
  ].flatMap((keys): Fixture[] => [
    { text: viewportText, start: [12, 4], keys, window: scrolled },
    { text: viewportText, start: [12, 4], keys, window: margins },
  ]),
];
// `"@p` shows the text that hx stores for the recorded keys.
const showMacro = ["g", "e", '"', "@", "p"];
const recording: Fixture[] = [
  ...[
    ["Q", "w", "d", "Q", "q"],
    ["Q", "w", "d", "Q", "2", "q"],
    ["Q", "w", "d", "Q", "q", "u"],
    ["Q", "w", "d", "Q", "q", "q", "u", "u", "U"],
    ["Q", "Q", "q", "l"],
    ["Q", "l", "Q", "Q", "Q", "q", "l"],
    ["q", "l"],
    ['"', "a", "Q", "w", "d", "Q", '"', "a", "q"],
    ['"', "a", "Q", "l", "Q", "q", "d"],
    ['"', "a", "Q", "l", '"', "a", "Q", '"', "b", "p", '"', "a", "p"],
    ['"', "_", "Q", "l", "Q", '"', "_", "q", "d"],
    // A macro may replay another one, but not itself.
    ['"', "a", "Q", "l", "Q", '"', "b", "Q", "3", '"', "a", "q", "d", "Q", '"', "b", "q"],
    ["Q", "l", "q", "d", "Q", "q"],
    ["Q", "l", "Q", "Q", "q", "d", "Q", "u", "q"],
    // The count and the register of the macro do not reach its first key.
    ["Q", "l", "Q", "3", "q", "d"],
    ["Q", "l", "Q", "3", '"', "@", "q", "d"],
    ["Q", "l", "Q", '"', "@", "3", "q", "d"],
    ["y", "3", '"', '"', "p"],
    ['"', "a", "y", '"', "a", '"', "Escape", "p"],
    ["Q", "2", "Q", "q", "l", "d"],
    ["Q", "2", "l", "d", "Q", "2", "q"],
    ["Q", '"', "a", "Q", "q", "y", '"', "a", "p"],
    ["Q", "f", "a", "d", "Q", "q"],
    ["Q", "m", "i", "w", "d", "Q", "w", "q"],
    ["Q", "g", "e", "Q", "g", "g", "q", "x", "d"],
    ["Q", "v", "l", "l", "Escape", "d", "Q", "q"],
    ["v", "Q", "l", "Q", "q", "q", "d"],
    // Typed text, with the keys that edit it.
    ["Q", "i", "x", "y", "Escape", "Q", "q"],
    ["Q", "i", "x", "y", "Escape", "Q", "2", "q", "u"],
    ["Q", "i", "x", "y", "Escape", "Q", "l", "q", "l", "."],
    ["Q", "i", "a", "Backspace", "b", "Enter", "c", "Escape", "Q", "q", ...showMacro],
    ["Q", "A", " ", "<", "-", ">", "é", "Escape", "j", "Q", "q", ...showMacro],
    ["Q", "A", "(", "x", ")", "Tab", "Escape", "j", "Q", "q", ...showMacro],
    ["Q", "o", "x", "ArrowLeft", "y", "Ctrl-w", "z", "Escape", "Q", "q", ...showMacro],
    ["Q", "i", "x", "Delete", "End", "y", "Home", "z", "Escape", "Q", "q", ...showMacro],
    ["Q", "i", "x", "Q", "Escape", "Q", "q"],
    ["Q", "c", "x", "Paste:Y", "Escape", "Q", "q", ...showMacro],
    ["%", "s", "a", "Enter", "Q", "i", "x", "Escape", "Q", "q"],
    // Prompts.
    ["Q", "/", "m", "Enter", "d", "Q", "q", ...showMacro],
    ["Q", "/", "m", "a", "Backspace", "Enter", "Q", "q", "d"],
    ["Q", "/", "m", "Escape", "l", "Q", "q", "d", ...showMacro],
    ["Q", "%", "s", "a", "Enter", "d", "Q", "u", "q"],
    ["Q", "x", "s", "[", "a", "e", "]", "Enter", "c", "o", "Escape", "Q", "j", "q"],
    ["Q", ...typed("3"), "d", "Q", "g", "g", "q", ...showMacro],
    ["Q", ...typed("goto 4", "Escape"), "l", "Q", "q", "d"],
    ["Q", ...typed("goto x"), "l", "Q", "q", "d"],
    [...typed("3"), "Q", ":", "Enter", "Q", ...showMacro],
    // The last keys leave a prompt or Insert mode open.
    ["Q", "/", "m", "Q", "Enter", "Q", "d"],
    // Registers written by other commands.
    ["%", "s", "p", "Enter", '"', "@", "y", ";", "q", "l"],
    ["%", "s", "a", "Enter", '"', "@", "y", ",", "q", "l"],
    // The clipboard is read before the replay goes on.
    ["w", " ", "y", "Q", "l", " ", "p", "l", "d", "Q", "q"],
    ["Q", " ", "y", "l", " ", "P", "Q", "3", "q"],
    ["Q", "Alt-;", "Ctrl-a", "Alt-C", "Shift-Tab", "PageDown", "Q", ...showMacro],
  ].map((keys): Fixture => ({ text: lines, start: [1, 1], keys })),
  // Text in the document may hold a macro as well.
  ...[
    "wd",
    "w<d>",
    "i<lt>x<minus>y-z<gt><esc>",
    "i a<space>b<ret>c<esc>",
    "ix<S-a><esc>",
    "ix<left>y<C-w>z<esc>",
    "l<foo>",
    "l<",
    "l>",
    "l<foo>w>",
    "<C-C-a>",
    "<X-a>",
    "<F99>",
    "<C-->",
    "i<-><esc>",
    "/ree<ret>d",
    "%s[aeiou]<ret>d",
    ":2<ret>d",
    "%<A-s>I🙂<esc>",
  ].map((text): Fixture => ({
    text: `${text}\none two three\nfour\n`,
    start: [1, 1],
    keys: ["g", "l", "v", "g", "h", '"', "@", "y", "Escape", "j", "q"],
  })),
  // The keys after the replay finish a command that the macro leaves open.
  ...[
    ["f", "e", "d"],
    ["2", "l", "d"],
    ["m", "i", "w", "d"],
    ["ix", "y", "Escape"],
    ["/re", "e", "Enter", "d"],
    [":", "3", "Enter", "d"],
  ].map(([macro, ...keys]): Fixture => ({
    text: `${macro}\none two three\nfour\n`,
    start: [1, 1],
    keys: ["g", "l", "v", "g", "h", '"', "@", "y", "Escape", "j", "q", ...keys],
  })),
  ...[
    ["Q", "Ctrl-d", "g", "t", "Q", "q"],
    ["Q", "z", "t", "Q", "8", "j", "q", "g", "t"],
  ].map((keys): Fixture => ({
    text: viewportText,
    start: [12, 4],
    keys,
    window: scrolled,
  })),
];
const fromRegister: Fixture[] = [
  ["w", '"', "a", "y", "g", "e", "i", "Ctrl-r", "a", "Escape"],
  ["y", "w", "i", "x", "Ctrl-r", '"', "y", "Escape"],
  ["y", "w", "a", "x", "Ctrl-r", '"', "y", "Escape"],
  ["x", "y", "j", "i", "x", "Ctrl-r", '"', "y", "Escape"],
  ["y", "j", "i", "x", "Ctrl-r", '"', "y", "Escape", "u"],
  ["y", "j", "i", "x", "Ctrl-r", '"', "y", "Escape", "u", "u"],
  ["y", "j", "i", "x", "Ctrl-r", '"', "y", "Escape", "u", "u", "u"],
  ["y", "j", "i", "x", "Ctrl-r", '"', "Escape", "u", "U"],
  // A key without a character only cancels the command.
  ["y", "i", "x", "Ctrl-r", "Escape", '"', "y", "Escape"],
  ["y", "i", "x", "Ctrl-r", "Enter", "y", "Escape"],
  ["y", "i", "x", "Ctrl-r", "Backspace", "y", "Escape"],
  ["y", "i", "x", "Ctrl-r", "Tab", "y", "Escape"],
  ["i", "x", "Ctrl-r", "Ctrl-r", "y", "Escape"],
  ["w", '"', "a", "y", "i", "Ctrl-r", "Alt-a", "Escape"],
  ["w", '"', "a", "y", "i", "Ctrl-r", "Ctrl-a", "Escape"],
  ["i", "x", "Ctrl-r", "z", "y", "Escape", "u"],
  ["i", "x", "Ctrl-r", "_", "y", "Escape"],
  // Several selections, with fewer values than cursors and with more.
  [
    "%",
    "s",
    "a",
    "Enter",
    "y",
    "%",
    "s",
    "m",
    "|",
    "g",
    "Enter",
    "i",
    "Ctrl-r",
    '"',
    "Escape",
  ],
  ["y", "%", "s", "m", "Enter", "i", "Ctrl-r", '"', "x", "Escape"],
  ["%", "s", "a", "Enter", "i", "Ctrl-r", "#", ":", "Escape"],
  ["%", "s", "e", "t", "a", "|", "o", "m", "Enter", "a", "Ctrl-r", ".", ":", "Escape"],
  ["%", "s", "a", "Enter", '"', "#", "p"],
  ["w", '"', ".", "p"],
  ["%", "s", "a", "Enter", '"', "#", "R"],
  ['"', ".", "q", "d"],
  // The value of the system clipboard.
  ["w", " ", "y", "j", "i", "x", "Ctrl-r", "+", "Escape"],
  // hx repeats the command without the register, and the next key names one.
  ["y", "i", "x", "Ctrl-r", '"', "y", "Escape", "j", ".", '"'],
  ["y", "i", "x", "Ctrl-r", '"', "y", "Escape", "j", ".", "l", "l"],
  ["y", "i", "x", "Ctrl-r", '"', "y", "Escape", "j", ".", "Escape", "l"],
  ["y", "i", "x", "Ctrl-r", '"', "y", "Escape", "j", "2", ".", '"', "u"],
  ["y", "i", "x", "Ctrl-r", '"', "y", "Escape", "j", ".", '"', ".", "l"],
  ["y", "Q", "i", "x", "Ctrl-r", '"', "Escape", "Q", "l", "q", ...showMacro],
  ["y", "i", "Ctrl-r", "Paste:Z", '"', "Escape"],
  ["w", '"', "Alt-a", "y", '"', "a", "p"],
].map((keys): Fixture => ({ text: lines, start: [1, 2], keys }));
const shell = (key: string, command: string) => [key, ...command, "Enter"];
const shelling = [
  [...shell("!", "echo hi"), "l"],
  ["w", ...shell("!", "echo hi"), "u"],
  ["w", ...shell("Alt-!", "echo hi"), "d"],
  ["x", ...shell("!", "echo hi")],
  ["x", ...shell("Alt-!", "echo hi")],
  ["C", "C", ...shell("!", "printf 'a\\nb'")],
  ["%", "s", "a", "|", "e", "Enter", ...shell("Alt-!", "echo hi"), "d"],
  // Only the first selection decides whether the line ending stays.
  ["%", "s", ".", "\\", "n", "Enter", ...shell("!", "echo hi")],
  ["x", ...shell("|", "tr a-z A-Z"), "u"],
  ["w", "Alt-;", ...shell("|", "tr a-z A-Z")],
  ["%", "s", "[", "a", "-", "z", "]", "+", "Enter", ...shell("|", "sed s/e/EE/g"), ")"],
  ["%", "Alt-s", ...shell("|", "echo hi"), "d"],
  ["%", ...shell("|", "grep o")],
  ["w", ...shell("|", "printf ''"), "l"],
  ["v", "l", ...shell("|", "tr a-z A-Z"), "l"],
  ["3", "w", '"', "a", ...shell("|", "tr a-z A-Z"), "l"],
  ["w", ...shell("|", "exit 1"), "l"],
  ["%", "Alt-s", ...shell("|", "grep o"), "l"],
  ["w", ...shell("Alt-|", "cat"), "l"],
  ["%", "Alt-s", ...shell("$", "grep o"), "d"],
  ["%", "Alt-s", ")", ")", ...shell("$", "grep o"), "Alt-,"],
  ["%", "Alt-s", ...shell("$", "exit 1"), "d"],
  ["!", ..."echo", "Escape", "l"],
  ["|", "Enter", "l"],
  // The history is in the `|` register.
  [...shell("!", "echo hi"), "j", "!", "Enter"],
  [
    ...shell("!", "echo hi"),
    ...shell("Alt-|", "cat"),
    "|",
    "ArrowUp",
    "ArrowUp",
    "Enter",
  ],
  [...shell("!", "echo hi"), ...shell("!", "echo hi"), '"', "|", "p"],
  ["w", "Q", ...shell("|", "tr a-z A-Z"), "w", "Q", "q"],
  ["Q", ...shell("!", "echo hi"), "l", "Q", "2", "q", ...showMacro],
  // Without a language server, a diff or a debugger, these keys only end the menu.
  ["=", "l"],
  ["C", "=", "l"],
  ["[", "d", "]", "D", "l"],
  ["[", "g", "]", "G", "l"],
  ["f", "e", "]", "d", "Alt-.", "l"],
  ["f", "e", "]", "g", "Alt-.", "l"],
  ["f", "e", "]", "D", "Alt-.", "l"],
  ["f", "e", "[", "G", "Alt-.", "l"],
  ["i", "Ctrl-x", "x", "Escape", "j", "."],
  [" ", "G", "c", "d", "l", "Escape", "l"],
  [" ", "G", "2", "n", "o", "Escape", "w"],
  [" ", "G", "s", "f", "d", "Escape", "l"],
  [" ", "G", "s", "d", "Escape", "l"],
  [" ", "G", "s", "Escape", "d", "Escape", "l"],
].map((keys): Fixture => ({ text: lines, start: [1, 2], keys }));
const longWords = [
  ["W"],
  ["2", "W"],
  ["B"],
  ["E"],
  ["2", "E"],
  ["v", "W"],
  ["v", "E", "B"],
  ["W", "d", "."],
  ["E", "Alt-."],
  ["*", "n", "N"],
  ["*", "2", "N"],
  ["*", "v", "N"],
  ["*", "v", "n", "N"],
].map((keys): Fixture => ({
  text: "foo-bar baz.qux one\n  two-three four.five\nfoo-bar six\n\nbaz.qux end\n",
  start: [1, 5],
  keys,
}));
const inserting: Fixture[] = [
  { text: pairs, start: [2, 3], keys: ["i", "(", "Escape"] },
  { text: pairs, start: [2, 3], keys: ["i", "(", "x", ")", "y", "Escape"] },
  { text: pairs, start: [1, 1], keys: ["i", "(", "Escape"] },
  { text: pairs, start: [1, 1], keys: ["a", "'", "Escape"] },
  { text: pairs, start: [1, 1], keys: ["e", "a", "[", "Escape"] },
  { text: pairs, start: [1, 1], keys: ["A", " ", '"', "x", '"', "Escape"] },
  { text: pairs, start: [1, 1], keys: ["A", "{", "Enter", "x", "Escape"] },
  { text: pairs, start: [1, 1], keys: ["A", "(", "[", "Backspace", "Escape"] },
  { text: pairs, start: [3, 8], keys: ["i", ")", "Escape"] },
  {
    text: pairs,
    start: [1, 1],
    keys: ["%", "s", ..."foo", "Enter", "a", " ", "`", "Escape"],
  },
  { text: pairs, start: [1, 1], keys: ["A", "(", "x", "Escape", "u"] },
  { text: lines, start: [1, 3], keys: ["a", "ArrowLeft", "x", "Escape"] },
  { text: lines, start: [1, 3], keys: ["i", "ArrowRight", "ArrowRight", "x", "Escape"] },
  { text: lines, start: [2, 1], keys: ["i", "ArrowLeft", "x", "Escape"] },
  { text: lines, start: [2, 6], keys: ["i", "ArrowDown", "ArrowDown", "x", "Escape"] },
  { text: lines, start: [4, 3], keys: ["i", "ArrowUp", "ArrowUp", "x", "Escape"] },
  { text: lines, start: [2, 5], keys: ["i", "Home", "x", "Escape"] },
  { text: lines, start: [2, 3], keys: ["i", "End", "x", "Escape"] },
  { text: lines, start: [1, 2], keys: ["C", "i", "End", "x", "Home", "y", "Escape"] },
  { text: lines, start: [1, 1], keys: ["i", "Tab", "x", "Escape"] },
  { text: lines, start: [2, 3], keys: ["i", "Tab", "Escape"] },
  { text: lines, start: [1, 3], keys: ["i", "Tab", "x", "Escape"] },
  { text: lines, start: [1, 3], keys: ["i", "Shift-Tab", "x", "Escape"] },
  { text: lines, start: [1, 1], keys: ["i", "x", "Ctrl-s", "y", "Escape", "u"] },
  { text: lines, start: [2, 3], keys: ["x", "c", "n", "Escape"] },
  { text: lines, start: [2, 3], keys: ["x", "2", "c", "n", "Escape", "u"] },
  { text: lines, start: [1, 1], keys: ["%", "Alt-s", "x", "Alt-c", "n", "Escape"] },
  { text: "one\ntwo\n", start: [3, 1], keys: ["v", "h", "d"] },
  { text: "one\ntwo\n", start: [3, 1], keys: ["v", "Escape"] },
  { text: lines, start: [1, 2], keys: ["Paste:XY"] },
  { text: lines, start: [1, 2], keys: ["3", "Paste:XY"] },
  { text: lines, start: [1, 2], keys: ["w", "Paste:new\n"] },
  { text: lines, start: [1, 2], keys: ["v", "l", "Paste:XY"] },
  { text: lines, start: [1, 2], keys: ["i", "Paste:X\nY", "z", "Escape"] },
  { text: lines, start: [1, 2], keys: ["i", "a", "Paste:XY", "b", "Escape", "u"] },
  { text: lines, start: [1, 2], keys: ["a", "Paste:XY", "Escape", "u"] },
  {
    text: lines,
    start: [2, 3],
    keys: ["Enter", "Backspace", "Delete", "Tab", "Ctrl-k", "Ctrl-h", "l"],
  },
  { text: lines, start: [1, 1], keys: ["/", "m", "Backspace", "Enter"] },
  { text: lines, start: [1, 1], keys: ["/", "m", "Backspace", "Escape"] },
];
/** Commands typed after `:` that change the text, the selection, a register or an option. */
const mixedCase = "beta Alpha gamma alpha Beta\n";
const prose =
  "The quick brown fox jumps over the lazy dog.\nPack my box\nwith five dozen 🙂 liquor jugs.\n";
const typing: Fixture[] = [
  ...[
    typed("sort"),
    typed("sort -r"),
    typed("sort -i"),
    typed("sort --reverse --insensitive"),
    [...typed("sort"), "u"],
    ["Alt-;", ...typed("sort")],
    ["(", ...typed("sort"), "d"],
    typed("yank-join"),
    typed("yank-join ,"),
    typed('yank-join " and "'),
    typed("yank-join %u{25CF}"),
    ["v", ...typed("yank-join -"), "l"],
    typed("reflow 3"),
    typed("sort x"),
  ].map((keys): Fixture => ({
    text: mixedCase,
    start: [1, 1],
    keys: ["%", "s", "\\", "w", "+", "Enter", ...keys],
  })),
  ...[typed("sort"), typed("sort -r")].map((keys): Fixture => ({
    text: "pear\n\nfig 🙂\napple\n",
    start: [1, 1],
    keys: ["%", "Alt-s", ...keys],
  })),
  ...[
    ["%", ...typed("reflow 20")],
    ["%", ...typed("reflow")],
    ["%", ...typed("set text-width 12"), ...typed("reflow")],
    ["%", ...typed("reflow 20"), "u"],
    ["x", "Alt-;", ...typed("reflow 10")],
    ["x", "C", ...typed("reflow 9"), "("],
    ["%", ...typed("reflow x")],
    ["%", ...typed("reflow 0")],
  ].map((keys): Fixture => ({ text: prose, start: [1, 1], keys })),
  ...[
    ["d", "w", "d", ...typed("earlier 2")],
    ["d", "w", "d", ...typed("earlier")],
    ["d", "w", "d", ...typed("ear 9"), ...typed("later 1")],
    ["d", "w", "d", ...typed("earlier 1h"), ...typed("lat 1h")],
    ["d", "u", "w", "d", ...typed("earlier 3"), ...typed("later 2")],
    ["d", "w", "d", ...typed("earlier 5x")],
    ["w", "d", "v", ...typed("earlier 1"), "l"],
    ['"', "a", ":", ..."yank-join", "Enter"],
    ["w", ...typed("clipboard-yank"), ...typed("clipboard-paste-after")],
    ["w", ...typed("clipboard-yank"), ...typed("clipboard-paste-before")],
    ["w", ...typed("clipboard-yank"), "w", ...typed("clipboard-paste-replace")],
    ["w", ...typed("clipboard-yank"), "v", ...typed("clipboard-paste-after")],
    ["w", ...typed("clipboard-yank"), "v", "l", ...typed("clipboard-paste-replace")],
    ["w", ...typed("primary-clipboard-yank"), ...typed("primary-clipboard-paste-after")],
    ["w", "C", ...typed("clipboard-yank-join ,"), ...typed("clipboard-paste-before")],
    ["w", "C", ...typed("clipboard-yank"), ...typed("clipboard-paste-after")],
    ["w", "y", ...typed('clear-register "')],
    ["w", "y", ...typed("clear-register")],
    ["w", "y", ...typed("clear-register a")],
    ["w", "y", ...typed("clear-register ab")],
    [...typed("indent-style 3"), ">"],
    [...typed("indent-style T"), ">", ">"],
    [...typed("indent-style 0"), ">"],
    [...typed("indent-style 17"), ">"],
    [...typed("indent-style 5"), "i", "Tab", "Escape"],
    [...typed("lang javascript"), "Ctrl-c"],
    [...typed("lang javascript"), ">"],
    [...typed("indent-style 5"), ...typed("lang json"), ">"],
    [...typed("lang javascript"), ...typed("lang text"), "Ctrl-c"],
    [...typed("lang nope"), "Ctrl-c"],
    [...typed("set auto-pairs false"), "i", "(", "Escape"],
    [...typed("toggle auto-pairs"), "i", "(", "Escape"],
    [...typed("toggle auto-pairs"), ...typed("toggle auto-pairs"), "i", "(", "Escape"],
    [...typed('set auto-pairs {"<": ">"}'), "i", "<", "(", "Escape"],
    [...typed("set auto-pairs nope"), "i", "(", "Escape"],
    [...typed("toggle default-yank-register a b"), "w", "y"],
    ["2", "j", ...typed("goto %u{32}")],
    ["j", "l", ...typed("goto %{cursor_column}")],
    [...typed("echo %{cursor_line}"), ...typed("noop"), "l"],
    ["Q", "w", ...typed("yank-join"), "d", "Q", "q"],
    ["w", ":", ..."yank-j", "Escape", "d"],
    ["w", "d", ...typed("earlier"), ":", "Enter", "w"],
  ].map((keys): Fixture => ({ text: lines, start: [1, 1], keys })),
  {
    text: lines,
    start: [1, 1],
    keys: [...typed("set default-yank-register a"), "w", "y"],
    register: "a",
  },
  { text: lines, start: [1, 1], keys: ["w", ...typed("clipboard-yank")], register: "+" },
  { text: lines, start: [1, 1], keys: ["w", "y", ...typed("clear-register /")] },
  ...[
    ["%", "s", "\\", "w", "+", "Enter", ...typed("pipe tr a-z A-Z")],
    ["w", ...typed("| sed s/e/EE/g")],
    ["w", ...typed("insert-output echo hi")],
    ["w", "C", ...typed("append-output echo hi")],
    ["w", ...typed("pipe-to cat")],
    ["w", ...typed("pipe grep zzz")],
  ].map((keys): Fixture => ({ text: lines, start: [1, 1], keys })),
  ...[
    [...typed("set scrolloff 3"), "7", "j"],
    [...typed("set scrolloff 3"), "Ctrl-d", "k", "k", "k"],
    [...typed("toggle scrolloff 0 2"), "9", "j"],
    ["x", "d", "g", "e", ...typed("earlier"), "l"],
    ["x", "d", "g", "e", ...typed("earlier")],
    ["%", "Alt-s", ...typed("sort -r")],
    ["%", ...typed("reflow 40")],
  ].map((keys): Fixture => ({
    text: viewportText,
    start: [12, 4],
    keys,
    window: scrolled,
  })),
];

const anyCase = "one One\nONE two\none Two\n";
const commented = "  // one\n\t// two\nlast\n";
const uneven = "if (a) {\n     b();\n     if (c) {\n  d();\n}\n";
const smartCase = typed("set search.smart-case false");
const noWrap = typed("set search.wrap-around false");
const noComments = typed("set continue-comments false");
// Each option is set as a user would, before the keys that depend on it.
const configuring: Fixture[] = [
  ...[
    [...smartCase, "/", ..."one", "Enter", "n"],
    [...smartCase, "/", ..."one", "Enter", "N"],
    [...smartCase, "/", ..."One", "Enter", "n"],
    [...smartCase, "%", "s", ..."one", "Enter"],
    [...smartCase, "%", "S", ..."two", "Enter"],
    [...smartCase, "%", "Alt-s", "K", ..."one", "Enter"],
    [...smartCase, "%", "Alt-s", "Alt-K", ..."two", "Enter"],
    ["/", ..."one", "Enter", ...smartCase, "n"],
    [...typed("toggle search.smart-case"), "%", "s", ..."one", "Enter"],
    [...noWrap, "/", ..."Two", "Enter", "n"],
    [...noWrap, "/", ..."one", "Enter", "5", "n"],
    [...noWrap, "g", "e", "/", ..."one", "Enter", "d"],
    [...noWrap, "j", "?", ..."one", "Enter", "N"],
    [...noWrap, "j", "?", ..."one", "Enter", "5", "N"],
    [...noWrap, "?", ..."two", "Enter", "d"],
    [...noWrap, "v", "/", ..."one", "Enter", "9", "n"],
    [...noWrap, "/", ..."Two", "Enter", ...typed("toggle search.wrap-around"), "n"],
    [...typed("set search.wrap-around nope"), "g", "e", "/", ..."one", "Enter"],
    [...typed('set search {"smart-case":false}'), "%", "s", ..."one", "Enter"],
    [...typed("set search.nope false"), "%", "s", ..."one", "Enter"],
  ].map((keys): Fixture => ({ text: anyCase, start: [1, 1], keys })),
  ...[
    [...typed("set jump-label-alphabet xyz"), "g", "w", "x", "x"],
    [...typed("set jump-label-alphabet xyz"), "g", "w", "y", "z", "d"],
    [...typed("set jump-label-alphabet xyz"), "g", "w", "a", "l"],
    [...typed("set jump-label-alphabet q"), "g", "w", "q", "q", "d"],
    [...typed("set jump-label-alphabet -1Q"), "g", "w", "1", "Q", "d"],
    [...typed("set jump-label-alphabet -1Q"), "v", "g", "w", "Q", "1", "d"],
    [...typed("set jump-label-alphabet aa"), "g", "w", "a", "c", "d"],
    [...typed('set jump-label-alphabet ""'), "g", "w", '"', '"', "d"],
    [...typed("toggle jump-label-alphabet ab cd"), "g", "w", "b", "a", "d"],
  ].map((keys): Fixture => ({
    text: viewportText,
    start: [3, 7],
    keys,
    window: windowed,
  })),
];
if (process.env.HELIX_WASM_SYNTAX) {
  configuring.push(
    ...[
      ["o", "x", "Escape"],
      ["O", "x", "Escape"],
      ["A", "Enter", "x", "Escape"],
      ["x", "c", "x", "Escape"],
      ["j", "x", "c", "x", "Escape"],
      [...typed("toggle continue-comments"), "o", "x", "Escape"],
    ]
      .flatMap((keys) => [keys, [...noComments, ...keys], [...noComments, "j", ...keys]])
      .map((keys): Fixture => ({
        text: commented,
        language: "javascript",
        start: [1, 4],
        keys,
      })),
    ...["simple", "tree-sitter", "hybrid", "nope"].flatMap((heuristic) =>
      [
        ["o", "x", "Escape"],
        ["O", "x", "Escape"],
        ["A", "Enter", "x", "Escape"],
        ["j", "o", "x", "Escape"],
        ["j", "j", "o", "x", "Escape"],
        ["j", "j", "A", "Enter", "x", "Escape"],
        ["j", "j", "x", "c", "x", "Escape"],
      ].map((keys): Fixture => ({
        text: uneven,
        language: "javascript",
        start: [1, 1],
        keys: [...typed(`set indent-heuristic ${heuristic}`), ...keys],
      })),
    ),
  );
}

// Commands that hx has no default key for.
const unbound: Fixture[] = [
  ...[
    "no_op",
    "move_prev_word_end",
    "move_prev_long_word_end",
    "move_next_sub_word_start",
    "move_prev_sub_word_start",
    "move_next_sub_word_end",
    "move_prev_sub_word_end",
    "extend_prev_word_end",
    "extend_prev_long_word_end",
    "extend_next_sub_word_start",
    "extend_prev_sub_word_start",
    "extend_next_sub_word_end",
    "extend_prev_sub_word_end",
    "extend_line",
    "extend_line_above",
    "select_line_above",
    "select_line_below",
    "goto_file_end",
    "extend_to_file_end",
    "extend_to_first_nonwhitespace",
    "extend_to_line_end_newline",
    "goto_next_tabstop",
    "goto_prev_tabstop",
  ].flatMap((command) =>
    [
      ["K"],
      ["2", "K"],
      ["v", "K", "K"],
      ["w", "K", "3", "K", "d"],
      ["e", "Alt-;", "K", "K"],
    ].map((keys): Fixture => ({
      text: "one twoThree four_five\n  six.seven HTTPServer\n\neight nine\nten\n",
      start: [2, 8],
      keys,
      bindings: { normal: { K: command }, select: { K: command } },
    })),
  ),
  ...["half_page_up", "half_page_down", "page_cursor_up", "page_cursor_down"].flatMap(
    (command) =>
      [
        ["K", "g", "t"],
        ["v", "K", "K"],
      ].map((keys): Fixture => ({
        text: viewportText,
        start: [14, 3],
        keys,
        window: { ...scrolled, rows: 9 },
        bindings: { normal: { K: command }, select: { K: command } },
      })),
  ),
  ...["goto_window_top", "goto_window_center", "goto_window_bottom"].flatMap((command) =>
    [["K"], ["2", "K"], ["v", "K"]].map((keys): Fixture => ({
      text: viewportText,
      start: [14, 3],
      keys,
      window: scrolled,
      bindings: { normal: { K: command }, select: { K: command } },
    })),
  ),
  ...["goto_word", "extend_to_word"].map((command): Fixture => ({
    text: viewportText,
    start: [3, 1],
    keys: ["K", "a", "f"],
    window: windowed,
    bindings: { normal: { K: command } },
  })),
  ...[
    "yank_joined",
    "yank_joined_to_clipboard",
    "yank_joined_to_primary_clipboard",
    "yank_to_primary_clipboard",
    "yank_main_selection_to_primary_clipboard",
    "reverse_selection_contents",
    "rotate_selections_first",
    "rotate_selections_last",
    "make_search_word_bounded",
  ].flatMap((command) =>
    [["K"], ["v", "2", "K", "l"], ["(", '"', "a", "K", ",", "d"]].map(
      (keys): Fixture => ({
        text: words,
        start: [1, 1],
        keys: [...eachWord, "*", ...keys],
        register: command.includes("primary")
          ? "*"
          : command.includes("clipboard")
            ? "+"
            : '"',
        bindings: { normal: { K: command }, select: { K: command } },
      }),
    ),
  ),
  ...[
    "paste_primary_clipboard_after",
    "paste_primary_clipboard_before",
    "replace_selections_with_primary_clipboard",
  ].flatMap((command) =>
    [
      ["w", "K"],
      ["w", "2", "K", "u"],
      ["w", "v", "K", "l"],
    ].map((keys): Fixture => ({
      text: words,
      start: [1, 1],
      keys: ["e", "M", ...keys],
      bindings: {
        normal: { M: "yank_to_primary_clipboard", K: command },
        select: { K: command },
      },
    })),
  ),
  ...[
    ["y", "K", "a", "b"],
    ["e", '"', "a", "y", "K", "a", "b"],
    ["K", "z", "b"],
    ["e", "y", '"', "b", "K", '"', "b"],
    ["K", "Escape", "l"],
  ].map((keys): Fixture => ({
    text: words,
    start: [1, 1],
    keys,
    register: "b",
    bindings: { normal: { K: "copy_between_registers" } },
  })),
];

const sequence = ["open_below", "normal_mode"];
const escaping = { insert: { j: { k: "normal_mode" } } };
const binding: Fixture[] = (
  [
    [{ normal: { ret: sequence } }, ["Enter", "i", "x", "Escape"]],
    [{ normal: { ret: sequence } }, ["2", "Enter", "u", "w"]],
    [{ normal: { ret: sequence } }, ["Enter", "Enter", ".", "Escape"]],
    [{ normal: { X: ["delete_selection", "delete_selection"] } }, ["e", "X", "u"]],
    [{ normal: { X: ["move_char_right", "move_line_down"] } }, ["2", "X"]],
    [
      { normal: { X: ["select_line_below", "yank", "delete_selection"] } },
      ['"', "a", "X", "p"],
    ],
    [{ normal: { X: ["select_line_below", "change_selection"] } }, ["X", "a", "Escape"]],
    [
      { normal: { X: ["select_line_below", "change_selection"] } },
      ["X", "a", "Escape", "j", "."],
    ],
    [{ normal: { X: ["delete_selection", "paste_after", "undo"] } }, ["e", "X", "u"]],
    [{ normal: { X: ["delete_selection", "undo"] } }, ["e", "X"]],
    [{ normal: { X: ["delete_selection", "redo"] } }, ["e", "d", "u", "X", "U"]],
    [{ normal: { X: ["find_next_char", "delete_selection"] } }, ["X", "e", "l"]],
    [{ normal: { X: ["replace", "move_char_right"] } }, ["X", "z", "d"]],
    [{ normal: { X: ["select_mode", "goto_line_end"] } }, ["X", "l", "d"]],
    [
      { normal: { X: ["insert_mode", "normal_mode", "append_mode"] } },
      ["X", "z", "Escape"],
    ],
    [{ normal: { X: [] } }, ["X", "l"]],
    [{ normal: { X: ":goto 2" } }, ["X", "d"]],
    [{ normal: { X: [":goto 2", "delete_selection"] } }, ["X", "u"]],
    [{ normal: { X: [":goto x", "delete_selection"] } }, ["X"]],
    [{ normal: { X: ":echo" } }, ["3", "X", "l"]],
    [{ normal: { X: ":yank-join ," } }, [...eachWord, "X"]],
    [{ normal: { X: "@wd" } }, ["X", "u"]],
    [{ normal: { X: "@wd" } }, ["2", "X"]],
    [{ normal: { X: "@ihi<esc>" } }, ["X", "w", "."]],
    [{ normal: { X: "@2" } }, ["X", "l"]],
    [{ normal: { X: "@X" } }, ["X", "l"]],
    [{ normal: { X: "@<ret>", ret: "@wd" } }, ["X", "l"]],
    [{ normal: { X: "@wd" } }, ["Q", "X", "l", "Q", "q"]],
    [{ normal: { g: { a: "delete_selection" } } }, ["g", "a", "g", "l", "d"]],
    [{ normal: { g: "delete_selection" } }, ["g", "l"]],
    [{ normal: { g: { l: { l: "goto_line_end" } } } }, ["g", "l", "l", "d"]],
    [{ normal: { X: { Y: { Z: "goto_line_end" } } } }, ["X", "Y", "Z", "d"]],
    [{ normal: { X: { Y: "goto_line_end" } } }, ["X", "z", "l"]],
    [{ normal: { X: { Y: "goto_line_end" } } }, ["X", "Escape", "l"]],
    [{ normal: { X: { Y: "move_char_right" } } }, ["3", "X", "Y"]],
    [{ normal: { X: { Y: "delete_selection" } } }, ['"', "a", "X", "Y", '"', "a", "P"]],
    [{ normal: { X: { "2": "goto_line_end" } } }, ["X", "2", "d"]],
    [{ normal: { X: { "2": "goto_line_end" } } }, ["3", "X", "2", "d"]],
    [{ normal: { "2": "goto_line_end" } }, ["2", "l"]],
    [{ normal: { "2": "goto_line_end" } }, ["3", "2", "l"]],
    [{ normal: { "0": "goto_line_end" } }, ["0", "d"]],
    [{ normal: { ".": "goto_line_end" } }, ["i", "a", "Escape", "."]],
    [{ normal: { X: { ".": "goto_line_end" } } }, ["X", ".", "d"]],
    [{ normal: { esc: "delete_selection" } }, ["Escape", "l"]],
    [
      { normal: { esc: ["collapse_selection", "keep_primary_selection"] } },
      ["C", "Escape"],
    ],
    [{ normal: { w: "delete_selection" } }, ["v", "w", "d"]],
    [{ select: { w: "delete_selection" } }, ["v", "w", "w", "d"]],
    [{ select: { esc: "delete_selection" } }, ["v", "e", "Escape", "w"]],
    [{ normal: { Z: { l: "goto_line_end" } } }, ["Z", "l", "Escape", "j", "d"]],
    [{ normal: { Z: { l: "delete_selection" } } }, ["Z", "3", "l", "l", "Escape"]],
    [
      { normal: { Z: { l: "insert_mode", a: "goto_line_end" } } },
      ["Z", "l", "a", "h", "Escape", "a", "Escape", "d"],
    ],
    [
      { normal: { "A-x": "goto_line_end", "C-u": "delete_selection" } },
      ["Alt-x", "Ctrl-u"],
    ],
    [{ normal: { "S-tab": "goto_line_end", minus: "undo" } }, ["Shift-Tab", "d", "-"]],
    [{ normal: { space: "goto_line_end", lt: "undo" } }, [" ", "d"]],
    [escaping, ["i", "j", "k", "d"]],
    [escaping, ["i", "x", "j", "x", "Escape"]],
    [escaping, ["i", "j", "j", "k", "k", "Escape"]],
    [escaping, ["i", "j", "Escape", "Escape", "d"]],
    [escaping, ["i", "j", "Enter", "Escape"]],
    [escaping, ["i", "j", "Backspace", "Escape"]],
    [escaping, ["i", "j", "Ctrl-w", "Escape"]],
    [escaping, ["i", "x", "j", "k", "w", "."]],
    [escaping, ["i", "x", "j", "z", "Escape", "w", "."]],
    [escaping, ["i", "x", "j", "k", "w", ".", "u"]],
    [{ insert: { "A-d": "delete_word_backward" } }, ["A", " ", "a", "Alt-d", "Escape"]],
    [{ insert: { "C-s": ["normal_mode", "undo"] } }, ["i", "x", "Ctrl-s", "l"]],
    [{ insert: { "C-s": "goto_line_end_newline" } }, ["i", "x", "Ctrl-s", "y", "Escape"]],
    [
      { insert: { "C-s": ["delete_char_backward", "goto_line_start"] } },
      ["i", "x", "y", "Ctrl-s", "z", "Escape", "u"],
    ],
    [{ insert: { "C-s": "select_line_below" } }, ["i", "x", "Ctrl-s", "Escape", "d"]],
    [{ insert: { "C-s": "@ab<left>c" } }, ["i", "x", "Ctrl-s", "Escape", "u"]],
    [{ insert: { "C-s": "delete_selection" } }, ["i", "x", "Ctrl-s", "y", "Escape", "u"]],
    [{ insert: { "C-s": ":goto 2" } }, ["i", "x", "Ctrl-s", "y", "Escape"]],
    [{ insert: { x: "normal_mode" } }, ["i", "a", "x", "l"]],
    [
      { insert: { esc: "goto_line_start", "C-s": "normal_mode" } },
      ["i", "a", "Escape", "b", "Ctrl-s"],
    ],
    [
      { normal: { X: ["insert_mode", "insert_newline", "insert_tab"] } },
      ["X", "a", "Escape"],
    ],
    [{ normal: { X: "commit_undo_checkpoint" } }, ["X", "l"]],
    [{ normal: { X: ["insert_mode", "delete_word_forward"] } }, ["3", "X", "Escape"]],
    [
      { normal: { X: ["insert_mode", "delete_char_forward"] } },
      ["3", "X", "Escape", "u"],
    ],
    [{ normal: { X: ["insert_mode", "kill_to_line_end"] } }, ["X", "a", "Escape"]],
    [
      { normal: { X: ["search_next", "delete_selection"] } },
      ["/", "t", "Enter", "2", "X"],
    ],
    [
      { normal: { X: ["move_next_word_start", "save_selection"] } },
      ["X", "j", "j", "Ctrl-o"],
    ],
    [{ normal: { X: "repeat_last_motion" } }, ["f", "e", "X"]],
    [{ normal: { X: ["indent", "toggle_comments", "unindent"] } }, ["X", "u"]],
    [{ normal: { X: ["earlier", "later"] } }, ["d", "d", "X"]],
    [{ normal: { X: ["goto_line", "delete_selection"] } }, ["2", "X"]],
    [{ normal: { X: ["match_brackets", "surround_add"] } }, ["e", "X", "(", "d"]],
    [{ normal: { X: ["paste_after", "paste_after"] } }, ["y", "X", "u"]],
  ] as [HelixConfig["keys"], string[]][]
).map(([bindings, keys]): Fixture => ({
  text: "one two three\n  four five\nsix (seven)\n",
  start: [1, 2],
  keys,
  bindings,
}));

const cases: Fixture[] = [
  ...binding,
  ...unbound,
  ...scrolling,
  ...following,
  ...inserting,
  ...repeating,
  ...spacing,
  ...jumping,
  ...commanding,
  ...configuring,
  ...typing,
  ...recording,
  ...fromRegister,
  ...shelling,
  ...longWords,
  { text: viewportText, start: [12, 4], keys: ["Ctrl-b"], window: scrolled },
  { text: viewportText, start: [12, 4], keys: ["Ctrl-u", "g", "t"], window: scrolled },
  { text: viewportText, start: [12, 4], keys: "zbgt", window: scrolled },
  { text: viewportText, start: [12, 4], keys: "zcgb", window: scrolled },
  {
    text: viewportText,
    start: [12, 4],
    keys: ["3", "z", "k", "g", "b"],
    window: scrolled,
  },
  // Helix scrolls past the last line, and scrolling back returns to the same row.
  { text: viewportText, start: [30, 2], keys: ["Ctrl-f"], window: scrolled },
  { text: viewportText, start: [28, 2], keys: ["Ctrl-d", "Ctrl-d"], window: scrolled },
  {
    text: viewportText,
    start: [25, 2],
    keys: ["3", "z", "j", "Ctrl-b", "g", "t"],
    window: scrolled,
  },
  { text: "one\ntwo\n", start: [1, 2], keys: ["Ctrl-f", "Ctrl-b"], window: windowed },
  { text: "", start: [1, 1], keys: ["Ctrl-f", "Ctrl-u", "z", "z"], window: windowed },
  ...[
    ["Ctrl-d", "g", "t"],
    ["Ctrl-f", "g", "t"],
    ["Ctrl-f", "Ctrl-u", "g", "b"],
    ["5", "z", "j", "g", "t"],
    ["Ctrl-f", "z", "b", "g", "t"],
  ].map((keys) => ({
    text: longLines,
    start: [1, 3] as const,
    keys,
    window: windowed,
    wrapWidth: 20,
  })),
  { text: "cat scat cat.\n", start: [1, 1], keys: ["e", "*", "n"], register: "/" },
  { text: "cat scat cat.\n", start: [1, 1], keys: ["e", "Alt-*", "n"], register: "/" },
  { text: "a.b axb a.b\n", start: [1, 1], keys: ["v", "l", "l", "*", "v", "n"] },
  { text: "in fin in\n", start: [1, 5], keys: ["v", "l", "*", "v", "n"], register: "/" },
  {
    text: "one two one\n",
    start: [1, 1],
    keys: ["%", "s", "o", "n", "e", "Enter", "*"],
    register: "/",
  },
  { text: "🙂 你好 你\n", start: [1, 3], keys: ["*", ",", "n"], register: "/" },
  {
    text: words,
    start: [1, 1],
    keys: ["e", '"', "a", "*", "g", "h", "n"],
    register: "a",
  },
  { text: "ab\n", start: [1, 1], keys: ["g", "e", "j", "*"], register: "/" },
  { text: numbers, start: [1, 1], keys: ["Ctrl-a"] },
  { text: numbers, start: [1, 1], keys: ["9", "Ctrl-x", "u", "U"] },
  { text: numbers, start: [1, 1], keys: [...eachField, ")", "Alt-;", "v", "Ctrl-a"] },
  { text: numbers, start: [1, 1], keys: [...eachField, "2", "0", "Ctrl-x"] },
  { text: numbers, start: [1, 1], keys: [...eachField, '"', "#", "Ctrl-a", "u"] },
  { text: "2024-02-28\n", start: [1, 1], keys: ["v", "g", "l", "2", "Ctrl-a"] },
  { text: words, start: [1, 1], keys: ["v", "l", "Ctrl-a"] },
  { text: words, start: [1, 1], keys: [...branches, "Alt-u"] },
  { text: words, start: [1, 1], keys: [...branches, "Alt-u", "Alt-u"] },
  { text: words, start: [1, 1], keys: [...branches, "3", "Alt-u", "2", "Alt-U"] },
  { text: words, start: [1, 1], keys: [...branches, "9", "Alt-u", "Alt-u", "U"] },
  { text: words, start: [1, 1], keys: [...branches, "9", "Alt-u", "9", "Alt-U"] },
  { text: indented, start: [2, 6], keys: ["i", "Ctrl-u", "Escape", "u", "U"] },
  { text: indented, start: [2, 6], keys: ["i", "Ctrl-u", "Ctrl-u", "Escape"] },
  { text: indented, start: [2, 6], keys: ["i", "Ctrl-u", "Ctrl-u", "Ctrl-u", "Escape"] },
  { text: "one\n", start: [1, 1], keys: ["i", "Ctrl-u", "Escape"] },
  { text: indented, start: [2, 6], keys: ["i", "Ctrl-k", "Escape", "u", "U"] },
  { text: indented, start: [2, 6], keys: ["a", "Ctrl-k", "Ctrl-k", "Escape"] },
  { text: "one\ntwo", start: [2, 2], keys: ["a", "Ctrl-k", "Escape"] },
  { text: "one\n", start: [1, 2], keys: ["g", "e", "j", "i", "Ctrl-k", "Escape"] },
  {
    text: lines,
    start: [1, 1],
    keys: ["%", "s", "m", "Enter", "i", "Ctrl-u", "Z", "Ctrl-k", "Escape"],
  },
  // The final line break leaves an empty last line that can hold a cursor.
  { text: "ab\ncd\n", start: [2, 1], keys: "C" },
  { text: "ab\ncd\n", start: [2, 2], keys: "C" },
  { text: "", start: [1, 1], keys: ["C", "Alt-C", "_", ")", "Alt-)", "&"] },
  { text: lines, start: [1, 1], keys: [...eachWord, "K", "m", "Enter"] },
  { text: lines, start: [1, 1], keys: [...eachWord, "Alt-K", "m", "Enter"] },
  { text: lines, start: [1, 1], keys: [...eachWord, ")", "K", "z", "Enter"] },
  { text: lines, start: [1, 1], keys: [...eachWord, ")", "Alt-K", ".", "Enter"] },
  { text: lines, start: [1, 1], keys: [...eachWord, ")", "K", "m", "Escape"] },
  { text: lines, start: [1, 1], keys: ["%", "Alt-s", "Alt-;", "v", "K", "m", "Enter"] },
  // An empty prompt repeats its register, and only searches redirect n.
  { text: words, start: [1, 1], keys: ["%", "s", "t", "Enter", "%", "s", "Enter"] },
  { text: lines, start: [1, 1], keys: [...eachWord, "K", "Enter", "Alt-K", "Enter"] },
  { text: words, start: [1, 1], keys: ["%", "s", "Enter"] },
  {
    text: "one two one two\n",
    start: [1, 1],
    keys: [..."/one", "Enter", "%", '"', "a", ..."stwo", "Enter", ",", "n"],
  },
  { text: table, start: [1, 1], keys: [...equals, "&"] },
  { text: table, start: [1, 1], keys: [...equals, "&", "u", "U"] },
  { text: table, start: [1, 1], keys: [...equals, ")", "Alt-;", "v", "&"] },
  { text: "\ta=1\n🙂b=2\n你好c=3\n", start: [1, 1], keys: [...equals, "&"] },
  { text: table, start: [1, 1], keys: ["v", "j", "&"] },
  { text: words, start: [1, 1], keys: [...eachWord, "Alt-)"] },
  { text: words, start: [1, 1], keys: [...eachWord, "Alt-("] },
  { text: words, start: [1, 1], keys: [...eachWord, ")", "Alt-;", "Alt-)", "u", "U"] },
  { text: lines, start: [1, 1], keys: [...eachWord, "2", "Alt-)"] },
  { text: lines, start: [1, 1], keys: [...eachWord, "3", "Alt-("] },
  { text: lines, start: [1, 1], keys: [...eachWord, "9", "Alt-("] },
  { text: "a🙂 bcd\n", start: [1, 1], keys: ["%", "S", " ", "Enter", "v", "Alt-)"] },
  { text: columns, start: [1, 6], keys: "C" },
  { text: columns, start: [1, 6], keys: "2C" },
  { text: columns, start: [1, 6], keys: "vlC" },
  { text: columns, start: [4, 6], keys: ["2", "Alt-C"] },
  { text: columns, start: [4, 6], keys: ["v", "l", "Alt-;", "Alt-C"] },
  { text: multiLines, start: [1, 3], keys: "vj2C" },
  { text: multiLines, start: [6, 4], keys: ["v", "k", "Alt-C"] },
  { text: "\t🙂abc\n    🙂abc\n   \t🙂abc\n", start: [1, 3], keys: "2C" },
  { text: "last", start: [1, 4], keys: "C" },
  { text: multiLines, start: [1, 2], keys: ["%", "Alt-s", "Alt-;", "Alt-C"] },
  { text: multiLines, start: [1, 2], keys: ["%", "Alt-s", ")", "C"] },
  { text: lines, start: [1, 1], keys: ["%", "Alt-s", ")"] },
  { text: lines, start: [1, 1], keys: ["%", "Alt-s", "2", "(", ","] },
  { text: lines, start: [1, 1], keys: ["%", "Alt-s", ")", "9", "("] },
  { text: lines, start: [1, 1], keys: ["%", "Alt-s", "2", ")", "Alt-,"] },
  { text: words, start: [1, 1], keys: ["Alt-,"] },
  { text: "xy z\n", start: [1, 1], keys: [...adjacent, "Alt-_"] },
  { text: "xy z\n", start: [1, 1], keys: [...adjacent, ")", "Alt-;", "Alt--"] },
  { text: "xy z\n", start: [1, 1], keys: [...adjacent, ")", "Alt-;", "Alt-_"] },
  {
    text: "  one  \n  two  \n\u2003🙂 \n",
    start: [1, 1],
    keys: ["%", "Alt-s", "Alt-;", "_"],
  },
  { text: "  \n   \n", start: [1, 1], keys: ["%", "Alt-s", ")", "_"] },
  {
    text: "  one  \n  two  \n",
    start: [1, 1],
    keys: ["%", "Alt-s", "Alt-;", "_", "Alt-:"],
  },
  { text: separators, start: [1, 1], keys: ["f", ",", "Alt-a", "Alt-."] },
  { text: words, start: [1, 2], keys: "]f" },
  { text: words, start: [1, 2], keys: ["v", "[", "c", "Alt-."] },
  { text: paragraphs, start: [1, 2], keys: "]p" },
  { text: paragraphs, start: [1, 2], keys: "2]p" },
  { text: paragraphs, start: [1, 2], keys: "]2p" },
  { text: paragraphs, start: [4, 4], keys: "[p" },
  { text: paragraphs, start: [8, 1], keys: "[p" },
  { text: paragraphs, start: [9, 3], keys: "2[p" },
  { text: paragraphs, start: [1, 2], keys: "99]p" },
  { text: paragraphs, start: [9, 4], keys: "99[p" },
  { text: paragraphs, start: [9, 4], keys: "]p" },
  { text: paragraphs, start: [1, 1], keys: "v]p" },
  { text: paragraphs, start: [8, 3], keys: "vh[p" },
  { text: paragraphs, start: [1, 2], keys: ["v", "]", "Escape"] },
  { text: paragraphs, start: [1, 2], keys: ["]", "p", "Alt-."] },
  { text: paragraphs, start: [1, 2], keys: ["]", "p", "v", "Alt-."] },
  { text: paragraphs, start: [1, 1], keys: ["f", ",", "]", "p", "2", "Alt-."] },
  { text: paragraphs, start: [1, 1], keys: ["]", "p", "g", "g", "f", ",", "Alt-."] },
  { text: paragraphs, start: [1, 1], keys: ["%", "Alt-s", "Alt-;", "]", "p"] },
  { text: "first\nsecond\n", start: [1, 3], keys: ["[", " ", "u", "U"] },
  { text: "first\nsecond\n", start: [1, 3], keys: ["3", "]", " ", "u", "U"] },
  { text: "first\nsecond\n", start: [1, 3], keys: ["[", "2", " "] },
  { text: "last line", start: [1, 5], keys: ["]", " "] },
  { text: "last\n", start: [1, 2], keys: ["]", " "] },
  { text: "", start: [1, 1], keys: ["]", " "] },
  { text: "one\ntwo\nthree\n", start: [1, 2], keys: ["v", "j", "Alt-;", "[", " "] },
  { text: "one\ntwo\nthree\n", start: [1, 2], keys: ["v", "j", "]", " "] },
  {
    text: "one\ntwo\n",
    start: [1, 1],
    keys: ["%", "Alt-s", "Alt-;", "[", " ", "u", "U"],
  },
  {
    text: "one two\nlast\n",
    start: [1, 1],
    keys: ["%", "s", "o", "n", "e", "|", "t", "w", "o", "Enter", "]", " "],
  },
  { text: words, start: [1, 1], keys: "wms(" },
  { text: words, start: [1, 1], keys: "3wms)uU" },
  { text: words, start: [1, 1], keys: "vwms:" },
  { text: "e\u0301🙂 word\n", start: [1, 1], keys: "ms你" },
  { text: words, start: [1, 2], keys: ["v", "l", "m", "s", "Enter"] },
  {
    text: "one\ntwo\n",
    start: [1, 1],
    keys: ["%", "Alt-s", "Alt-;", "m", "s", "]", "u", "U"],
  },
  { text: "(one)\n", start: [1, 3], keys: "mr)[" },
  { text: "(one)\n", start: [1, 3], keys: "mr(:uU" },
  { text: "(one)\n", start: [1, 3], keys: ["v", "l", "m", "r", "(", "Escape"] },
  { text: "(one)\n", start: [1, 3], keys: ["m", "r", "(", "Tab"] },
  { text: "[(two)]\n", start: [1, 4], keys: "mrm{" },
  { text: "[[two]]\n", start: [1, 4], keys: "2mr](" },
  { text: "[(two)]\n", start: [1, 4], keys: "mdm" },
  { text: "[[two]]\n", start: [1, 4], keys: "2md]" },
  { text: "[[two]]\n", start: [1, 4], keys: "m2d]" },
  { text: 'a "one" b\n', start: [1, 5], keys: 'md"uU' },
  { text: "a 你word你 b\n", start: [1, 5], keys: "md你" },
  { text: "one two\n", start: [1, 2], keys: "vmd(" },
  {
    text: "(one two)\n",
    start: [1, 1],
    keys: ["%", "s", "o", "n", "e", "|", "t", "w", "o", "Enter", "m", "d", "("],
  },
  {
    text: "(one) (two)\n",
    start: [1, 1],
    keys: ["%", "s", "o", "n", "e", "|", "t", "w", "o", "Enter", "m", "r", "(", "{"],
  },
  { text: '(a("(none)"))\n', language: "javascript", start: [1, 8], keys: "mdm" },
  { text: words, start: [1, 1], keys: "wrZ" },
  { text: words, start: [1, 1], keys: "3rZ" },
  { text: words, start: [1, 1], keys: "vwrZuU" },
  { text: words, start: [1, 1], keys: "wvwrZ" },
  { text: words, start: [1, 1], keys: ["v", "w", "r", "Escape"] },
  { text: words, start: [1, 1], keys: ["r", "ArrowDown"] },
  { text: words, start: [1, 1], keys: "wr:" },
  { text: words, start: [1, 1], keys: ["w", "r", "Enter"] },
  { text: words, start: [1, 1], keys: ["w", "r", "Tab"] },
  { text: words, start: [1, 1], keys: ["r", " "] },
  { text: "e\u0301🙂 test\n", start: [1, 1], keys: "r你" },
  { text: "🙂AB\nÉß\n", start: [1, 1], keys: ["%", "Alt-s", "Alt-;", "r", "Z"] },
  { text: words, start: [1, 1], keys: "wywR", yank: ["one "] },
  { text: words, start: [1, 1], keys: "wyw3RuU", yank: ["one "] },
  { text: words, start: [1, 1], keys: 'w"ayvw"aR', register: "a", yank: ["one "] },
  { text: words, start: [1, 1], keys: "vwR" },
  {
    text: "one\ntwo\nthree\n",
    start: [1, 1],
    keys: ["x", "y", "%", "Alt-s", "R"],
    yank: ["one\n"],
  },
  {
    text: "one\ntwo\nxxx\nyyy\nzzz\n",
    start: [1, 1],
    keys: ["2", "x", "Alt-s", "y", "3", "g", "g", "3", "x", "Alt-s", "R"],
    yank: ["one", "two"],
  },
  {
    text: "one\ntwo\nxxx\nyyy\nzzz\n",
    start: [1, 1],
    keys: [
      "2",
      "x",
      "Alt-s",
      "y",
      "%",
      "s",
      "q",
      "Backspace",
      "[",
      "x",
      "y",
      "z",
      "]",
      "+",
      "Enter",
      "R",
    ],
    yank: ["one", "two"],
  },
  { text: "Straße Élan ΟΣ 🙂\n", start: [1, 1], keys: ["v", "%", "~", "u", "U"] },
  { text: "Straße Élan ΟΣ 🙂\n", start: [1, 1], keys: "%`" },
  { text: "Straße Élan ΟΣ 🙂\n", start: [1, 1], keys: ["%", "Alt-`"] },
  { text: "ßa\ne\u0301É\n", start: [1, 1], keys: ["%", "Alt-s", "Alt-;", "Alt-`"] },
  { text: "move to     test\n", start: [1, 6], keys: "w" },
  { text: "move to     test\n", start: [1, 13], keys: "b" },
  { text: "move to     test\n", start: [1, 6], keys: "wd" },
  { text: "one two\n", start: [1, 1], keys: "wd" },
  { text: words, start: [1, 1], keys: "2wd", yank: ["two "] },
  { text: words, start: [1, 1], keys: "wdp", yank: ["one "] },
  { text: words, start: [1, 1], keys: "wdu", yank: ["one "] },
  { text: words, start: [1, 1], keys: "wduU" },
  { text: words, start: [1, 1], keys: 'w"ad"aP', register: "a", yank: ["one "] },
  { text: words, start: [1, 5], keys: "e" },
  { text: navigation, start: [4, 6], keys: "gg" },
  { text: navigation, start: [4, 6], keys: "3gg" },
  { text: navigation, start: [4, 6], keys: "g3g" },
  { text: navigation, start: [1, 4], keys: "3G" },
  { text: navigation, start: [2, 5], keys: "G" },
  { text: navigation, start: [2, 5], keys: "99G" },
  { text: navigation, start: [2, 5], keys: "ge" },
  { text: "first\nlast", start: [1, 3], keys: "ge" },
  { text: navigation, start: [2, 5], keys: "gh" },
  { text: navigation, start: [2, 5], keys: "vgh" },
  { text: navigation, start: [2, 5], keys: "gl" },
  { text: navigation, start: [3, 1], keys: "gl" },
  { text: navigation, start: [2, 5], keys: "gs" },
  { text: "a\n   \nb\n", start: [2, 2], keys: "gs" },
  { text: navigation, start: [2, 4], keys: "8g|" },
  { text: navigation, start: [2, 4], keys: "999g|" },
  { text: navigation, start: [2, 5], keys: "vge" },
  { text: navigation, start: [4, 3], keys: "v2gg" },
  { text: navigation, start: [2, 5], keys: ["Home"] },
  { text: navigation, start: [2, 5], keys: ["v", "End"] },
  { text: wrapped, start: [1, 5], keys: "gj", wrapWidth: 24 },
  { text: wrapped, start: [3, 3], keys: "v2gk", wrapWidth: 24 },
  { text: navigation, start: [2, 5], keys: "wdgeg." },
  { text: navigation, start: [2, 5], keys: ["i", "Z", "Backspace", "Escape", "g", "."] },
  { text: navigation, start: [2, 5], keys: ["v", "l", "g", "Escape"] },
  { text: separators, start: [1, 1], keys: "f," },
  { text: separators, start: [1, 1], keys: "t," },
  { text: separators, start: [1, 1], keys: "2f," },
  { text: separators, start: [1, 1], keys: "2t," },
  { text: separators, start: [1, 8], keys: "F," },
  { text: separators, start: [1, 8], keys: "T," },
  { text: separators, start: [1, 8], keys: "f," },
  { text: separators, start: [1, 8], keys: "vhhF," },
  { text: separators, start: [1, 1], keys: ["%", "Alt-s", "Alt-;", "f", ","] },
  { text: separators, start: [1, 1], keys: ["f", ",", "2", "Alt-."] },
  { text: separators, start: [1, 1], keys: ["2", "t", ",", "Alt-."] },
  { text: separators, start: [1, 1], keys: ["v", "l", "f", "Escape"] },
  { text: separators, start: [1, 1], keys: "fzw" },
  { text: separators, start: [1, 1], keys: ["f", "Enter"] },
  { text: separators, start: [1, 1], keys: ["2", "t", "Enter"] },
  { text: separators, start: [2, 3], keys: ["F", "Enter"] },
  { text: separators, start: [2, 3], keys: ["v", "T", "Enter"] },
  { text: "x 🙂 你 y\n", start: [1, 1], keys: "f你" },
  { text: "first: second\n", start: [1, 1], keys: "f:" },
  { text: "a\tb c\n", start: [1, 1], keys: ["f", "Tab"] },
  { text: "a\tb c\n", start: [1, 1], keys: ["f", " "] },
  { text: "one,two,three\n", start: [1, 1], keys: "f,d", yank: ["one,"] },
  { text: viewportText, start: [1, 4], keys: "gt", window: { rows: 12 } },
  { text: viewportText, start: [1, 4], keys: "gc", window: { rows: 12 } },
  { text: viewportText, start: [1, 4], keys: "gb", window: { rows: 12 } },
  { text: viewportText, start: [1, 4], keys: "2gt", window: windowed },
  { text: viewportText, start: [1, 4], keys: "9gc", window: windowed },
  { text: viewportText, start: [1, 4], keys: "3gb", window: windowed },
  { text: viewportText, start: [1, 4], keys: "99gb", window: windowed },
  { text: viewportText, start: [12, 4], keys: "vgb", window: scrolled },
  { text: viewportText, start: [12, 4], keys: "gc", window: scrolled },
  { text: "alpha\nbeta\n", start: [1, 4], keys: "gb", window: windowed },
  {
    text: "abcdefghijklmno pqrstuvwxyzabcd\nsecond\nthird\nfourth\n",
    start: [1, 1],
    keys: "2gt",
    window: windowed,
    wrapWidth: 20,
  },
  {
    text: "one two three four\n",
    start: [1, 6],
    keys: "gwaa",
    window: windowed,
    jumpLabel: "aa",
  },
  {
    text: "one two three four\n",
    start: [1, 6],
    keys: "gwab",
    window: windowed,
    jumpLabel: "ab",
  },
  {
    text: "one two three four\n",
    start: [1, 6],
    keys: "vgwaa",
    window: windowed,
    jumpLabel: "aa",
  },
  {
    text: "one two three four\n",
    start: [1, 6],
    keys: "vgwab",
    window: windowed,
    jumpLabel: "ab",
  },
  {
    text: "one two three four\n",
    start: [1, 6],
    keys: ["v", "g", "w", "a", "Escape"],
    window: windowed,
    jumpLabel: "aa",
  },
  {
    text: "one two three four\n",
    start: [1, 6],
    keys: "gwaz",
    window: windowed,
    jumpLabel: "aa",
  },
  { text: "x + y\nz\n", start: [1, 1], keys: "gwj", window: windowed },
  {
    text: "a 🙂 café => 你好\ntwo words\n",
    start: [1, 3],
    keys: "gwaa",
    window: windowed,
    jumpLabel: "aa",
  },
  { text: viewportText, start: [12, 3], keys: "gwba", window: scrolled, jumpLabel: "ba" },
  { text: "🙂one\ntwo", start: [2, 1], keys: "wd" },
  { text: "hi 🙂test\nnext\n", start: [1, 4], keys: "w" },
  { text: "hi 🙂test\nnext\n", start: [1, 4], keys: "wd" },
  { text: "hi 🙂test\nnext\n", start: [2, 1], keys: "b" },
  { text: "one two\nfour five\n", start: [1, 1], keys: ["%", "Alt-s", "Alt-;"] },
  {
    text: "one two\nfour five\n",
    start: [1, 1],
    keys: ["%", "Alt-s", "Alt-;", "d"],
    yank: ["one two", "four five"],
  },
  { text: words, start: [1, 1], keys: ["i", "Z", "Escape"] },
  { text: words, start: [1, 1], keys: ["i", "Z", "Escape", "u"] },
  { text: words, start: [1, 1], keys: ["a", "Z", "Escape"] },
  { text: words, start: [1, 5], keys: "miw" },
  { text: "(one) two\n", start: [1, 1], keys: "mm" },
  { text: words, start: [1, 1], keys: ["%", "s", "t", "w", "o", "Enter"] },
  { text: words, start: [1, 1], keys: ["/", "t", "w", "o", "Enter"] },
  { text: "one two three\nfour five\n", start: [1, 2], keys: "j" },
  { text: words, start: [1, 1], keys: ["Ctrl-c"] },
  { text: words, start: [1, 1], keys: ["Alt-o"] },
  { text: lines, start: [1, 3], keys: "2x" },
  { text: lines, start: [1, 3], keys: "xx" },
  { text: lines, start: [2, 5], keys: ["Alt-;", "X"] },
  { text: lines, start: [1, 3], keys: ["v", "j", "j", "Alt-;", "Alt-x"] },
  { text: lines, start: [1, 3], keys: "xyp", yank: ["alpha\n"] },
  { text: lines, start: [2, 4], keys: "xdu", yank: ["  beta\n"] },
  { text: lines, start: [1, 3], keys: "J" },
  { text: lines, start: [1, 3], keys: ["3", "x", "Alt-J"] },
  { text: lines, start: [1, 3], keys: ["v", "3", "x", "Alt-J", "u", "U"] },
  { text: "alpha\n  beta", start: [2, 4], keys: "xJ" },
  {
    text: "aa\n  beta\nspare\naa\n  gamma\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", "X", "Alt-J"],
  },
  {
    text: "// alpha\n  // beta\n// gamma\n",
    language: "javascript",
    start: [1, 4],
    keys: "3xJ",
  },
  { text: "alpha\nbeta\n", start: [1, 2], keys: ">" },
  { text: '{"items":[]}\n', language: "json", start: [1, 3], keys: ">" },
  { text: "const page = <Card />;\n", language: "tsx", start: [1, 3], keys: "2>" },
  {
    text: "if (ready) {\n    first();\n    second();\n}\n",
    language: "javascript",
    start: [2, 6],
    keys: "2>",
  },
  { text: "alpha\n\t\tbeta\n\t\tgamma\n", start: [2, 4], keys: "2<" },
  { text: "alpha\n   \tbeta\n  gamma\n    delta\n", start: [1, 1], keys: "%<" },
  { text: "alpha\n  \n", start: [2, 1], keys: "v>" },
  {
    text: "aa aa\nother\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", ">"],
  },
  { text: lines, start: [2, 4], keys: ["v", "x", "Alt-;", ">", "u"] },
  { text: lines, start: [1, 3], keys: "%2>uU" },
  { text: "root\n  nested\n\t\t\n\n", start: [1, 2], keys: "%<" },
  { text: "root\n  nested\n  tail\n", start: [1, 2], keys: "%<>" },
  { text: indented, start: [2, 4], keys: ["o", "h", "i", "Escape"] },
  { text: indented, start: [2, 4], keys: ["o", "Escape"] },
  { text: indented, start: [2, 4], keys: ["O", "Z", "Escape"] },
  { text: "  first\nsecond", start: [1, 4], keys: ["O", "Z", "Escape", "u", "U"] },
  { text: "", start: [1, 1], keys: ["o", "Z", "Escape", "u"] },
  { text: "last", start: [1, 2], keys: ["o", "Z", "Escape"] },
  { text: indented, start: [2, 4], keys: ["2", "o", "Z", "Escape"] },
  { text: indented, start: [2, 4], keys: ["2", "O", "Escape"] },
  {
    text: "aa aa\nspare\naa\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", "o", "Z", "Escape"],
  },
  {
    text: "one\n two\nthree\n",
    start: [1, 2],
    keys: ["v", "j", "Alt-;", "o", "Z", "Escape"],
  },
  {
    text: "if (ready) {\n  // comment\n}\n",
    language: "javascript",
    start: [2, 7],
    keys: ["o", "Z", "Escape"],
  },
  { text: indented, start: [2, 7], keys: ["I", "Z", "Escape"] },
  { text: indented, start: [2, 4], keys: ["A", "Z", "Escape"] },
  { text: "  \nlast\n", start: [1, 2], keys: ["I", "Z", "Escape"] },
  { text: "  \nlast\n", start: [1, 1], keys: ["A", "Z", "Escape"] },
  { text: "  🙂 last", start: [1, 4], keys: ["I", "Z", "Escape"] },
  { text: "last", start: [1, 2], keys: ["A", "Z", "Escape"] },
  { text: "", start: [1, 1], keys: ["A", "Z", "Escape", "u"] },
  {
    text: "aa aa\n  aa\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", "I", "Z", "Escape"],
  },
  {
    text: "aa aa\n  aa\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", "A", "Z", "Escape"],
  },
  {
    text: "one\n two\nthree\n",
    start: [1, 2],
    keys: ["v", "j", "Alt-;", "I", "Z", "Escape"],
  },
  {
    text: "one\n two\nthree\n",
    start: [1, 2],
    keys: ["3", "A", "Z", "Escape", "u", "U"],
  },
  { text: indented, start: [2, 7], keys: ["i", "Enter", "Z", "Escape"] },
  { text: indented, start: [2, 4], keys: ["A", "Enter", "Z", "Escape"] },
  { text: "foo   bar\n", start: [1, 7], keys: ["i", "Enter", "Escape"] },
  { text: "  text\n", start: [1, 2], keys: ["i", "Enter", "Z", "Escape"] },
  { text: "{}", start: [1, 2], keys: ["i", "Enter", "Z", "Escape"] },
  { text: "head\n  ()\n", start: [2, 4], keys: ["i", "Enter", "Z", "Escape"] },
  { text: "hello🙂world\n", start: [1, 7], keys: ["i", "Enter", "Z", "Escape"] },
  { text: "alpha beta\n", start: [1, 4], keys: ["i", "Ctrl-j", "Z", "Escape"] },
  { text: "alpha beta\n", start: [1, 4], keys: ["a", "Enter", "Z", "Escape"] },
  {
    text: "aa aa\n  aa\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", "i", "Enter", "Z", "Escape"],
  },
  { text: indented, start: [2, 7], keys: ["i", "Enter", "Z", "Escape", "u", "U"] },
  {
    text: "root\n  // hello\nnext\n",
    language: "javascript",
    start: [2, 8],
    keys: ["A", "Enter", "Z", "Escape"],
  },
  {
    text: "  // hello\n",
    language: "javascript",
    start: [1, 6],
    keys: ["A", "Enter", "Escape"],
  },
  { text: indented, start: [2, 3], keys: ["i", "Backspace", "Escape"] },
  {
    text: "root\n  inside\n    more\n",
    start: [3, 4],
    keys: ["i", "Backspace", "Escape"],
  },
  { text: "root\n\tinside\n", start: [2, 2], keys: ["i", "Backspace", "Escape"] },
  { text: "{}\n", start: [1, 2], keys: ["i", "Backspace", "Escape"] },
  { text: "a👍🏽z\n", start: [1, 3], keys: ["i", "Backspace", "Escape"] },
  { text: "one\ntwo\n", start: [2, 1], keys: ["i", "Backspace", "Escape"] },
  { text: "a👍🏽z\n", start: [1, 2], keys: ["i", "Delete", "Escape"] },
  { text: "one\ntwo\n", start: [1, 2], keys: ["A", "Ctrl-d", "Escape"] },
  { text: "last", start: [1, 3], keys: ["a", "Delete", "Escape"] },
  { text: "last", start: [1, 2], keys: ["A", "Delete", "Escape"] },
  { text: "last", start: [1, 1], keys: ["i", "Backspace", "Escape"] },
  { text: words, start: [1, 3], keys: ["A", "Ctrl-w", "Escape"] },
  { text: words, start: [1, 5], keys: ["i", "Alt-d", "Escape"] },
  {
    text: "aa aa\n  aa\n",
    start: [1, 1],
    keys: ["%", "s", "a", "a", "Enter", "i", "Delete", "Escape", "u", "U"],
  },
  { text: words, start: [1, 3], keys: ["A", "Alt-Backspace", "Escape", "u"] },
  {
    text: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu\nnext line\n",
    start: [1, 2],
    keys: "jjk",
    wrapWidth: 24,
  },
];

if (["1", "json"].includes(process.env.HELIX_WASM_SYNTAX ?? "")) {
  const nested = '{"items":[10,20,30],"next":42}\n';
  const inner = nested.indexOf("20") + 1;
  const children = "const result = fn(alpha, beta, gamma);\n";
  const callArgument = children.indexOf("beta") + 2;
  const tsNodes = "const item: Thing = { count: 7 };\n";
  const tsStart = tsNodes.indexOf("count") + 3;
  const jsxNodes = 'const node = <Card title="示例"><Item /><Item /></Card>;\n';
  const jsxStart = jsxNodes.indexOf("Item") + 2;
  cases.push(
    { text: nested, start: [1, inner], language: "json", keys: ["Alt-a"] },
    {
      text: nested,
      start: [1, inner],
      language: "json",
      keys: ["Alt-o", "Alt-o", "Alt-I"],
    },
    {
      text: nested,
      start: [1, inner],
      language: "json",
      keys: ["Alt-o", "Alt-o", "Alt-Shift-ArrowDown"],
    },
    { text: nested, start: [1, inner], language: "json", keys: ["Alt-e"] },
    { text: nested, start: [1, inner + 1], language: "json", keys: ["Alt-b"] },
    { text: nested, start: [1, inner], language: "json", keys: ["Alt-b", "Alt-."] },
    { text: nested, start: [1, inner], language: "json", keys: ["v", "Alt-e"] },
    {
      text: nested,
      start: [1, inner + 1],
      language: "json",
      keys: ["v", "Alt-b", "Alt-."],
    },
    { text: nested, start: [1, inner], language: "json", keys: ["Alt-b", "v", "Alt-."] },
    { text: nested, start: [1, inner], language: "json", keys: ["3", "Alt-e"] },
    { text: nested, start: [1, inner], language: "json", keys: ["Alt-o", "2", "Alt-."] },
    {
      text: nested,
      start: [1, inner],
      language: "json",
      keys: ["Alt-o", "Alt-.", "Alt-i", "Alt-."],
    },
    {
      text: nested,
      start: [1, inner],
      language: "json",
      keys: ["Alt-o", "Alt-a", "Alt-p", "Alt-."],
    },
    {
      text: nested,
      start: [1, inner],
      language: "json",
      keys: [
        "Alt-ArrowUp",
        "Alt-ArrowUp",
        "Alt-ArrowDown",
        "Alt-ArrowRight",
        "Alt-ArrowLeft",
      ],
    },
    {
      text: nested,
      start: [1, inner + 1],
      language: "json",
      keys: ["Alt-;", "Alt-a", "Alt-;"],
    },
    {
      text: nested,
      start: [1, inner],
      language: "json",
      keys: ["Alt-o", "Alt-o", "Alt-I", "d", "u"],
    },
    { text: children, start: [1, callArgument], language: "javascript", keys: ["Alt-a"] },
    {
      text: tsNodes,
      start: [1, tsStart],
      language: "typescript",
      keys: ["Alt-o", "Alt-e", "Alt-."],
    },
    {
      text: jsxNodes,
      start: [1, jsxStart],
      language: "tsx",
      keys: ["Alt-o", "Alt-b", "Alt-."],
    },
  );
  const firstFunction = "function first(alpha, beta) { return alpha; }";
  const secondFunction = "function second(gamma, delta) { return delta; }";
  const functions = `// lead 🙂\n${firstFunction}\n// between\n${secondFunction}\n// tail\n`;
  const classes = "// lead\nclass First {}\n\nclass Second {}\n// tail\n";
  const entries = '{"first":1,"second":2,"third":3}\n';
  const enumEntries = "// lead\nenum Kind { First = 1, Second = 2 }\n";
  const components =
    "// lead\nconst First = () => <Card />;\nconst Second = () => <Other />;\n";
  cases.push(
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: "]f",
      syntaxFragment: firstFunction,
    },
    {
      text: functions,
      language: "javascript",
      start: [5, 2],
      keys: "[f",
      syntaxFragment: secondFunction,
    },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: "2]f",
      syntaxFragment: secondFunction,
    },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: "]2f",
      syntaxFragment: secondFunction,
    },
    {
      text: functions,
      language: "javascript",
      start: [5, 2],
      keys: "2[f",
      syntaxFragment: firstFunction,
    },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: ["]", "f", "Alt-."],
      syntaxFragment: secondFunction,
    },
    { text: functions, language: "javascript", start: [5, 2], keys: "v[f" },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: ["]", "f", "v", "Alt-."],
    },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: ["]", "f", "d", "Alt-."],
    },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: ["A", "Z", "Escape", "]", "f"],
      syntaxFragment: firstFunction,
    },
    { text: functions, language: "javascript", start: [2, 1], keys: "]a" },
    { text: functions, language: "javascript", start: [4, 45], keys: "[a" },
    {
      text: functions,
      language: "javascript",
      start: [2, 2],
      keys: "]c",
      syntaxFragment: "// between",
    },
    {
      text: functions,
      language: "javascript",
      start: [4, 2],
      keys: "[c",
      syntaxFragment: "// between",
    },
    { text: functions, language: "javascript", start: [1, 1], keys: "]T" },
    {
      text: functions,
      language: "javascript",
      start: [1, 1],
      keys: [
        "%",
        "s",
        "l",
        "e",
        "a",
        "d",
        "|",
        "b",
        "e",
        "t",
        "w",
        "e",
        "e",
        "n",
        "Enter",
        "]",
        "f",
      ],
    },
    {
      text: `// lead\n${firstFunction}`,
      language: "javascript",
      start: [1, 2],
      keys: "]f",
    },
    {
      text: classes,
      language: "javascript",
      start: [1, 1],
      keys: "]t",
      syntaxFragment: "class First {}",
    },
    {
      text: classes,
      language: "javascript",
      start: [5, 2],
      keys: "[t",
      syntaxFragment: "class Second {}",
    },
    {
      text: entries,
      language: "json",
      start: [1, 1],
      keys: "]e",
      syntaxFragment: '"first":1',
    },
    {
      text: entries,
      language: "json",
      start: [1, 1],
      keys: "2]e",
      syntaxFragment: '"second":2',
    },
    {
      text: entries,
      language: "json",
      start: [1, entries.indexOf('"third"') + 3],
      keys: "[e",
      syntaxFragment: '"second":2',
    },
    { text: enumEntries, language: "typescript", start: [1, 1], keys: "]e" },
    {
      text: components,
      language: "tsx",
      start: [1, 1],
      keys: "2]f",
      syntaxFragment: "() => <Other />",
    },
  );
  const json = '{"key":[10,20,30],"nested":{"other":true}}\n';
  const first = json.indexOf("10") + 1;
  const middle = json.indexOf("20") + 1;
  const last = json.indexOf("30") + 1;
  cases.push(
    {
      text: "const value = {};\n",
      language: "javascript",
      start: [1, 16],
      keys: ["i", "Enter", "Z", "Escape"],
    },
    {
      text: "if (ready) {\n}\n",
      language: "javascript",
      start: [1, 4],
      keys: ["A", "Enter", "Z", "Escape"],
    },
    { text: "{\n\n}\n", language: "json", start: [2, 1], keys: ["A", "Z", "Escape"] },
    {
      text: "if (ready) {\n\n}\n",
      language: "javascript",
      start: [2, 1],
      keys: ["I", "Z", "Escape"],
    },
    {
      text: "if (ready) {\n\n}\n",
      language: "javascript",
      start: [2, 1],
      keys: ["A", "Z", "Escape", "u"],
    },
    {
      text: "if (ready) {\n\n}\n",
      language: "javascript",
      start: [2, 1],
      keys: ["I", "Escape"],
    },
    {
      text: "if (ready) {\n\n}\n",
      language: "javascript",
      start: [1, 1],
      keys: ["%", "Alt-s", "I", "Z", "Escape"],
    },
    { text: "{\n}\n", language: "json", start: [1, 1], keys: ["o", "Z", "Escape"] },
    {
      text: "if (ready) {\n}\n",
      language: "javascript",
      start: [1, 4],
      keys: ["o", "Z", "Escape"],
    },
    {
      text: "if (ready) {\n}\n",
      language: "javascript",
      start: [2, 1],
      keys: ["O", "Z", "Escape"],
    },
    {
      text: json,
      language: "json",
      start: [1, first],
      keys: ["Alt-o"],
      syntaxFragment: "10",
    },
    {
      text: json,
      language: "json",
      start: [1, first],
      keys: ["Alt-o", "Alt-o", "Alt-i"],
    },
    { text: json, language: "json", start: [1, middle], keys: ["Alt-o", "Alt-n"] },
    { text: json, language: "json", start: [1, last], keys: ["Alt-o", "Alt-p"] },
    { text: json, language: "json", start: [1, first], keys: ["d", "Alt-o"] },
    {
      text: json,
      language: "json",
      start: [1, first],
      keys: "mae",
      syntaxFragment: "10",
    },
    {
      text: json,
      language: "json",
      start: [1, first],
      keys: ["%", "s", "0", "Enter", "Alt-;", "Alt-o"],
    },
  );

  const fn = "function greet(name) {\n  return `hi ${name}`;\n}\n";
  const array = "const values = [10, 20, 30];\n";
  const embedded = 'const value = json`{"flags":[10,20]}`;\n';
  cases.push(
    {
      text: fn,
      language: "javascript",
      start: [2, 16],
      keys: ["Alt-o"],
      syntaxFragment: "name",
    },
    {
      text: fn,
      language: "javascript",
      start: [2, 16],
      keys: ["Alt-o", "Alt-o", "Alt-i"],
    },
    {
      text: array,
      language: "javascript",
      start: [1, array.indexOf("20") + 1],
      keys: ["Alt-o", "Alt-n"],
    },
    {
      text: array,
      language: "javascript",
      start: [1, array.indexOf("20") + 1],
      keys: ["Alt-o", "Alt-p"],
    },
    { text: fn, language: "javascript", start: [2, 16], keys: ["d", "Alt-o"] },
    {
      text: embedded,
      language: "javascript",
      start: [1, embedded.indexOf("10") + 1],
      keys: ["Alt-o", "Alt-o"],
      syntaxFragment: "[10,20]",
    },
    { text: fn, language: "javascript", start: [2, 16], keys: "mif" },
    { text: fn, language: "javascript", start: [2, 16], keys: "maf" },
    {
      text: array,
      language: "javascript",
      start: [1, array.indexOf("[") + 1],
      keys: "mm",
    },
  );

  const types = "type Pair = [Alpha, Beta];\n";
  const alpha = types.indexOf("Alpha") + 2;
  const beta = types.indexOf("Beta") + 2;
  const generic = "function identity<T>(value: T): T {\n  return value;\n}\n";
  const jsx = 'const page = <Card title="Hello"><strong>{value}</strong></Card>;\n';
  const render =
    "const render = (value: string) => {\n  return <strong>{value}</strong>;\n};\n";
  const value = jsx.indexOf("value") + 2;
  cases.push(
    {
      text: types,
      language: "typescript",
      start: [1, alpha],
      keys: ["Alt-o", "Alt-n"],
      syntaxFragment: ",",
    },
    {
      text: types,
      language: "typescript",
      start: [1, alpha],
      keys: ["Alt-o", "Alt-n", "Alt-n"],
      syntaxFragment: "Beta",
    },
    {
      text: types,
      language: "typescript",
      start: [1, beta],
      keys: ["Alt-o", "Alt-p", "Alt-p"],
      syntaxFragment: "Alpha",
    },
    {
      text: generic,
      language: "typescript",
      start: [2, 11],
      keys: "mif",
      syntaxFragment: "{\n  return value;\n}",
    },
    { text: generic, language: "typescript", start: [2, 11], keys: "maf" },
    {
      text: generic,
      language: "typescript",
      start: [2, 11],
      keys: [...typed("lang text"), "m", "i", "f"],
    },
    { text: fn, start: [2, 16], keys: [...typed("lang javascript"), "m", "i", "f"] },
    {
      text: array,
      language: "javascript",
      start: [1, 1],
      keys: [...typed("set smart-tab.enable false"), "A", "Tab", "x", "Escape"],
    },
    {
      text: jsx,
      language: "tsx",
      start: [1, value],
      keys: ["Alt-o", "Alt-o"],
      syntaxFragment: "{value}",
    },
    {
      text: jsx,
      language: "tsx",
      start: [1, value],
      keys: ["Alt-o", "Alt-o", "Alt-i"],
      syntaxFragment: "value",
    },
    {
      text: jsx,
      language: "tsx",
      start: [1, value],
      keys: ["d", "Alt-o"],
      syntaxFragment: "vlue",
    },
    {
      text: render,
      language: "tsx",
      start: [2, 20],
      keys: "mif",
      syntaxFragment: "{\n  return <strong>{value}</strong>;\n}",
    },
  );
}

// Each capability in wdio.conf.ts runs its own part of the fixtures.
const part = Number(process.env.WDIO_WORKER_ID!.split("-")[0]) % parts;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function offset(text: string, line: number, column: number) {
  const lines = text.split("\n");
  const lineStart = lines
    .slice(0, line - 1)
    .reduce((sum, value) => sum + value.length + 1, 0);
  const lineText = lines[line - 1];
  return (
    lineStart + ([...graphemes.segment(lineText)][column - 1]?.index ?? lineText.length)
  );
}

type Selection = { anchor: number; head: number };
interface ProbeResult {
  doc: string;
  selections: Selection[];
  mainIndex: number;
  mode: string;
  register: string[] | null;
}

// Where build-native.sh puts native hx, with and without the probe.
const target = fileURLToPath(new URL("../../engine/target", import.meta.url));
const probe = join(target, "native/target/debug/hx");
const release = join(target, "native-hx");
const languageExtensions = {
  json: "json",
  javascript: "js",
  typescript: "ts",
  tsx: "tsx",
};
const terminalKeys: Readonly<Record<string, string | undefined>> = {
  Escape: "\x1b",
  Enter: "\r",
  Home: "\x1b[H",
  End: "\x1b[F",
  Tab: "\t",
  "Shift-Tab": "\x1b[Z",
  ArrowDown: "\x1b[B",
  ArrowUp: "\x1b[A",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  "Alt-ArrowUp": "\x1b[1;3A",
  "Alt-ArrowDown": "\x1b[1;3B",
  "Alt-ArrowRight": "\x1b[1;3C",
  "Alt-ArrowLeft": "\x1b[1;3D",
  "Alt-Shift-ArrowDown": "\x1b[1;4B",
  Backspace: "\x7f",
  Delete: "\x1b[3~",
  PageDown: "\x1b[6~",
  PageUp: "\x1b[5~",
  "Ctrl-r": "\x12",
  "Ctrl-a": "\x01",
  "Ctrl-b": "\x02",
  "Ctrl-c": "\x03",
  "Ctrl-d": "\x04",
  "Ctrl-f": "\x06",
  "Ctrl-h": "\x08",
  "Ctrl-j": "\n",
  "Ctrl-i": "\t",
  "Ctrl-k": "\x0b",
  "Ctrl-o": "\x0f",
  "Ctrl-s": "\x13",
  "Ctrl-u": "\x15",
  "Ctrl-w": "\x17",
  "Ctrl-x": "\x18",
  "Alt-Backspace": "\x1b\x7f",
};
const browserKeys: Readonly<Record<string, string | undefined>> = {
  Escape: Key.Escape,
  Enter: Key.Enter,
  Home: Key.Home,
  End: Key.End,
  Tab: Key.Tab,
  ArrowDown: Key.ArrowDown,
  ArrowUp: Key.ArrowUp,
  ArrowRight: Key.ArrowRight,
  ArrowLeft: Key.ArrowLeft,
  Backspace: Key.Backspace,
  Delete: Key.Delete,
  PageDown: Key.PageDown,
  PageUp: Key.PageUp,
};

/** Writes a keymap as the tables of a TOML file. */
function keyTables(keys: HelixKeyBindings, path: string): string {
  const entries = Object.entries(keys).map(([key, value]) => [
    JSON.stringify(key),
    value,
  ]);
  const isTable = (value: unknown) => typeof value === "object" && !Array.isArray(value);
  return [
    `[${path}]`,
    ...entries
      .filter(([, value]) => !isTable(value))
      .map(([key, value]) => `${key as string} = ${JSON.stringify(value)}`),
    ...entries
      .filter(([, value]) => isTable(value))
      .map(([key, value]) =>
        keyTables(value as HelixKeyBindings, `${path}.${key as string}`),
      ),
  ].join("\n");
}

function nativeResult(fixture: Fixture, executable?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "helix-parity-"));
  try {
    const filename = `input.${fixture.language ? languageExtensions[fixture.language] : "txt"}`;
    writeFileSync(join(cwd, filename), fixture.text);
    const wrapping =
      fixture.wrapWidth === undefined
        ? ""
        : `text-width = ${fixture.wrapWidth}\n[editor.soft-wrap]\nenable = true\nwrap-at-text-width = true\n`;
    writeFileSync(
      join(cwd, "hx.toml"),
      '[editor]\ninsert-final-newline = false\nauto-format = false\nclipboard-provider = "none"\n' +
        (fixture.window?.scrolloff === undefined
          ? ""
          : `scrolloff = ${fixture.window.scrolloff}\n`) +
        wrapping +
        keyTables(fixture.bindings ?? {}, "keys"),
    );
    const prelude = fixture.window?.scrollAtCursorLine ? ["z", "t"] : [];
    const keys = [...prelude, ...fixture.keys].map(
      (key) =>
        terminalKeys[key] ??
        (key.startsWith("Alt-")
          ? "\x1b" + key.slice(4)
          : key.startsWith("Paste:")
            ? `\x1b[200~${key.slice(6)}\x1b[201~`
            : key),
    );
    const output = join(cwd, "probe.json");
    execFileSync(
      "expect",
      [
        fileURLToPath(new URL("./native-hx.exp", import.meta.url)),
        executable ?? release,
        `${filename}:${fixture.start.join(":")}`,
        fixture.register ?? '"',
        ...keys,
      ],
      {
        cwd,
        timeout: 15000,
        env: {
          ...process.env,
          HELIX_RUNTIME: join(target, "native/runtime"),
          XDG_CONFIG_HOME: cwd,
          XDG_CACHE_HOME: cwd,
          ...(fixture.window && { HELIX_PARITY_ROWS: String(fixture.window.rows + 2) }),
          ...(executable && { HELIX_PARITY_OUTPUT: output }),
        },
      },
    );
    if (executable) {
      return JSON.parse(readFileSync(output, "utf8")) as ProbeResult;
    }
    const doc = readFileSync(join(cwd, filename), "utf8");
    const oracle = readFileSync(join(cwd, "oracle.txt"), "utf8")
      .split("\x1e")
      .filter(Boolean);
    const headerEnd = oracle[0].indexOf("\n");
    const [line, column] = oracle[0].slice(0, headerEnd).split(/\s+/).map(Number);
    return {
      doc,
      fragments: oracle.map((part) => part.slice(part.indexOf("\n") + 1)),
      cursor: offset(doc, line, column),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Presses a key with its modifiers in one request, because there are many of them. */
async function press(key: string) {
  if (key.startsWith("Paste:")) {
    await browser.execute((text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      // Firefox hides the data of a synthetic ClipboardEvent.
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
      document.activeElement!.dispatchEvent(event);
    }, key.slice(6));
    return;
  }
  const [, modifiers, name] = /^((?:(?:Alt|Ctrl|Shift)-)*)(.+)$/su.exec(key)!;
  const keys = [
    ...(modifiers.includes("Alt-") ? [Key.Alt] : []),
    ...(modifiers.includes("Ctrl-") ? [Key.Control] : []),
    ...(modifiers.includes("Shift-") ? [Key.Shift] : []),
    browserKeys[name] ?? name,
  ];
  await browser.performActions([
    {
      type: "key",
      id: "keyboard",
      actions: [
        ...keys.map((value) => ({ type: "keyDown", value })),
        ...keys.reverse().map((value) => ({ type: "keyUp", value })),
      ],
    },
  ]);
}

async function focusInWindow(
  name: "cm5" | "cm6",
  windowConfig: Fixture["window"],
  startLine: number,
  wrapWidth?: number,
) {
  await browser.execute(
    async (editor, windowConfig, startLine, wrapWidth) => {
      const { cm5, cm6 } = window.helixParity;
      if (!windowConfig) {
        window.helixParity[editor].focus();
        return;
      }
      const frame = () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const line = windowConfig.scrollAtCursorLine ? startLine : 1;
      if (editor === "cm5") {
        const panel = cm5.getWrapperElement().querySelector(".cm-helix-panel")!;
        const height =
          windowConfig.rows * cm5.defaultTextHeight() +
          panel.getBoundingClientRect().height;
        cm5.setSize(null, height);
        if (wrapWidth) {
          const scrollbar =
            cm5.getWrapperElement().clientWidth - cm5.getScrollInfo().clientWidth;
          const width = Math.ceil(wrapWidth * cm5.defaultCharWidth() + 8) + scrollbar;
          cm5.setSize(width, height);
        }
        cm5.getWrapperElement().scrollIntoView({ block: "center" });
        cm5.focus();
        cm5.scrollTo(0, line === 1 ? 0 : cm5.heightAtLine(line - 1, "local"));
      } else {
        cm6.dom.scrollIntoView({ block: "center" });
        await frame();
        // The status panel is outside the text viewport being sized.
        cm6.scrollDOM.style.flex = "none";
        cm6.scrollDOM.style.height = `${windowConfig.rows * cm6.defaultLineHeight}px`;
        cm6.scrollDOM.style.overflow = "auto";
        if (wrapWidth) {
          const scrollbar = cm6.scrollDOM.offsetWidth - cm6.scrollDOM.clientWidth;
          cm6.dom.style.width = `${Math.ceil(wrapWidth * cm6.defaultCharacterWidth + 8) + scrollbar}px`;
        }
        cm6.dom.scrollIntoView({ block: "center" });
        cm6.focus();
        await frame();
        cm6.scrollDOM.scrollTop =
          line === 1
            ? 0
            : cm6.lineBlockAt(cm6.state.doc.line(line).from).top +
              cm6.documentPadding.top;
      }
      await frame();
      await frame();
    },
    name,
    windowConfig ?? null,
    startLine,
    wrapWidth ?? null,
  );
}

describe("CM5 and CM6 share the upstream Helix WASM engine", () => {
  before(async () => {
    for (const executable of [release, probe]) {
      const version = execFileSync(executable, ["--version"], { encoding: "utf8" });
      expect(version).toContain("25.07.1 (a05c151b)");
    }
    await browser.url("/");
    await expect($("#status")).toHaveText("Helix WASM ready");
  });

  it("checks the unmodified native release's count semantics", () => {
    expect(nativeResult({ text: words, start: [1, 1], keys: "2wd" })).toEqual({
      doc: "one three\n",
      cursor: 4,
      fragments: ["t"],
    });
  });

  it("groups composition edits into one Rust undo without intercepting composing keys", async () => {
    await browser.execute(() => window.helixParity.reset("one two\n", 0));
    for (const name of ["cm5", "cm6"] as const) {
      await browser.execute((name) => window.helixParity[name].focus(), name);
      await press("i");
      await browser.execute((name) => {
        const { cm5, cm6 } = window.helixParity;
        const input = name === "cm5" ? cm5.getInputField() : cm6.contentDOM;
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            isComposing: true,
            bubbles: true,
          }),
        );
        if (name === "cm5") {
          cm5.operation(() => {
            cm5.replaceRange("n", { line: 0, ch: 0 }, undefined, "+input");
            cm5.replaceRange("你", { line: 0, ch: 0 }, { line: 0, ch: 1 }, "+input");
          });
        } else {
          cm6.dispatch({
            changes: { from: 0, insert: "n" },
            userEvent: "input.type.compose",
          });
          cm6.dispatch({
            changes: { from: 0, to: 1, insert: "你" },
            userEvent: "input.type.compose",
          });
        }
        input.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "你" }),
        );
      }, name);
      expect(
        await browser.execute(
          (name) => window.helixParity.controller(name).getMode(),
          name,
        ),
      ).toEqual("insert");
      await press("Escape");
      await press("u");
      const doc = await browser.execute((name) => {
        const { cm5, cm6 } = window.helixParity;
        return name === "cm5" ? cm5.getValue() : cm6.state.doc.toString();
      }, name);
      expect(doc).toEqual("one two\n");
    }
  });

  it("does not scroll the page when an editor opens", async () => {
    const scrolled = await browser.execute(async () => {
      const spacer = document.createElement("div");
      spacer.style.height = "3000px";
      document.body.prepend(spacer);
      window.scrollTo(0, 0);
      window.helixParity.reset("one\ntwo\n", 0);
      for (let i = 0; i < 3; i += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      const { scrollY } = window;
      spacer.remove();
      return scrollY;
    });
    expect(scrolled).toBe(0);
  });

  const editors = ["cm5", "cm6"] as const;
  const open = (name: "cm5" | "cm6", text = "one two\n") =>
    browser.execute(
      (name, text) => {
        window.helixParity.reset(text, 0);
        window.helixParity[name].focus();
      },
      name,
      text,
    );
  const registers = (name: "cm5" | "cm6", register: string) =>
    browser.execute(
      (name, register) => window.helixParity.controller(name).readRegister(register),
      name,
      register,
    );

  for (const name of editors) {
    it(`clears the message with the next input in ${name}`, async () => {
      await open(name);
      const message = $(`#${name} .cm-helix-message`);
      const fail = async () => {
        for (const key of ['"', "z", "q"]) {
          await press(key);
        }
        await expect(message).toHaveText("Register [z] empty");
      };
      for (const key of ["l", "Ctrl-s", "Alt-;", "Shift-Tab", "Paste:x"]) {
        await fail();
        await press(key);
        const next = key === "Ctrl-s" ? "Selection saved to jumplist" : "";
        await expect(message).toHaveText(next);
      }
      await fail();
      await browser.action("key").down(Key.Shift).up(Key.Shift).perform();
      await expect(message).toHaveText("Register [z] empty");
      await $(name === "cm5" ? "#cm5 .CodeMirror-line" : "#cm6 .cm-line").click();
      await expect(message).toHaveText("");
    });

    it(`goes back to the oldest command first with ArrowDown in ${name}`, async () => {
      await open(name);
      for (const key of [...typed("1"), ...typed("open  x"), ...typed("open  x"), ":"]) {
        await press(key);
      }
      const input = $(`#${name} .cm-helix-prompt input`);
      for (const [key, value] of [
        ["ArrowDown", "1"],
        ["ArrowUp", "1"],
        ["Ctrl-n", "open  x"],
        ["Ctrl-n", "open  x"],
        ["Ctrl-p", "1"],
      ]) {
        await press(key);
        await expect(input).toHaveValue(value);
      }
      await press("Escape");
      expect(await registers(name, ":")).toEqual(["open  x", "1"]);
    });

    it(`completes commands and inserts registers in the prompt of ${name}`, async () => {
      await open(name);
      const input = $(`#${name} .cm-helix-prompt input`);
      const help = $(`#${name} .cm-helix-completion-help`);
      for (const key of ["e", "y", ":", "r", "e", "f", "Tab"]) {
        await press(key);
      }
      await expect(input).toHaveValue("reflow");
      await expect(help).toHaveText(expect.stringContaining("Hard-wrap"));
      for (const key of ["Escape", ":", "b", "n", "Tab"]) {
        await press(key);
      }
      await expect(input).toHaveValue("buffer-next");
      await expect(help).toHaveText("Aliases: bn, bnext");
      for (const key of ["Escape", ...typed("get text-width")]) {
        await press(key);
      }
      await expect($(`#${name} .cm-helix-message`)).toHaveText("80");
      for (const key of [":", "x", "Ctrl-r", '"']) {
        await press(key);
      }
      await expect(input).toHaveValue("xone");
      // Leaving the prompt with the mouse cancels it.
      await $(name === "cm5" ? "#cm5 .CodeMirror-line" : "#cm6 .cm-line").click();
      await expect(input).not.toBeExisting();
      expect(await registers(name, ":")).toEqual(["get text-width"]);
      await press("i");
      expect(
        await browser.execute(
          (name) => window.helixParity.controller(name).getMode(),
          name,
        ),
      ).toBe("insert");
    });
  }

  for (const height of ["300px", "auto"]) {
    it(`shows the panel of cm5 inside an editor with height ${height}`, async () => {
      const layout = await browser.execute((height) => {
        window.helixParity.reset("line\n".repeat(height === "auto" ? 5 : 60), 0);
        const { cm5 } = window.helixParity;
        cm5.setSize(null, height);
        cm5.scrollTo(0, 1e6);
        const root = cm5.getWrapperElement();
        const panel = root.querySelector(".cm-helix-panel")!;
        root.scrollIntoView({ block: "center" });
        const { top, bottom, left, width } = panel.getBoundingClientRect();
        const bar = root.querySelector<HTMLElement>(".CodeMirror-vscrollbar")!;
        const info = cm5.getScrollInfo();
        return {
          top,
          bottom,
          seen: panel.contains(
            document.elementFromPoint(left + width / 2, (top + bottom) / 2),
          ),
          editorBottom: root.getBoundingClientRect().bottom,
          editorHeight: root.offsetHeight,
          textBottom: cm5.charCoords({ line: cm5.lastLine(), ch: 0 }, "window").bottom,
          barBottom: bar.getBoundingClientRect().bottom,
          barRange: bar.scrollHeight - bar.clientHeight,
          range: info.height - info.clientHeight,
        };
      }, height);
      expect(layout.seen).toBe(true);
      expect(Math.abs(layout.bottom - layout.editorBottom)).toBeLessThan(1);
      expect(layout.textBottom).toBeLessThanOrEqual(layout.top + 1);
      if (height === "300px") {
        expect(layout.editorHeight).toBe(300);
        expect(Math.abs(layout.barBottom - layout.top)).toBeLessThan(1);
        expect(Math.abs(layout.barRange - layout.range)).toBeLessThanOrEqual(1);
      }
    });
  }

  it("only lets the user edit cm5 directly in Insert mode", async () => {
    await open("cm5");
    const type = (text: string) =>
      browser.execute((text) => {
        window.helixParity.cm5.replaceSelection(text, undefined, "+input");
        return window.helixParity.cm5.getValue();
      }, text);
    expect(await type("x")).toBe("one two\n");
    await press("i");
    expect(await type("x")).toBe("xone two\n");
  });

  it("changes the theme of cm5 and removes everything with destroy", async () => {
    await open("cm5");
    const state = () =>
      browser.execute(() => {
        const { cm5 } = window.helixParity;
        const root = cm5.getWrapperElement();
        return {
          theme: cm5.getOption("theme"),
          panels: root.querySelectorAll(".cm-helix-panel").length,
          cursors: root.querySelectorAll(".cm-helix-cursor").length,
          classes: ["cm-helix", "cm-fat-cursor"].filter((name) =>
            root.classList.contains(name),
          ),
          mode: root.getAttribute("data-helix-mode"),
          touch: cm5.getOption("selectionsMayTouch"),
        };
      });
    await browser.execute(
      () => void window.helixParity.controller("cm5").changeTheme("monokai"),
    );
    expect(await state()).toEqual({
      theme: "monokai",
      panels: 1,
      cursors: 1,
      classes: ["cm-helix", "cm-fat-cursor"],
      mode: "normal",
      touch: true,
    });
    await browser.execute(() => {
      const controller = window.helixParity.controller("cm5");
      if ("destroy" in controller) {
        controller.destroy();
      }
    });
    expect(await state()).toEqual({
      theme: "default",
      panels: 0,
      cursors: 0,
      classes: [],
      mode: null,
      touch: false,
    });
  });

  for (const name of editors) {
    it(`reports a missing clipboard and keeps the undo history in ${name}`, async () => {
      await open(name);
      await browser.execute(() =>
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: undefined,
        }),
      );
      await press("x");
      await press("d");
      for (const key of ["y", "p"]) {
        await press(" ");
        await press(key);
        await expect($(`#${name} .cm-helix-message`)).toHaveText(
          "System clipboard is unavailable",
        );
      }
      await press("u");
      expect(
        await browser.execute((name) => {
          const { cm5, cm6 } = window.helixParity;
          return name === "cm5" ? cm5.getValue() : cm6.state.doc.toString();
        }, name),
      ).toBe("one two\n");
    });
  }

  for (const name of editors) {
    it(`draws the cursors of ${name} as blocks`, async () => {
      await open(name, "a🙂b\n\nc");
      const cursors = async () =>
        browser.execute(
          (name) =>
            [...document.querySelectorAll(`#${name} .cm-helix-cursor`)].map(
              ({ textContent }) => textContent,
            ),
          name,
        );
      for (const [key, drawn, position] of [
        ["l", ["🙂"], "1:2"],
        ["v", ["🙂"], "1:2"],
        ["l", ["b"], "1:3"],
        ["l", [" "], "1:4"],
        ["Escape", [" "], "1:4"],
        ["j", [" "], "2:1"],
        ["%", ["c"], "3:1"],
        ["Alt-s", ["b", " ", "c"], "1:3"],
        ["i", ["a", " ", "c"], "1:1"],
        ["Escape", ["a", " ", "c"], "1:1"],
        ["d", [" "], "1:1"],
      ] as const) {
        await press(key);
        expect({ key, drawn: await cursors() }).toEqual({ key, drawn });
        await expect($(`#${name} .cm-helix-position`)).toHaveText(position);
      }
    });
  }

  it("changes the theme and restores a snapshot in CM6", async () => {
    await open("cm6");
    const color = () =>
      browser.execute(() => getComputedStyle(window.helixParity.cm6.dom).color);
    const message = $("#cm6 .cm-helix-message");
    const before = await color();
    for (const key of typed("theme tinted")) {
      await press(key);
    }
    expect(await color()).not.toBe(before);
    for (const key of typed("theme")) {
      await press(key);
    }
    await expect(message).toHaveText("tinted");
    for (const key of typed("theme nope")) {
      await press(key);
    }
    await expect(message).toHaveText("Could not load theme: nope");
    for (const key of ["e", "y"]) {
      await press(key);
    }
    const shared = await browser.execute(() => {
      const demo = window.helixParity;
      const snapshot = demo.controller("cm6").snapshot(true);
      demo.reset("new", 0);
      // The controller is there as soon as the editor is.
      demo.controller("cm6").applyGlobalSnapshot(snapshot);
      return demo.controller("cm6").snapshot();
    });
    expect(shared.registers['"']).toEqual(["one"]);
    expect(shared.theme).toBe("tinted");
    expect(await color()).not.toBe(before);
  });

  it("shows the register of a macro while it is recorded", async () => {
    await browser.execute(() => window.helixParity.reset("one two\n", 0));
    for (const name of ["cm5", "cm6"] as const) {
      await browser.execute((name) => window.helixParity[name].focus(), name);
      const shown = () =>
        browser.execute(
          (name) => document.querySelector(`#${name}`)!.textContent!.includes("[a]"),
          name,
        );
      for (const key of ['"', "a", "Q", "l"]) {
        await press(key);
      }
      expect(await shown()).toBe(true);
      await press("Q");
      // The message names the register as well, until the next one.
      for (const key of ["l", ":", "Escape", '"', "b", "q"]) {
        await press(key);
      }
      expect(await shown()).toBe(false);
    }
  });

  it("runs the host commands of both editors and reports missing ones", async () => {
    await browser.execute(() => window.helixParity.reset("one two\n", 0));
    for (const name of ["cm5", "cm6"] as const) {
      await browser.execute((name) => {
        window.helixParity.calls.length = 0;
        window.helixParity[name].focus();
      }, name);
      for (const key of [" ", "f", "3", "g", "n", " ", "/", "t", "w", "o", "Enter"]) {
        await press(key);
      }
      expect(await browser.execute(() => window.helixParity.calls)).toEqual([
        ["file_picker", 1],
        [":buffer-next", 3],
        ["global_search", "two"],
      ]);
      await press(" ");
      await press("b");
      const text = await browser.execute(
        (name) => document.querySelector(`#${name}`)?.textContent,
        name,
      );
      expect(text).toContain("buffer_picker is not available in this editor");
    }
  });

  for (const fixture of cases.filter((_, index) => index % parts === part)) {
    const group = inserting.includes(fixture)
      ? "insert "
      : repeating.includes(fixture)
        ? "repeat "
        : spacing.includes(fixture)
          ? "space "
          : jumping.includes(fixture)
            ? "jump "
            : commanding.includes(fixture)
              ? "command "
              : typing.includes(fixture)
                ? "typable "
                : recording.includes(fixture)
                  ? "macro "
                  : fromRegister.includes(fixture)
                    ? "register "
                    : shelling.includes(fixture)
                      ? "shell "
                      : fixture.bindings
                        ? `keys ${JSON.stringify(fixture.bindings)} `
                        : "";
    const language = fixture.window
      ? "viewport"
      : (fixture.language?.toUpperCase() ?? "text");
    const source =
      fixture.text.length > 100 && fixture.window
        ? fixture.text.slice(0, 30) + "…"
        : fixture.text;
    it(`matches hx ${group}${language} for ${[...fixture.keys].join(" ")} at ${fixture.start.join(":")} in ${JSON.stringify(source)}`, async () => {
      const expected = nativeResult(fixture, probe);
      if (fixture.syntaxFragment !== undefined) {
        if ("selections" in expected) {
          const { anchor, head } = expected.selections[expected.mainIndex];
          expect(
            expected.doc.slice(Math.min(anchor, head), Math.max(anchor, head)),
          ).toEqual(fixture.syntaxFragment);
        } else {
          expect(expected.fragments[0]).toEqual(fixture.syntaxFragment);
        }
      }
      await browser.execute(
        (text, cursor, wrapWidth, language, scrolloff, keys) =>
          window.helixParity.reset(
            text,
            cursor,
            wrapWidth ?? undefined,
            language ?? undefined,
            scrolloff ?? undefined,
            keys ?? undefined,
          ),
        fixture.text,
        offset(fixture.text, fixture.start[0], fixture.start[1]),
        fixture.wrapWidth ?? null,
        fixture.language ?? null,
        fixture.window?.scrolloff ?? null,
        fixture.bindings ?? null,
      );

      for (const editor of ["cm5", "cm6"] as const) {
        await browser.execute(() => {
          let clipboard = "";
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              readText: async () => clipboard,
              writeText: async (text: string) => {
                clipboard = text;
              },
            },
          });
        });
        await focusInWindow(editor, fixture.window, fixture.start[0], fixture.wrapWidth);
        for (const key of fixture.keys) {
          await press(key);
          if (fixture.jumpLabel && key === "w") {
            const labels = await $$(`#${editor} .cm-helix-jump-label > span`).map(
              (label) => label.getText(),
            );
            expect(labels).toContain(fixture.jumpLabel);
          }
        }
        if (fixture.jumpLabel) {
          await expect($(`#${editor} .cm-helix-jump-label`)).not.toExist();
        }
        const result = await browser.execute(
          (name, register) => {
            const demo = window.helixParity;
            const { cm5, cm6 } = demo;
            const state =
              name === "cm5"
                ? {
                    doc: cm5.getValue(),
                    selections: cm5.listSelections().map((range) => ({
                      anchor: cm5.indexFromPos(range.anchor),
                      head: cm5.indexFromPos(range.head),
                    })),
                    main: {
                      anchor: cm5.indexFromPos(cm5.getCursor("anchor")),
                      head: cm5.indexFromPos(cm5.getCursor("head")),
                    },
                  }
                : {
                    doc: cm6.state.doc.toString(),
                    selections: cm6.state.selection.ranges.map(({ anchor, head }) => ({
                      anchor,
                      head,
                    })),
                    main: cm6.state.selection.main,
                  };
            return {
              doc: state.doc,
              selections: state.selections,
              mainIndex: state.selections.findIndex(
                ({ anchor, head }) =>
                  state.main.anchor === anchor && state.main.head === head,
              ),
              mode: demo.controller(name).getMode(),
              register: demo.controller(name).readRegister(register) ?? null,
            };
          },
          editor,
          fixture.register ?? '"',
        );

        if ("selections" in expected) {
          expect({ [editor]: result }).toEqual({ [editor]: expected });
        } else {
          const { doc, selections, mainIndex, mode, register } = result;
          const { anchor, head } = selections[mainIndex];
          const cursor =
            head > anchor
              ? anchor + [...graphemes.segment(doc.slice(anchor, head))].at(-1)!.index
              : head;
          expect({
            doc,
            fragments: selections.map(({ anchor, head }) =>
              doc.slice(Math.min(anchor, head), Math.max(anchor, head)),
            ),
            cursor,
          }).toEqual(expected);
          expect(mode).toEqual("normal");
          if (fixture.yank) {
            expect(register).toEqual(fixture.yank);
          }
        }
      }
    });
  }
});
