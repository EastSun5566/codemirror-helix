use std::{
    ffi::{OsStr, c_void},
    io,
    ops::Deref,
};

pub type Error = io::Error;
pub struct Library;
pub struct Symbol<T>(T);

unsafe extern "C" {
    fn tree_sitter_json() -> *const c_void;
}

impl Library {
    pub unsafe fn new(path: impl AsRef<OsStr>) -> Result<Self, Error> {
        if path.as_ref() == "json" {
            Ok(Self)
        } else {
            Err(io::ErrorKind::NotFound.into())
        }
    }

    pub unsafe fn get<T>(&self, symbol: &[u8]) -> Result<Symbol<T>, Error> {
        type Parser = unsafe extern "C" fn() -> *const c_void;
        if symbol != b"tree_sitter_json" || size_of::<T>() != size_of::<Parser>() {
            return Err(io::ErrorKind::NotFound.into());
        }
        let parser = tree_sitter_json as Parser;
        // The Helix grammar loader requests this symbol as a C function returning
        // the pointer to the same static grammar. Symbol types are checked by its caller.
        Ok(Symbol(unsafe { std::mem::transmute_copy(&parser) }))
    }
}

impl<T> Deref for Symbol<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}
