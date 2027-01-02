// The syntax build uses WASI libc for Tree-sitter. Its reactor has no files
// or environment variables; provide only the imports used by that build.
export function browserWasi() {
  const success = 0;
  const badFileDescriptor = 8;
  const invalidArgument = 28;
  let memory: WebAssembly.Memory;
  const imports = {
    random_get(address: number, length: number) {
      const bytes = new Uint8Array(memory.buffer, address, length);
      for (let offset = 0; offset < length; offset += 65_536) {
        crypto.getRandomValues(bytes.subarray(offset, offset + 65_536));
      }
      return success;
    },
    environ_get: () => success,
    environ_sizes_get(count: number, size: number) {
      const view = new DataView(memory.buffer);
      view.setUint32(count, 0, true);
      view.setUint32(size, 0, true);
      return success;
    },
    clock_time_get(clock: number, _precision: bigint, result: number) {
      if (clock !== 0 && clock !== 1) {
        return invalidArgument;
      }
      const milliseconds = clock === 0 ? Date.now() : performance.now();
      new DataView(memory.buffer).setBigUint64(
        result,
        BigInt(Math.floor(milliseconds * 1000)) * 1000n,
        true,
      );
      return success;
    },
    fd_close: () => badFileDescriptor,
    fd_seek: () => badFileDescriptor,
    fd_write: () => badFileDescriptor,
    proc_exit(code: number) {
      throw new Error(`Helix WASM exited (${code})`);
    },
  };

  return {
    imports,
    initialize(instance: WebAssembly.Instance) {
      memory = instance.exports.memory as WebAssembly.Memory;
      const initialize = instance.exports._initialize;
      if (typeof initialize === "function") {
        initialize();
      }
    },
  };
}
