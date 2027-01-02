import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createWasmEngine, loadHelix } from "codemirror-helix-core/wasm";

const asset = new URL(import.meta.resolve("codemirror-helix-core/helix.wasm"));
const runtime = await loadHelix({ source: await readFile(asset) });

function session(doc, clipboard = async () => "", options = {}, host = {}) {
  let selections = [{ anchor: 0, head: 0 }];
  let mainIndex = 0;
  let fullReads = 0;
  const errors = [];
  const engine = createWasmEngine(
    runtime,
    {
      getDocument() {
        fullReads += 1;
        return doc;
      },
      getSelections: () => selections,
      getMainSelectionIndex: () => mainIndex,
      setSelections(ranges, primary) {
        selections = [...ranges];
        mainIndex = primary;
      },
      applyChanges(changes) {
        for (const change of [...changes].reverse()) {
          doc = doc.slice(0, change.from) + change.insert + doc.slice(change.to);
        }
      },
      operation: (callback) => callback(),
      setMode() {},
      readClipboard: clipboard,
      writeClipboard: async () => {},
      changeTheme: () => true,
      ...host,
    },
    {
      ...options,
      onStatus(event) {
        options.onStatus?.(event);
        if (event.type === "error") {
          errors.push(event.message);
        }
      },
    },
  );
  return {
    engine,
    errors,
    get doc() {
      return doc;
    },
    get fullReads() {
      return fullReads;
    },
    replace(from, to, insert, typed) {
      doc = doc.slice(0, from) + insert + doc.slice(to);
      const position = from + insert.length;
      selections = [{ anchor: position, head: position }];
      engine.syncChanges([[{ from, to, insert }]], typed);
    },
  };
}

test("pending navigation accepts punctuation before host bindings and honors resetMode", () => {
  const prompts = [];
  let custom = 0;
  const app = session("a:b🙂c\n", undefined, {
    onPrompt: (request) => prompts.push(request.kind),
    externalCommands: {},
    commands: [
      {
        keys: "🙂",
        run: () => {
          custom += 1;
        },
      },
    ],
  });
  const { engine } = app;
  engine.handleKey(":");
  for (const key of ["f", ":", "f", "🙂"]) {
    assert.equal(engine.handleKey(key), true);
  }
  assert.deepEqual(prompts, ["command"]);
  assert.equal(custom, 0);
  assert.deepEqual(engine.snapshot().selections, [{ anchor: 1, head: 5 }]);
  engine.handleKey("🙂");
  assert.equal(custom, 1);

  engine.handleKey("v");
  engine.handleKey("f");
  engine.handleKey("Escape");
  assert.equal(engine.getMode(), "select");
  engine.handleKey("g");
  engine.resetMode();
  assert.equal(engine.getMode(), "normal");
  engine.handleKey(":");
  assert.deepEqual(prompts, ["command", "command"]);
  engine.handleKey("m");
  assert.equal(engine.handleKey("z"), true);
  engine.handleKey(":");
  assert.deepEqual(prompts, ["command", "command", "command"]);
  engine.destroy();
});

test("syntax navigation without a grammar leaves the selection unchanged and reports the reason", () => {
  const messages = [];
  const app = session("one two\n", undefined, {
    onStatus: (event) => {
      if (event.type === "message") {
        messages.push(event.message);
      }
    },
  });
  const { engine } = app;
  const selection = engine.snapshot().selections;
  for (const key of ["]", "f", "Alt-."]) {
    assert.equal(engine.handleKey(key), true);
    assert.deepEqual(engine.snapshot().selections, selection);
  }
  assert.deepEqual(
    messages,
    Array(2).fill("Syntax-tree is not available in current buffer"),
  );
  engine.destroy();
});

test("word jump labels belong to the session and are cleared by edits, reset, and destroy", () => {
  const shows = [];
  let clears = 0;
  let measurements = 0;
  const first = session(
    "one two three\n",
    undefined,
    {},
    {
      getWindow(everyRow) {
        measurements += everyRow ? 1 : 0;
        return { rows: [0, 14], height: 8 };
      },
      showJumpLabels(labels) {
        shows.push(labels);
        return () => {
          clears += 1;
        };
      },
    },
  );
  const second = session("one two three\n");
  const jump = () => {
    first.engine.handleKey("g");
    first.engine.handleKey("w");
  };
  jump();
  assert.equal(shows.length, 1);
  assert.ok(shows[0].some(({ label }) => label === "aa"));
  second.engine.handleKey("w");
  assert.equal(clears, 0);
  first.replace(0, 0, "x ");
  assert.equal(clears, 1);
  jump();
  first.engine.resetMode();
  assert.equal(clears, 2);
  jump();
  first.engine.destroy();
  assert.equal(clears, 3);
  assert.equal(measurements, 3);
  assert.equal(first.fullReads, 1);
  second.engine.destroy();
});

test("runtime isolation and direct editor edits use the same Rust history", () => {
  const left = session("one two\n");
  const right = session("red blue\n");
  left.engine.handleKey("w");
  left.engine.handleKey("d");
  assert.equal(left.doc, "two\n");
  assert.deepEqual(left.engine.readRegister('"'), ["one "]);
  assert.equal(right.engine.readRegister('"'), undefined);
  assert.equal(right.doc, "red blue\n");
  right.replace(0, 3, "green");
  assert.equal(right.doc, "green blue\n");
  right.engine.handleKey("u");
  assert.equal(right.doc, "red blue\n");
  assert.equal(left.fullReads, 1);
  assert.equal(right.fullReads, 1);
  left.engine.destroy();
  right.engine.destroy();
});

test("surround replacement previews both delimiters and cancels stale offsets", () => {
  const original = [{ anchor: 3, head: 2 }];
  const app = session("(one)\n", undefined, {
    init: { version: 1, mode: "select", selections: original, registers: {}, search: "" },
  });
  const { engine } = app;
  const preview = () => {
    for (const key of ["m", "r", "("]) {
      assert.equal(engine.handleKey(key), true);
    }
    assert.deepEqual(engine.snapshot().selections, [
      { anchor: 0, head: 1 },
      { anchor: 4, head: 5 },
    ]);
  };
  preview();
  assert.equal(engine.handleKey("Escape"), true);
  assert.deepEqual(engine.snapshot().selections, original);
  assert.equal(engine.getMode(), "select");
  preview();
  engine.resetMode();
  assert.deepEqual(engine.snapshot().selections, original);
  assert.equal(engine.getMode(), "normal");
  preview();
  app.replace(0, 0, "x");
  assert.equal(engine.handleKey("{"), false);
  assert.equal(app.doc, "x(one)\n");
  engine.handleKey("u");
  assert.equal(app.doc, "(one)\n");
  assert.deepEqual(engine.snapshot().selections, original);
  assert.deepEqual(app.errors, []);
  engine.destroy();
});

test("keep and remove prompts preview, cancel, and report an empty result", () => {
  const prompts = [];
  const messages = [];
  const app = session("one\ntwo\nten\n", undefined, {
    onPrompt: (request) => prompts.push(request),
    onStatus: (event) => {
      if (event.type === "message") {
        messages.push(event.message);
      }
    },
  });
  const { engine } = app;
  const ranges = () => engine.snapshot().selections;
  const main = () => engine.snapshot().mainIndex;
  engine.handleKey("%");
  assert.equal(engine.handleKey("&"), true);
  assert.deepEqual(messages.splice(0), ["align cannot work with multi line selections"]);
  engine.handleKey("Alt-s");
  engine.handleKey(")");
  const original = ranges();
  assert.equal(original.length, 3);

  engine.handleKey("K");
  const keep = prompts.pop();
  assert.equal(keep.label, "keep:");
  keep.onInput("t");
  assert.deepEqual(ranges(), original.slice(1));
  assert.equal(main(), 0);
  keep.onInput("tw");
  assert.deepEqual(ranges(), original.slice(1, 2));
  keep.onCancel();
  assert.deepEqual(ranges(), original);
  assert.equal(main(), 1);

  engine.handleKey("Alt-K");
  const remove = prompts.pop();
  assert.equal(remove.label, "remove:");
  remove.onSubmit("[a-z]");
  assert.deepEqual(messages, ["no selections remaining"]);
  assert.deepEqual(ranges(), original);
  assert.equal(main(), 1);
  assert.deepEqual(app.errors, []);
  engine.destroy();
});

test("selection search publishes its pattern to the register and host snapshot", () => {
  const messages = [];
  const app = session("a.b a.b\n", undefined, {
    onStatus: (event) => {
      if (event.type === "message") {
        messages.push(event.message);
      }
    },
  });
  const { engine } = app;
  for (const key of ["v", "l", "l", "*"]) {
    assert.equal(engine.handleKey(key), true);
  }
  assert.deepEqual(engine.readRegister("/"), ["\\ba\\.b\\b"]);
  assert.equal(engine.snapshot().search, "\\ba\\.b\\b");
  assert.deepEqual(messages, ["register '/' set to '\\ba\\.b\\b'"]);
  for (const key of ['"', "_", "Alt-*"]) {
    engine.handleKey(key);
  }
  assert.equal(engine.readRegister("_"), undefined);
  assert.equal(engine.snapshot().search, "\\ba\\.b\\b");
  assert.deepEqual(app.errors, []);
  engine.destroy();
});

test("view keys scroll the host and remember rows past the end", () => {
  const scrolls = [];
  let rows = [0, 2, 4];
  const app = session(
    "a\nb\nc\nd\n",
    undefined,
    { config: { "editor.scrolloff": 0 } },
    {
      getViewport: () => ({ columns: 20, tabWidth: 4, wrap: false }),
      getWindow: () => ({ height: 3, rows, atEnd: true, left: 0 }),
      scrollWindow: (target) => scrolls.push(target),
    },
  );
  const { engine } = app;
  engine.handleKey("Ctrl-f");
  assert.deepEqual(scrolls.pop(), { top: 6 });
  assert.deepEqual(engine.snapshot().selections, [{ anchor: 6, head: 7 }]);
  // The host stopped at its last full window instead of the requested row.
  rows = [4, 6, 8];
  engine.handleKey("Ctrl-b");
  assert.equal(scrolls.pop().top, 0);

  app.replace(0, 0, "x".repeat(40));
  engine.handleKey("z");
  engine.handleKey("m");
  assert.deepEqual(scrolls.pop(), { left: 30 });
  assert.deepEqual(app.errors, []);
  engine.destroy();
});

test("every key keeps the scroll margins that hx uses by default", () => {
  const scrolls = [];
  const lines = Array.from({ length: 40 }, (_, i) => `${i % 10}${" ".repeat(98)}\n`);
  let first = 0;
  const { engine, errors } = session(
    lines.join(""),
    undefined,
    {},
    {
      getViewport: () => ({ columns: 40, tabWidth: 4, wrap: false }),
      getWindow: () => ({ height: 20, rows: [first * 100], left: 0 }),
      scrollWindow: (target) => scrolls.push(target),
    },
  );
  const press = (keys) => [...keys].forEach((key) => engine.handleKey(key));
  press("14j");
  assert.deepEqual(scrolls, []);
  press("j");
  assert.deepEqual(scrolls.splice(0), [{ top: 100 }]);
  first = 1;
  press("9k");
  assert.deepEqual(scrolls, []);
  press("k");
  assert.deepEqual(scrolls.splice(0), [{ top: 0 }]);
  first = 0;
  press("34l");
  assert.deepEqual(scrolls, []);
  press("l");
  assert.deepEqual(scrolls.splice(0), [{ left: 1 }]);
  assert.deepEqual(errors, []);
  engine.destroy();
});

test("insert keys follow the auto-pairs and smart-tab settings", () => {
  const type = (config, ...keys) => {
    const app = session("ab\n", undefined, { config });
    keys.forEach((key) => app.engine.handleKey(key));
    app.engine.destroy();
    return app.doc;
  };
  assert.equal(type({}, "A", "("), "ab()\n");
  assert.equal(type({ "editor.auto-pairs": false }, "A", "("), "ab\n");
  assert.equal(type({ "editor.auto-pairs": { "<": ">" } }, "A", "<"), "ab<>\n");
  assert.equal(type({}, "A", "Tab"), "ab\n");
  assert.equal(type({ "editor.smart-tab.enable": false }, "A", "Tab"), "ab\t\n");
});

test("clipboard preserves count and discards replies after edit or destroy", async () => {
  let resolve;
  const app = session(
    "one\n",
    () =>
      new Promise((reply) => {
        resolve = reply;
      }),
  );
  const paste = (count) => {
    for (const key of ['"', "+", count, "p"]) {
      app.engine.handleKey(key);
    }
  };
  paste("3");
  resolve("X");
  await Promise.resolve();
  assert.equal(app.doc, "oXXXne\n");
  paste("2");
  app.replace(0, 1, "O");
  resolve("Y");
  await Promise.resolve();
  assert.equal(app.doc, "OXXXne\n");
  paste("2");
  app.engine.destroy();
  resolve("Z");
  await Promise.resolve();
  assert.equal(app.doc, "OXXXne\n");
  assert.equal(app.errors.length, 2);
});

test("WASM loader rejects invalid bytes without affecting open sessions", async () => {
  await assert.rejects(
    loadHelix({ source: new Uint8Array([1, 2, 3]) }),
    WebAssembly.CompileError,
  );
  const app = session("one two\n");
  assert.equal(app.engine.handleKey("w"), true);
  app.engine.destroy();
});

test("clipboard replacement captures its count and ignores replies after a document edit", async () => {
  let resolve;
  const app = session(
    "one two\n",
    () =>
      new Promise((reply) => {
        resolve = reply;
      }),
  );
  const { engine } = app;
  for (const key of ["w", "v", '"', "+", "2", "R"]) {
    engine.handleKey(key);
  }
  assert.equal(engine.getMode(), "normal");
  resolve("Z");
  await Promise.resolve();
  assert.equal(app.doc, "ZZtwo\n");
  engine.handleKey("u");
  assert.equal(app.doc, "one two\n");

  for (const key of ['"', "+", "R"]) {
    engine.handleKey(key);
  }
  app.replace(0, 1, "O");
  resolve("stale");
  await Promise.resolve();
  assert.equal(app.doc, "One two\n");
  assert.equal(app.errors.length, 1);
  engine.destroy();
});

test("word motions avoid whole-document reads on small and large documents", (context) => {
  for (const size of [10_000, 1_000_000]) {
    const app = session("word ".repeat(size / 5) + "\n");
    const samples = [];
    for (let index = 0; index < 500; index += 1) {
      const before = performance.now();
      app.engine.handleKey(index % 2 ? "b" : "w");
      samples.push(performance.now() - before);
    }
    samples.sort((a, b) => a - b);
    context.diagnostic(
      `${size} chars, p95 ${samples[Math.floor(samples.length * 0.95)].toFixed(3)} ms`,
    );
    assert.equal(app.fullReads, 1);
    app.engine.destroy();
  }
});

test("repeat replays the text that input methods and mobile keyboards leave", () => {
  const app = session("one\ntwo\n");
  const { engine } = app;
  engine.handleKey("i");
  // An input method replaces its own text until the word is chosen.
  app.replace(0, 0, "n", true);
  app.replace(0, 1, "ni", true);
  app.replace(0, 2, "你", true);
  app.replace(1, 1, "x", true);
  app.replace(1, 2, "", true);
  engine.handleKey("Escape");
  assert.equal(app.doc, "你one\ntwo\n");
  engine.handleKey("j");
  engine.handleKey("g");
  engine.handleKey("h");
  engine.handleKey(".");
  assert.equal(app.doc, "你one\n你two\n");
  assert.equal(engine.getMode(), "normal");
  engine.handleKey("u");
  assert.equal(app.doc, "你one\ntwo\n");
});

test("repeat deletes and replaces text around the cursor", () => {
  const app = session("one\ntwo\n");
  const { engine } = app;
  engine.handleKey("a");
  app.replace(0, 1, "", true);
  app.replace(0, 1, "🙂", true);
  engine.handleKey("Escape");
  assert.equal(app.doc, "🙂e\ntwo\n");
  engine.handleKey("j");
  engine.handleKey("g");
  engine.handleKey("h");
  engine.handleKey(".");
  assert.equal(app.doc, "🙂e\n🙂o\n");
});

test("repeat ignores changes that the user did not type", () => {
  const app = session("one\ntwo\n");
  const { engine } = app;
  engine.handleKey("i");
  app.replace(0, 0, "x", true);
  app.replace(1, 1, "remote", false);
  app.replace(app.doc.length, app.doc.length, "end", true);
  engine.resetMode();
  assert.equal(app.doc, "xremoteone\ntwo\nend");
  engine.handleKey("j");
  engine.handleKey("g");
  engine.handleKey("h");
  engine.handleKey(".");
  assert.equal(app.doc, "xremoteone\nxtwo\nend");
  assert.equal(engine.getMode(), "normal");
});

test("clipboard text from elsewhere replaces the selections of the last yank", async () => {
  let clipboard = "";
  const app = session("one two\n", async () => clipboard, undefined, {
    writeClipboard: async (text) => {
      clipboard = text;
    },
  });
  const press = async (...keys) => {
    for (const key of keys) {
      app.engine.handleKey(key);
      await Promise.resolve();
    }
  };
  await press("w", "Space", "y");
  assert.equal(clipboard, "one ");
  await press("Space", "p");
  assert.equal(app.doc, "one one two\n");
  clipboard = "X\nY";
  await press("Space", "p");
  assert.equal(app.doc, "one one X\nYtwo\n");
});

test("Space, g and Ctrl-w pass host commands on with their count", () => {
  const calls = [];
  const names = ["file_picker", ":buffer-next", "goto_previous_buffer", "vsplit"];
  names.push("hsplit_new", "goto_definition");
  const externalCommands = Object.fromEntries(
    names.map((name) => [name, ({ count, mode }) => calls.push([name, count, mode])]),
  );
  const app = session("one two\n", undefined, { externalCommands });
  const press = (...keys) =>
    keys.forEach((key) => assert.equal(app.engine.handleKey(key), true));
  press("Space", "f", "3", "g", "n", "g", "p", "v", "g", "d");
  press("Space", "w", "v", "Ctrl-w", "n", "Ctrl-s");
  assert.deepEqual(calls, [
    ["file_picker", 1, "normal"],
    [":buffer-next", 3, "normal"],
    ["goto_previous_buffer", 1, "normal"],
    ["goto_definition", 1, "select"],
    ["vsplit", 1, "select"],
    ["hsplit_new", 1, "select"],
  ]);
  assert.deepEqual(app.errors, []);
  press("Space", "b");
  assert.deepEqual(app.errors, ["buffer_picker is not available in this editor"]);
  assert.equal(app.doc, "one two\n");
});

test("global search prompts for a query and stores it in the search register", () => {
  const prompts = [];
  const queries = [];
  const options = { onPrompt: (request) => prompts.push(request) };
  const app = session("one two\n", undefined, {
    ...options,
    externalCommands: { global_search: (_context, args) => queries.push(args) },
  });
  const press = (...keys) => keys.forEach((key) => app.engine.handleKey(key));
  press("Space", "/");
  assert.equal(prompts[0].kind, "global-search");
  prompts[0].onInput("two w");
  prompts[0].onSubmit("two words");
  press("Space", "/");
  prompts[1].onCancel();
  press("Space", "/");
  prompts[2].onSubmit("");
  assert.deepEqual(queries, [["two words"], ["two words"]]);
  assert.equal(app.engine.readRegister("/")[0], "two words");
  const { selections } = app.engine.snapshot();
  assert.deepEqual(selections, [{ anchor: 0, head: 1 }]);

  const plain = session("one\n", undefined, options);
  plain.engine.handleKey("Space");
  plain.engine.handleKey("/");
  assert.deepEqual(plain.errors, []);
  prompts[3].onSubmit("one");
  assert.deepEqual(plain.errors, ["global_search is not available in this editor"]);
});

test("shell commands run for one selection after the other", async () => {
  const prompts = [];
  const calls = [];
  let output = (input) => `${input.toUpperCase()}\n`;
  const app = session("one two\n", undefined, {
    onPrompt: (request) => prompts.push(request),
    async shell(command, input) {
      calls.push([command, input]);
      await Promise.resolve();
      return output(input);
    },
  });
  const run = async (key, command) => {
    app.engine.handleKey(key);
    const prompt = prompts.at(-1);
    prompt.onInput(command);
    prompt.onSubmit(command);
    await new Promise((resolve) => setTimeout(resolve));
    return prompt;
  };
  const press = (...keys) => keys.forEach((key) => app.engine.handleKey(key));
  press("%", "s");
  prompts.at(-1).onSubmit("\\w+");
  const prompt = await run("|", "up");
  assert.deepEqual([prompt.kind, prompt.label], ["shell", "pipe:"]);
  assert.deepEqual(calls.splice(0), [
    ["up", "one"],
    ["up", "two"],
  ]);
  assert.equal(app.doc, "ONE TWO\n");
  output = () => "x\n";
  await run("Alt-!", "x");
  assert.deepEqual(calls.splice(0), [["x", undefined]]);
  assert.equal(app.doc, "ONEx TWOx\n");
  press("u");
  assert.equal(app.doc, "ONE TWO\n");
  assert.deepEqual((await run("!", "")).history, ["x", "up"]);
  assert.equal(app.doc, "xONE xTWO\n");

  // A command that fails stops the others, except for `$`.
  calls.length = 0;
  output = () => {
    throw new Error("failed");
  };
  await run("|", "no");
  assert.equal(calls.splice(0).length, 1);
  assert.equal(app.doc, "xONE xTWO\n");
  assert.deepEqual(app.errors.splice(0), ["failed"]);
  await run("$", "no");
  assert.equal(calls.length, 2);
  assert.equal(app.engine.snapshot().selections.length, 2);
  assert.deepEqual(app.errors, []);
});

test("shell output is discarded once the user goes on without it", async () => {
  for (const interrupt of [
    (app) => app.engine.handleKey("l"),
    (app) => app.replace(0, 0, "z"),
    (app) => app.engine.handleKey("Escape"),
  ]) {
    let prompt;
    let finish;
    const app = session("one\n", undefined, {
      onPrompt: (request) => (prompt = request),
      shell: () => new Promise((resolve) => (finish = resolve)),
    });
    app.engine.handleKey("!");
    prompt.onSubmit("slow");
    interrupt(app);
    const { doc } = app;
    finish("late");
    await new Promise((resolve) => setTimeout(resolve));
    assert.equal(app.doc, doc);
    assert.deepEqual(app.errors, ["Shell output discarded because the editor changed"]);
  }
});

test("a shell prompt opens even if the host has no shell", async () => {
  let prompt;
  const app = session("one\n", undefined, { onPrompt: (request) => (prompt = request) });
  for (const key of ["|", "Alt-|", "!", "Alt-!", "$"]) {
    app.engine.handleKey(key);
    assert.equal(prompt.kind, "shell");
    prompt.onSubmit("cat");
    await new Promise((resolve) => setTimeout(resolve));
    const error = "Shell commands are not available in this editor";
    assert.deepEqual(app.errors.splice(0), [error]);
  }
  assert.equal(app.doc, "one\n");
});

test("diagnostics, changes, formatting, completion and debugging belong to the host", () => {
  const calls = [];
  const names = ["goto_next_diag", "goto_first_diag", "goto_prev_change"];
  names.push("format_selections", "completion", "dap_continue", "dap_next");
  names.push("dap_switch_thread");
  const externalCommands = Object.fromEntries(
    names.map((name) => [name, ({ count }) => calls.push([name, count])]),
  );
  const app = session("one\ntwo\n", undefined, { externalCommands });
  const press = (...keys) =>
    keys.forEach((key) => assert.equal(app.engine.handleKey(key), true));
  press("3", "]", "d", "2", "Alt-.", "[", "D", "2", "[", "g", "3", "Alt-.");
  assert.deepEqual(calls.splice(0), [
    ["goto_next_diag", 1],
    ["goto_next_diag", 2],
    ["goto_first_diag", 1],
    ["goto_prev_change", 2],
    ["goto_prev_change", 6],
  ]);
  press("=", "i", "Ctrl-x", "Escape", ".");
  assert.deepEqual(calls.splice(0), [
    ["format_selections", 1],
    ["completion", 1],
  ]);
  // The debug menu stays open until Escape, and unknown keys do nothing.
  press("Space", "G", "c", "2", "n", "d", "s", "t", "s", "Escape", "c", "Escape");
  assert.deepEqual(calls.splice(0), [
    ["dap_continue", 1],
    ["dap_next", 2],
    ["dap_switch_thread", 1],
    ["dap_continue", 1],
  ]);
  assert.equal(app.doc, "one\ntwo\n");
  press("C", "=");
  assert.deepEqual(calls, []);
  press("Space", "G", "b");
  assert.deepEqual(app.errors, ["dap_toggle_breakpoint is not available in this editor"]);
});

test("block comment tokens come from the configuration", () => {
  const config = { "language.block-comment-tokens": { start: "<!--", end: "-->" } };
  for (const key of ["c", "C", "Alt-c"]) {
    const app = session("one\n", undefined, { config });
    ["e", "Space", key].forEach((key) => app.engine.handleKey(key));
    assert.equal(app.doc, "<!-- one -->\n");
  }
});

test("the jumplist follows edits made by the host and stays within its session", () => {
  const messages = [];
  const onStatus = (event) => event.type === "message" && messages.push(event.message);
  const editor = session("one two\nthree\n", undefined, { onStatus });
  const other = session("one two\nthree\n");
  for (const key of ["w", "Ctrl-s", "g", "e"]) {
    assert.equal(editor.engine.handleKey(key), true);
  }
  assert.deepEqual(messages, ["Selection saved to jumplist"]);
  editor.replace(0, 0, "zero ");
  editor.engine.handleKey("Ctrl-o");
  assert.deepEqual(editor.engine.snapshot().selections, [{ anchor: 5, head: 9 }]);
  other.engine.handleKey("Ctrl-o");
  assert.deepEqual(other.engine.snapshot().selections, [{ anchor: 0, head: 1 }]);
});

test("the command line previews lines, restores them and reports errors", () => {
  const prompts = [];
  const calls = [];
  const app = session("one\ntwo\nthree\n", undefined, {
    onPrompt: (request) => prompts.push(request),
    externalCommands: { open: (_context, args) => calls.push(args) },
  });
  const selected = () => app.engine.snapshot().selections;
  const type = (text) => {
    app.engine.handleKey(":");
    const prompt = prompts.at(-1);
    prompt.onInput(text);
    return prompt;
  };
  let prompt = type("3");
  assert.deepEqual(selected(), [{ anchor: 8, head: 9 }]);
  prompt.onCancel();
  assert.deepEqual(selected(), [{ anchor: 0, head: 1 }]);
  type("goto 2").onSubmit("goto 2");
  assert.deepEqual(selected(), [{ anchor: 4, head: 5 }]);
  assert.deepEqual(app.errors, []);
  type("goto x").onSubmit("goto x");
  type("goto").onSubmit("goto");
  type("open a b").onSubmit("open a b");
  type("missing").onSubmit("missing");
  assert.deepEqual(app.errors, [
    "'goto': invalid digit found in string",
    "'goto': expected exactly 1 argument, got 0",
    "no such command: 'missing'",
  ]);
  assert.deepEqual(calls, [["a", "b"]]);

  // The saved selection follows edits made while a line is previewed.
  prompt = type("goto 3");
  app.replace(0, 0, "zero\n");
  prompt.onCancel();
  assert.deepEqual(selected(), [{ anchor: 9, head: 10 }]);
});

/** Opens the command line for each command, as a user would. */
function commandLine(doc, clipboard, options = {}, host = {}) {
  let prompt;
  const messages = [];
  const app = session(
    doc,
    clipboard,
    {
      externalCommands: {},
      ...options,
      onPrompt: (request) => (prompt = request),
      onStatus: (event) => event.type !== "mode" && messages.push(event),
    },
    host,
  );
  return {
    app,
    messages,
    run(command) {
      messages.length = 0;
      app.engine.handleKey(":");
      prompt.onInput(command);
      prompt.onSubmit(command);
      return messages.map(({ message }) => message).join("\n");
    },
  };
}

test("typed commands tell messages from errors and expand variables", () => {
  const { app, messages, run } = commandLine("one two\nthree\n");
  const cases = [
    ["echo a  'b c' %{cursor_line} %u{25CF} 100%", "message", "a b c 1 ● 100%"],
    ["echo %{language} %{buffer_name}", "message", "text [scratch]"],
    ["echo %sh{date}", "error", /^'echo': shell expansions are not available/u],
    ["echo %{nope}", "error", "'echo': unknown variable 'nope'"],
    ["char", "message", '"o" (U+006f) Dec 111 Hex 6f'],
    ["indent-style", "message", "tabs"],
    ["sort", "error", /^'sort': Sorting requires multiple selections/u],
    ["reflow x", "error", "'reflow': invalid digit found in string"],
    ["yank-join", "message", 'joined and yanked 1 selection to register "'],
    ["clear-register z", "error", "Register z not found"],
    ["earlier", "message", "Already at oldest change"],
    ["earlier 5x", "error", /^'earlier': /u],
    ["tree-sitter-scopes", "message", "[]"],
  ];
  for (const [command, type, expected] of cases) {
    const message = run(command);
    assert.equal(messages.at(0)?.type, type, command);
    if (typeof expected === "string") {
      assert.equal(message, expected);
    } else {
      assert.match(message, expected);
    }
  }
  assert.equal(app.doc, "one two\nthree\n");
});

test("typed commands go back to a point in time", async () => {
  const { app, run } = commandLine("one two three\n");
  app.engine.handleKey("w");
  app.engine.handleKey("d");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  app.engine.handleKey("d");
  const edited = app.doc;
  run("earlier 1s");
  assert.equal(app.doc, "two three\n");
  run("later 1m");
  assert.equal(app.doc, edited);
});

test("options start from the configuration and change for one session", () => {
  const { app, run } = commandLine("one\n", undefined, {
    config: {
      "editor.scrolloff": 2,
      "editor.text-width": 60,
      "editor.auto-pairs": { "<": ">" },
      "editor.default-yank-register": "a",
      "editor.smart-tab.enable": false,
      "editor.continue-comments": false,
      "editor.indent-heuristic": "simple",
      "editor.jump-label-alphabet": "abc",
      "editor.search.wrap-around": false,
    },
  });
  assert.equal(run("get scrolloff"), "2");
  assert.equal(run("get text-width"), "60");
  assert.equal(run("get auto-pairs"), '{"<":">"}');
  assert.equal(run("get default-yank-register"), '"a"');
  assert.equal(run("get smart-tab.enable"), "false");
  assert.equal(run("get continue-comments"), "false");
  assert.equal(run("get indent-heuristic"), '"simple"');
  assert.equal(run("get jump-label-alphabet"), '"abc"');
  assert.equal(run("get search"), '{"smart-case":true,"wrap-around":false}');
  assert.equal(
    run("toggle jump-label-alphabet aa"),
    "'toggle-option': Failed to parse config: jump-label-alphabet must contain unique characters",
  );
  assert.equal(
    run("toggle indent-heuristic simple hybrid"),
    `'indent-heuristic' is now set to "hybrid"`,
  );
  assert.equal(
    run("get soft-wrap.enable"),
    "'get-option': Unknown key `soft-wrap.enable`",
  );
  assert.equal(run("toggle scrolloff 2 7"), "'scrolloff' is now set to 7");
  assert.equal(run("set scrolloff x"), "'set-option': Could not parse field `x`");
  assert.equal(run("get scrolloff"), "7");
  assert.equal(
    run("toggle smart-tab.enable 1"),
    "'toggle-option': Bad arguments. For boolean configurations use: `:toggle smart-tab.enable`",
  );
  assert.equal(commandLine("one\n").run("get scrolloff"), "5");
  assert.equal(app.doc, "one\n");
});

test("repeated searches tell that they wrapped or found nothing", () => {
  const { app, messages, run } = commandLine("one two one\n", undefined, {
    init: { registers: { "/": ["one"] }, search: "one" },
  });
  const press = (key) => {
    messages.length = 0;
    app.engine.handleKey(key);
    return messages.map(({ type, message }) => [type, message]);
  };
  assert.deepEqual(press("n"), []);
  assert.deepEqual(press("n"), [["message", "Wrapped around document"]]);
  assert.deepEqual(press("N"), [["message", "Wrapped around document"]]);
  run("set search.wrap-around false");
  assert.deepEqual(press("n"), [["error", "No more matches"]]);
  assert.deepEqual(press("N"), []);
  assert.deepEqual(press("N"), [["error", "No more matches"]]);
});

test("set-language changes the comments and indentation, not the text", () => {
  const { app, run } = commandLine("one\n");
  assert.equal(run("lang"), "text");
  assert.equal(run("lang python"), "'set-language': invalid language id: python");
  run("lang typescript");
  assert.equal(run("lang"), "typescript");
  assert.equal(run("indent-style"), "2 spaces");
  app.engine.handleKey("Ctrl-c");
  assert.equal(app.doc, "// one\n");
  run("lang text");
  assert.equal(run("indent-style"), "tabs");
});

test("clear-register also clears the clipboard and the last search", async () => {
  const written = [];
  const { app, run } = commandLine(
    "one two\n",
    undefined,
    { init: { version: 1, registers: { "/": ["two"], a: ["x"] }, search: "two" } },
    { writeClipboard: async (text) => void written.push(text) },
  );
  run("clear-register a");
  assert.deepEqual(app.engine.snapshot().registers["/"], ["two"]);
  assert.deepEqual(written, []);
  run("clear-register +");
  assert.equal(run("clear-register"), "All registers cleared");
  assert.deepEqual(written, ["", ""]);
  assert.deepEqual(app.engine.snapshot().registers, {});
  assert.equal(app.engine.snapshot().search, "");
});

test("typed shell commands need the shell of the host", async () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve));
  const calls = [];
  const piped = commandLine("one two\n", undefined, {
    shell: (command, input) => {
      calls.push([command, input]);
      return "1";
    },
  });
  piped.run("pipe wc -w");
  await flush();
  assert.deepEqual(calls, [["wc -w", "o"]]);
  assert.equal(piped.app.doc, "1ne two\n");
  const missing = commandLine("one\n");
  missing.run("insert-output date");
  await flush();
  assert.deepEqual(missing.app.errors, [
    "Shell commands are not available in this editor",
  ]);
});

test("the command line lists and runs the commands of Helix and the host", () => {
  const calls = [];
  const record = (name) => (_context, args) => calls.push([name, ...args]);
  let prompt;
  const app = session("one\n", undefined, {
    onPrompt: (request) => (prompt = request),
    externalCommands: {
      ":write": record("write"),
      ":sort": record("sort"),
      file_picker: record("file_picker"),
    },
  });
  app.engine.handleKey(":");
  const names = prompt.commands.flatMap(({ name, aliases }) => [name, ...aliases]);
  assert.equal(new Set(names).size, names.length);
  for (const name of ["goto", "g", "sort", "set-option", "set", "|", "write", "w"]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(!names.includes("file_picker"));
  prompt.onSubmit("w  a b");
  app.engine.handleKey(":");
  prompt.onSubmit("sort");
  app.engine.handleKey(":");
  prompt.onSubmit("w!");
  assert.deepEqual(calls, [["write", "a", "b"]]);
  assert.deepEqual(app.errors.at(-1), "no such command: 'w!'");
});

test("macros record prompts and typed text, and report their state", async () => {
  const prompts = [];
  const messages = [];
  const recordings = [];
  const app = session(
    "one two three two\n",
    async () => "l<bad>",
    {
      onPrompt: (request) => prompts.push(request),
      onStatus: (event) => event.type === "message" && messages.push(event.message),
      commands: [{ keys: "Ctrl-y", run: ({ engine }) => void engine.handleKey("l") }],
    },
    { showRecording: (register) => recordings.push(register) },
  );
  const press = (...keys) => keys.forEach((key) => app.engine.handleKey(key));
  const macro = () => app.engine.snapshot().registers["@"];
  press("Q", "/");
  prompts[0].onInput("tw");
  prompts[0].onInput("two");
  prompts[0].onSubmit("two");
  press("i");
  app.replace(4, 4, "x", true);
  press("Escape", "Q");
  assert.deepEqual(messages, ["Recording to register [@]", "Recorded to register [@]"]);
  assert.deepEqual(recordings, ["@", undefined]);
  assert.deepEqual(macro(), ["/two<ret>ix<esc>"]);
  press("q");
  assert.equal(prompts.length, 1);
  assert.equal(app.doc, "one xtwo three xtwo\n");
  assert.equal(app.engine.getMode(), "normal");

  // A command of the host is stored as its key.
  press("Q", "Ctrl-y", "Q");
  assert.deepEqual(macro(), ["<C-y>"]);

  // A prompt that the macro leaves open goes to the user.
  press("Q", "/");
  prompts.at(-1).onInput("on");
  press("Q");
  assert.deepEqual(macro(), ["/on"]);
  press("q");
  assert.equal(prompts.at(-1).initialValue, "on");
  prompts.at(-1).onCancel();

  press('"', "a", "q");
  press('"', "+", "q");
  await new Promise((resolve) => setTimeout(resolve));
  assert.deepEqual(messages.slice(-2), [
    "Register [a] empty",
    "Invalid macro: Invalid key code 'bad'",
  ]);
});

test("Ctrl-r inserts the clipboard and gives up its register when interrupted", async () => {
  let clipboard = "X";
  const app = session("one\n", async () => clipboard);
  const press = (...keys) => keys.map((key) => app.engine.handleKey(key));
  press("i", "Ctrl-r", "+");
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(app.doc, "Xone\n");
  assert.equal(app.engine.getMode(), "insert");

  // The browser types the key once the command is cancelled.
  assert.deepEqual(press("Ctrl-r", "Shift", "Escape", "a"), [true, false, true, false]);
  assert.equal(app.engine.getMode(), "insert");
  press("Ctrl-r");
  app.engine.resetMode();
  press("l");
  assert.deepEqual(app.engine.snapshot().selections, [{ anchor: 2, head: 3 }]);

  // Typing before the clipboard answers discards the paste.
  press("i", "Ctrl-r", "+");
  app.replace(0, 0, "a", true);
  clipboard = "Y";
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(app.doc, "aXone\n");
  assert.equal(app.errors.length, 1);
});

/** Presses keys in an editor with the `[keys]` of an hx config. */
function keyed(doc, keys, options = {}, clipboard, host) {
  const messages = [];
  const app = session(
    doc,
    clipboard,
    {
      ...options,
      config: { ...options.config, keys },
      onStatus: (event) => event.type === "message" && messages.push(event.message),
    },
    host,
  );
  const press = (...keys) => keys.map((key) => app.engine.handleKey(key));
  return Object.assign(app, { press, messages });
}

test("an hx keymap is checked when the editor opens", () => {
  const invalid = [
    [{ normal: { x: "nope" } }, "No command named 'nope'"],
    [{ normal: { x: ":" } }, "No TypableCommand named ':'"],
    [{ normal: { x: ":42" } }, "No TypableCommand named ':42'"],
    [{ normal: { "Q-x": "undo" } }, "Invalid key modifier 'Q-'"],
    [{ normal: { nope: "undo" } }, "Invalid key code 'nope'"],
    [{ normal: { x: ["@w", "undo"] } }, "macro keybindings may not be used"],
    [{ normal: { x: 1 } }, "needs a command, list of commands, or sub-keymap"],
    [{ normal: { x: [1] } }, "needs a command, list of commands, or sub-keymap"],
    [{ normal: { x: "@<nope>" } }, "Invalid key code 'nope'"],
    [{ normal: "undo" }, "The keys of 'normal' mode need to be a keymap"],
    [{ visual: {} }, "Invalid mode 'visual'"],
  ];
  for (const [keys, message] of invalid) {
    assert.throws(
      () => keyed("one\n", keys),
      (error) => error.message.includes(message),
    );
  }
});

test("a key can run a command line of Helix or of the host", () => {
  const calls = [];
  const externalCommands = {
    write: (_context, args) => calls.push(["write", args]),
    signature_help: ({ count }) => calls.push(["signature_help", count]),
  };
  const normal = {
    "C-s": ":write now",
    "C-y": ":nope",
    "C-e": ":echo hi",
    K: "signature_help",
    ";": "command_mode",
    ":": "collapse_selection",
  };
  const prompts = [];
  const app = keyed(
    "one two\n",
    { normal },
    { externalCommands, onPrompt: (request) => prompts.push(request.kind) },
  );
  assert.deepEqual(app.press("Ctrl-s", "Ctrl-y", "3", "K", ";", "w", ":"), [
    ...Array(7).fill(true),
  ]);
  assert.deepEqual(calls, [
    ["write", ["now"]],
    ["signature_help", 3],
  ]);
  assert.deepEqual(app.errors, ["no such command: 'nope'"]);
  assert.deepEqual(prompts, ["command"]);
  assert.deepEqual(app.engine.snapshot().selections, [{ anchor: 3, head: 4 }]);
  app.press("Ctrl-e");
  assert.deepEqual(app.messages, ["hi"]);
});

test("a sequence waits for the host and is one step to undo", async () => {
  const calls = [];
  const normal = {
    Z: ["delete_selection", "paste_clipboard_before", ":write", "delete_selection"],
    X: ["delete_selection", "select_line_below", "delete_selection"],
  };
  const app = keyed(
    "one\ntwo\nthree\n",
    { normal },
    { externalCommands: { write: () => calls.push(app.doc) } },
    async () => "CLIP",
  );
  app.press("Z");
  assert.equal(app.doc, "ne\ntwo\nthree\n");
  await new Promise((resolve) => setTimeout(resolve));
  assert.deepEqual(calls, ["CLIPne\ntwo\nthree\n"]);
  assert.equal(app.doc, "ne\ntwo\nthree\n");
  app.press("u", "u");
  assert.equal(app.doc, "one\ntwo\nthree\n");

  app.press("X");
  assert.equal(app.doc, "two\nthree\n");
  app.press("u");
  assert.equal(app.doc, "one\ntwo\nthree\n");

  // A key from the user comes before the rest of a sequence.
  app.press("Z", "w");
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(app.doc, "ne\ntwo\nthree\n");
  assert.deepEqual(app.errors, ["Clipboard edit discarded because the editor changed"]);
  app.press("u");
  assert.equal(app.doc, "one\ntwo\nthree\n");
});

test("keys bound to macros and Cmd keys run, and a macro does not run itself", () => {
  const normal = { "A-w": "@wd", "A-r": "@<A-r>", "Cmd-s": "delete_selection" };
  const app = keyed("one two three\n", { normal });
  assert.deepEqual(app.press("Alt-w", "Meta-s", "Meta-c"), [true, true, false]);
  assert.equal(app.doc, "wo three\n");
  app.press("Alt-r");
  assert.deepEqual(app.errors, [
    "Cannot execute macro because the [@] register is already playing a macro",
  ]);
});

test("the keys of Insert mode can be longer, and other text stays with the browser", () => {
  const app = keyed("\n", { insert: { j: { k: "normal_mode" } } });
  assert.deepEqual(app.press("i", "x", "j"), [true, false, true]);
  assert.equal(app.doc, "\n");
  app.press("x");
  assert.equal(app.doc, "jx\n");
  app.press("j", "k");
  assert.equal(app.engine.getMode(), "normal");
  assert.equal(app.doc, "jx\n");
});

test("the host changes the mode whatever the keys do", () => {
  const app = keyed("one\n", {
    normal: { i: "no_op", v: "no_op" },
    insert: { esc: "no_op" },
  });
  app.engine.setMode("select");
  assert.equal(app.engine.getMode(), "select");
  app.engine.setMode("insert");
  app.press("Escape");
  assert.equal(app.engine.getMode(), "insert");
  app.engine.setMode("normal");
  assert.equal(app.engine.getMode(), "normal");
});

test("a prompt in a sequence survives the commands after it", () => {
  const prompts = [];
  const app = keyed(
    "one two\n",
    { normal: { X: ["select_all", "select_regex", "delete_selection"] } },
    { onPrompt: (request) => prompts.push(request) },
  );
  app.press("X");
  assert.equal(app.doc, "");
  // hx crashes here, because the saved selection is outside of the text.
  prompts[0].onInput("t");
  prompts[0].onSubmit("t");
  app.press("u");
  assert.equal(app.doc, "one two\n");
  assert.equal(app.engine.getMode(), "normal");
});
