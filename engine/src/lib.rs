mod jumps;
mod keymap;
mod macros;
mod navigation;
mod selection;
mod session;
#[cfg(target_os = "wasi")]
mod syntax;
mod view;

use std::{cell::RefCell, collections::BTreeMap};

use serde::Deserialize;
use serde_json::{Value, json};
use session::{Input, Session};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Message {
    Open {
        init: session::Init,
    },
    Close {
        id: u32,
    },
    Session {
        id: u32,
        request: Input,
    },
    /// List the commands typed after `:`, for completion.
    Commands,
}

#[derive(Default)]
struct Runtime {
    next_id: u32,
    sessions: BTreeMap<u32, Session>,
}

impl Runtime {
    fn receive(&mut self, message: Message) -> Result<Value, String> {
        match message {
            Message::Open { init } => {
                let session = Session::new(init)?;
                self.next_id = self
                    .next_id
                    .checked_add(1)
                    .ok_or("Too many Helix sessions")?;
                self.sessions.insert(self.next_id, session);
                Ok(json!(self.next_id))
            }
            Message::Close { id } => {
                self.sessions.remove(&id);
                Ok(Value::Null)
            }
            Message::Session { id, request } => self
                .sessions
                .get_mut(&id)
                .ok_or("Helix session has been closed")?
                .receive(request)
                .map_err(String::from),
            Message::Commands => Ok(json!(session::COMMANDS)),
        }
    }
}

thread_local! {
    static RUNTIME: RefCell<Runtime> = RefCell::default();
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn input_buffer(length: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|input| {
        input.resize(length, 0);
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn run_request() -> *const u8 {
    let result = INPUT
        .with_borrow(|input| serde_json::from_slice(input))
        .map_err(|_| "Invalid Helix request".to_owned())
        .and_then(|message| RUNTIME.with_borrow_mut(|runtime| runtime.receive(message)));
    OUTPUT.with_borrow_mut(|output| {
        *output = match result {
            Ok(value) => serde_json::to_vec(&json!({"value": value})),
            Err(error) => serde_json::to_vec(&json!({"error": error})),
        }
        .expect("Helix reply is serializable");
        output.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output_length() -> usize {
    OUTPUT.with_borrow(Vec::len)
}
