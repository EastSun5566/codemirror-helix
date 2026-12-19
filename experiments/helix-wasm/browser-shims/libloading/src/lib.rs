#[cfg(not(target_arch = "wasm32"))]
compile_error!("This shim is only for browser WebAssembly");

#[cfg(target_os = "wasi")]
mod linked;
#[cfg(target_os = "wasi")]
pub use linked::*;

#[cfg(not(target_os = "wasi"))]
mod unavailable;
#[cfg(not(target_os = "wasi"))]
pub use unavailable::*;
