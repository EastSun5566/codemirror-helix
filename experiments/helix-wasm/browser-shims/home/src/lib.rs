#[cfg(not(target_arch = "wasm32"))]
compile_error!("This PoC shim is only for browser WebAssembly");

pub fn home_dir() -> Option<std::path::PathBuf> {
    None
}
