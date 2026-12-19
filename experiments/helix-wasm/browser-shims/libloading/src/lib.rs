#[cfg(not(target_arch = "wasm32"))]
compile_error!("This PoC shim is only for browser WebAssembly");

use std::{convert::Infallible, ffi::OsStr, io, marker::PhantomData, ops::Deref};

pub type Error = io::Error;
pub struct Library(Infallible);
pub struct Symbol<T>(Infallible, PhantomData<T>);

fn unsupported() -> Error {
    Error::new(io::ErrorKind::Unsupported, "native grammar loading in WASM")
}

impl Library {
    pub fn new(_: impl AsRef<OsStr>) -> Result<Self, Error> {
        Err(unsupported())
    }

    pub fn get<T>(&self, _: &[u8]) -> Result<Symbol<T>, Error> {
        Err(unsupported())
    }
}

impl<T> Deref for Symbol<T> {
    type Target = T;

    fn deref(&self) -> &T {
        match self.0 {}
    }
}
