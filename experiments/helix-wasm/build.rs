use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("wasi") {
        return;
    }
    let syntax = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/syntax");
    println!(
        "cargo:rerun-if-changed={}",
        syntax.join("libhelix_syntax.a").display()
    );
    println!("cargo:rustc-link-search=native={}", syntax.display());
    println!("cargo:rustc-link-lib=static=helix_syntax");
}
