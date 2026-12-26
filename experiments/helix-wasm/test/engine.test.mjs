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
    replace(from, to, insert) {
      doc = doc.slice(0, from) + insert + doc.slice(to);
      const position = from + insert.length;
      selections = [{ anchor: position, head: position }];
      engine.syncChanges([[{ from, to, insert }]]);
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
  assert.equal(engine.handleKey("z"), false);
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
      getWindow() {
        measurements += 1;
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
    for (const key of [count, '"', "+", "p"]) {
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
