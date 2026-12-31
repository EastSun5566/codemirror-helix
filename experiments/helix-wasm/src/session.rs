mod commands;

use std::collections::{BTreeMap, BTreeSet};

pub use commands::COMMANDS;
use helix_core::syntax::config::{AutoPairConfig, BlockCommentToken, IndentationHeuristic};
use helix_core::{
    Assoc, LineEnding, NATIVE_LINE_ENDING, Operation, Range, Rope, RopeSlice, Selection, SmallVec,
    Tendril, Transaction,
    auto_pairs::{self, AutoPairs},
    chars::char_is_whitespace,
    comment,
    doc_formatter::TextFormat,
    graphemes,
    history::{History, State, UndoKind},
    indent::{IndentStyle, auto_detect_indent_style, indent_level_for_line},
    line_ending::{auto_detect_line_ending, line_end_char_index, str_is_line_ending},
    movement::{self, Direction, Movement},
    surround,
    textobject::{self, TextObject},
    unicode::segmentation::UnicodeSegmentation,
};
use helix_stdx::rope::{self, RopeSliceExt};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::{Value, json};

use crate::jumps::JumpList;
use crate::macros::{parse_macro, write_key};
use crate::navigation::{
    CharacterMotion, RepeatableMotion, SyntaxSelectionMotion, jump_selection, jump_words,
};
use crate::selection::{
    ContentRotation, align_selections, copy_selection_on_line, increment_selections,
    rotate_selection_contents, search_pattern, trim_selections,
};
use crate::view::View;

type Registers = BTreeMap<String, Vec<String>>;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[default]
    Normal,
    Select,
    Insert,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selections {
    selections: Vec<Offsets>,
    main_index: usize,
}

#[derive(Deserialize, Serialize)]
struct Offsets {
    anchor: usize,
    head: usize,
}

#[derive(Deserialize, Serialize)]
pub struct Edit {
    from: usize,
    to: usize,
    insert: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Init {
    text: String,
    #[serde(flatten)]
    selection: Selections,
    #[serde(default)]
    mode: Mode,
    #[serde(default)]
    registers: Registers,
    #[serde(default)]
    default_register: Option<String>,
    line_comment: Option<String>,
    block_comments: Option<BlockComments>,
    language: Option<String>,
    scrolloff: Option<usize>,
    auto_pairs: Option<AutoPairConfig>,
    smart_tab: Option<bool>,
    text_width: Option<usize>,
    #[serde(default)]
    wrap_at_text_width: bool,
    continue_comments: Option<bool>,
    indent_heuristic: Option<IndentationHeuristic>,
    jump_label_alphabet: Option<JumpAlphabet>,
    #[serde(default)]
    search: Search,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BlockComments {
    One(BlockCommentToken),
    Many(Vec<BlockCommentToken>),
}

/// The options of hx that the engine follows, with the names from its `[editor]` section.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
struct Config {
    scrolloff: usize,
    auto_pairs: AutoPairConfig,
    default_yank_register: char,
    text_width: usize,
    smart_tab: SmartTab,
    continue_comments: bool,
    indent_heuristic: IndentationHeuristic,
    jump_label_alphabet: JumpAlphabet,
    search: Search,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SmartTab {
    enable: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case", default, deny_unknown_fields)]
struct Search {
    smart_case: bool,
    wrap_around: bool,
}

impl Default for Search {
    fn default() -> Self {
        Self {
            smart_case: true,
            wrap_around: true,
        }
    }
}

impl Search {
    fn regex(&self, query: &str) -> Option<rope::Regex> {
        let case_insensitive = self.smart_case && !query.chars().any(char::is_uppercase);
        rope::RegexBuilder::new()
            .syntax(
                rope::Config::new()
                    .case_insensitive(case_insensitive)
                    .multi_line(true),
            )
            .build(query)
            .ok()
    }
}

/// The characters of the labels that `gw` shows, which a config writes as one string.
struct JumpAlphabet(Vec<char>);

impl Default for JumpAlphabet {
    fn default() -> Self {
        Self(('a'..='z').collect())
    }
}

impl Serialize for JumpAlphabet {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0.iter().collect::<String>())
    }
}

impl<'de> Deserialize<'de> for JumpAlphabet {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let chars: Vec<_> = String::deserialize(deserializer)?.chars().collect();
        if chars.iter().collect::<BTreeSet<_>>().len() != chars.len() {
            return Err(de::Error::custom(
                "jump-label-alphabet must contain unique characters",
            ));
        }
        Ok(Self(chars))
    }
}

/// What the pinned Helix languages.toml sets for a bundled language.
struct LanguageDefaults {
    indent_style: IndentStyle,
    tab_width: usize,
    line_comment: Option<String>,
    block_comments: Option<Vec<BlockCommentToken>>,
}

impl LanguageDefaults {
    fn is_known(language: &str) -> bool {
        matches!(language, "json" | "javascript" | "typescript" | "tsx")
    }

    fn new(language: Option<&str>) -> Self {
        let known = language.is_some_and(Self::is_known);
        let commented = known && language != Some("json");
        Self {
            indent_style: if known {
                IndentStyle::Spaces(2)
            } else {
                IndentStyle::Tabs
            },
            tab_width: if known { 2 } else { 4 },
            line_comment: commented.then(|| "//".into()),
            block_comments: commented.then(|| vec![BlockCommentToken::default()]),
        }
    }
}

/// A request with the part of the document that the host shows, if it can tell.
#[derive(Deserialize)]
pub struct Input {
    #[serde(flatten)]
    request: Request,
    viewport: Option<Viewport>,
    window: Option<Window>,
    /// The key comes from a macro, so the browser does not type it.
    #[serde(default)]
    replayed: bool,
    /// The key comes from a command of the host, which a macro stores instead.
    #[serde(default)]
    unrecorded: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Request {
    State,
    Registers {
        registers: Registers,
    },
    Reset,
    Select {
        #[serde(flatten)]
        selection: Selections,
    },
    Edit {
        batches: Vec<Vec<Edit>>,
        /// Whether the user entered the change, so that `.` repeats it.
        #[serde(default)]
        typed: bool,
        #[serde(flatten)]
        selection: Selections,
    },
    Key {
        key: String,
    },
    /// Text that the browser pastes, which a terminal sends as a bracketed paste.
    Paste {
        text: String,
    },
    /// Keep the cursor in view after the host edited the text itself.
    Reveal,
    Prompt {
        phase: PromptPhase,
        text: String,
    },
    CommandLine {
        phase: PromptPhase,
        text: String,
        /// What a macro records.
        typed: String,
    },
    /// Add a key to the macro that the host handled itself.
    Record {
        key: String,
    },
    Clipboard {
        token: u32,
        text: String,
    },
    /// The output for each input of a shell command, or nothing if it failed.
    Shell {
        token: u32,
        outputs: Vec<Option<String>>,
    },
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Effect {
    ReadClipboard {
        token: u32,
    },
    WriteClipboard {
        text: String,
    },
    /// Run a command once for each input, which it reads if there is any.
    Shell {
        token: u32,
        command: String,
        inputs: Vec<Option<String>>,
        /// Whether to go on after a command that failed.
        keep_going: bool,
    },
    Prompt {
        kind: PromptKind,
        /// The entries of its register, from the newest.
        history: Vec<String>,
    },
    JumpLabels {
        labels: Vec<JumpLabel>,
    },
    /// A command on files, windows or a language server, which only the host has.
    Command {
        name: &'static str,
        count: usize,
        args: Vec<String>,
    },
    Replay {
        register: String,
        keys: Vec<String>,
        count: usize,
    },
}

/// Show the row starting at `top` first, and the column `left` first.
#[derive(Default, Serialize)]
struct Scroll {
    #[serde(skip_serializing_if = "Option::is_none")]
    top: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    left: Option<usize>,
}

#[derive(Serialize)]
struct JumpLabel {
    at: usize,
    label: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Action {
    handled: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    registers_changed: bool,
    changes: Vec<Edit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effect: Option<Effect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scroll: Option<Scroll>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    /// Like the message, but about a command that failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl Action {
    /// Keeps the latest results of consecutive commands, except for their changes.
    fn include(&mut self, next: Action) {
        self.registers_changed |= next.registers_changed;
        self.effect = next.effect.or(self.effect.take());
        self.scroll = next.scroll.or(self.scroll.take());
        self.message = next.message.or(self.message.take());
        self.error = next.error.or(self.error.take());
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum PromptKind {
    Search,
    BackwardSearch,
    SelectionSearch,
    SplitSelection,
    KeepSelections,
    RemoveSelections,
    GlobalSearch,
    Pipe,
    PipeTo,
    InsertOutput,
    AppendOutput,
    KeepPipe,
}

impl PromptKind {
    /// Whether the prompt only acts when it is submitted.
    fn is_deferred(self) -> bool {
        matches!(self, Self::GlobalSearch) || self.is_shell()
    }

    fn is_shell(self) -> bool {
        matches!(
            self,
            Self::Pipe | Self::PipeTo | Self::InsertOutput | Self::AppendOutput | Self::KeepPipe
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptPhase {
    Update,
    /// Update to an earlier entry, for which hx first cancels the preview.
    Recall,
    Submit,
    Cancel,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewport {
    columns: u16,
    tab_width: u16,
    wrap: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    height: usize,
    /// Where each visible row starts. Only motions to a window row need more than one.
    rows: Vec<usize>,
    /// The host cannot scroll further down.
    #[serde(default)]
    at_end: bool,
    /// The first visible column.
    left: Option<usize>,
}

/// The host's view while a request runs. Commands move it as they do a Helix view.
struct Frame {
    window: Window,
    top: usize,
    left: Option<usize>,
    /// The top row that the host shows, following edits.
    shown: usize,
    /// An edit above the view made the host show other rows.
    shifted: bool,
}

/// One step of the last insertion, relative to the cursors.
enum InsertEvent {
    Key(String),
    Typed(char),
    Delete { before: usize, after: usize },
}

/// What `.` repeats: the key that entered Insert mode, and everything until it ended.
struct LastInsert {
    command: String,
    events: Vec<InsertEvent>,
}

struct PendingPrompt {
    kind: PromptKind,
    selection: Selection,
    top: Option<usize>,
    register: String,
}

enum MatchPrefix {
    Start,
    Object(TextObject, usize),
    AddSurround,
    FindSurround {
        count: usize,
        replace: bool,
    },
    ReplaceSurround {
        original: Selection,
        positions: Vec<usize>,
    },
}

enum PendingKey {
    Bracket(Direction),
    Match(MatchPrefix),
    Goto,
    Space,
    Window,
    NewSplit,
    View {
        sticky: bool,
    },
    /// The debug menu, which stays open like `Z`.
    Debug,
    DebugSwitch,
    Find(CharacterMotion),
    Replace,
    Jump {
        words: Vec<Range>,
        first: Option<usize>,
    },
}

enum CursorMotion {
    Horizontal,
    VisualLine,
    LogicalLine,
}

#[derive(Clone, Copy)]
enum InsertDeletion {
    Grapheme,
    Word,
    Line,
}

#[derive(Clone, Copy)]
enum PasteAt {
    Before,
    After,
    Cursor,
}

enum ClipboardEdit {
    Paste { at: PasteAt, mode: Mode },
    Replace,
    Replay,
}

/// The macro that the user records, as the keys that hx would store.
struct Recording {
    register: String,
    keys: Vec<String>,
}

/// What to do with a reply of the host.
enum PendingReply {
    Clipboard {
        register: String,
        count: usize,
        edit: ClipboardEdit,
    },
    Shell(PromptKind),
}

pub struct Session {
    doc: Rope,
    selection: Selection,
    mode: Mode,
    count: Option<usize>,
    awaiting_register: bool,
    /// `Ctrl-r` in Insert mode takes the next key as a register, in any mode.
    awaiting_insertion: bool,
    register: Option<String>,
    registers: Registers,
    history: History,
    jumps: JumpList,
    pending_history: Option<(State, Transaction)>,
    appending: bool,
    last_token: u32,
    /// The reply that the host still owes, until the user goes on without it.
    pending_reply: Option<(u32, PendingReply)>,
    pending_prompt: Option<PendingPrompt>,
    /// The selection from before `:goto` started to preview a line.
    goto_origin: Option<Selection>,
    recording: Option<Recording>,
    /// The text in the prompt so far, which the host edits.
    prompt_text: String,
    pending_key: Option<PendingKey>,
    last_motion: Option<RepeatableMotion>,
    last_search_register: String,
    language: Option<String>,
    line_comment: Option<String>,
    block_comments: Option<Vec<BlockCommentToken>>,
    indent_style: IndentStyle,
    tab_width: usize,
    line_ending: LineEnding,
    config: Config,
    /// The text width where the host wraps lines, which a command cannot change.
    wrap_width: Option<usize>,
    /// The top row last requested from the host, which may be unable to scroll that
    /// far past the end of the document.
    requested_top: Option<usize>,
    frame: Option<Frame>,
    format: TextFormat,
    auto_pairs: Option<AutoPairs>,
    last_insert: LastInsert,
    /// All changes made so far by the `.` in progress, which is one step to undo.
    replay: Option<Transaction>,
    #[cfg(target_os = "wasi")]
    syntax: Option<crate::syntax::SyntaxSession>,
}

impl Session {
    pub fn new(init: Init) -> Result<Self, &'static str> {
        let doc = Rope::from_str(&init.text);
        let selection = decode_selection(&doc, init.selection)?;
        let defaults = LanguageDefaults::new(init.language.as_deref());
        let config = Config {
            scrolloff: init.scrolloff.unwrap_or(5),
            auto_pairs: init.auto_pairs.unwrap_or_default(),
            default_yank_register: init
                .default_register
                .and_then(|register| register.chars().next())
                .unwrap_or('"'),
            text_width: init.text_width.unwrap_or(80),
            smart_tab: SmartTab {
                enable: init.smart_tab.unwrap_or(true),
            },
            continue_comments: init.continue_comments.unwrap_or(true),
            indent_heuristic: init.indent_heuristic.unwrap_or_default(),
            jump_label_alphabet: init.jump_label_alphabet.unwrap_or_default(),
            search: init.search,
        };
        #[cfg(target_os = "wasi")]
        let syntax = crate::syntax::SyntaxSession::new(init.language.as_deref(), &doc);
        let mut session = Self {
            doc,
            selection,
            mode: init.mode,
            count: None,
            awaiting_register: false,
            awaiting_insertion: false,
            register: None,
            registers: init.registers,
            history: History::default(),
            jumps: JumpList::default(),
            pending_history: None,
            appending: false,
            last_token: 0,
            pending_reply: None,
            pending_prompt: None,
            goto_origin: None,
            recording: None,
            prompt_text: String::new(),
            pending_key: None,
            last_motion: None,
            last_search_register: "/".into(),
            line_comment: init.line_comment.or(defaults.line_comment),
            block_comments: match init.block_comments {
                Some(BlockComments::One(token)) => Some(vec![token]),
                Some(BlockComments::Many(tokens)) => Some(tokens),
                None => defaults.block_comments,
            },
            language: init.language,
            indent_style: IndentStyle::Tabs,
            tab_width: defaults.tab_width,
            line_ending: NATIVE_LINE_ENDING,
            auto_pairs: (&config.auto_pairs).into(),
            wrap_width: init.wrap_at_text_width.then_some(config.text_width),
            config,
            requested_top: None,
            frame: None,
            format: TextFormat::default(),
            last_insert: LastInsert {
                command: "Escape".into(),
                events: Vec::new(),
            },
            replay: None,
            #[cfg(target_os = "wasi")]
            syntax,
        };
        session.detect_format(defaults.indent_style);
        session.normalize();
        Ok(session)
    }

    // Adapted from helix-view's detect_indent_and_line_ending (MPL-2.0).
    fn detect_format(&mut self, default_indent: IndentStyle) {
        self.indent_style = auto_detect_indent_style(&self.doc).unwrap_or(default_indent);
        if let Some(line_ending) = auto_detect_line_ending(&self.doc) {
            self.line_ending = line_ending;
        }
    }

    fn configure(&mut self, config: Config) {
        self.auto_pairs = (&config.auto_pairs).into();
        self.config = config;
    }

    fn default_register(&self) -> String {
        self.config.default_yank_register.into()
    }

    pub fn receive(&mut self, input: Input) -> Result<Value, &'static str> {
        self.format = text_format(input.viewport, self.wrap_width);
        self.frame = input.window.and_then(|window| self.open_frame(window));
        let replayed = input.replayed;
        let recorded = !replayed && !input.unrecorded;
        let mut action = match input.request {
            Request::State => {
                return Ok(json!({"mode": self.mode, "registers": self.registers,
                                 "selection": self.encode_selection()}));
            }
            Request::Registers { registers } => {
                self.registers = registers;
                Action::default()
            }
            Request::Reset => {
                self.pending_reply = None;
                self.count = None;
                self.register = None;
                self.awaiting_register = false;
                self.awaiting_insertion = false;
                self.cancel_pending_key();
                self.pending_prompt = None;
                if self.mode == Mode::Insert {
                    let event = InsertEvent::Key("Escape".into());
                    self.last_insert.events.push(event);
                }
                Action {
                    changes: self.normal_mode(),
                    ..Action::default()
                }
            }
            Request::Select { selection } => {
                let selection = decode_selection(&self.doc, selection)?;
                self.pending_reply = None;
                self.cancel_offset_preview();
                self.awaiting_insertion = false;
                self.selection = selection;
                self.normalize();
                Action::default()
            }
            Request::Edit {
                batches,
                typed,
                selection,
            } => {
                let mut next = self.doc.clone();
                let mut transaction: Option<Transaction> = None;
                for changes in batches {
                    let changes = decode_edits(&next, changes)?;
                    let edit = Transaction::change(&next, changes.into_iter());
                    if !edit.apply(&mut next) {
                        return Err("Helix document is out of sync");
                    }
                    transaction = Some(match transaction {
                        Some(previous) => previous.compose(edit),
                        None => edit,
                    });
                }
                let selection = decode_selection(&next, selection)?;
                self.pending_reply = None;
                self.cancel_offset_preview();
                if let Some(transaction) = transaction {
                    let transaction = if self.mode == Mode::Insert {
                        if typed {
                            self.record_typed(&transaction);
                        }
                        transaction
                    } else {
                        transaction.with_selection(selection)
                    };
                    self.edit(transaction);
                }
                Action::default()
            }
            Request::Key { key } => self.press(&key, replayed, recorded),
            Request::Record { key } => {
                if recorded {
                    self.record_key(&key);
                }
                Action::default()
            }
            Request::Paste { text } => self.paste_text(text),
            Request::Reveal => Action::default(),
            Request::Prompt { phase, text } => {
                self.record_prompt(&phase, &text, recorded);
                // Every update starts at the original selection.
                let phase = match phase {
                    PromptPhase::Recall => PromptPhase::Update,
                    phase => phase,
                };
                self.prompt(phase, text)
            }
            Request::CommandLine { phase, text, typed } => {
                let previous = self.prompt_text.clone();
                self.record_prompt(&phase, &typed, recorded);
                if matches!(phase, PromptPhase::Recall) {
                    let mut action = self.command_line(PromptPhase::Cancel, &previous);
                    let update = self.command_line(PromptPhase::Update, &text);
                    action.handled |= update.handled;
                    action.include(update);
                    action
                } else {
                    self.command_line(phase, &text)
                }
            }
            Request::Clipboard { token, text } => {
                let Some(PendingReply::Clipboard {
                    register,
                    count,
                    edit,
                }) = self.take_reply(token)
                else {
                    return Err("Clipboard edit discarded because the editor changed");
                };
                // As in hx, a clipboard that still holds the last yank keeps its selections.
                let values = self
                    .registers
                    .get(&register)
                    .filter(|saved| {
                        let saved = saved.join("\n");
                        saved.replace("\r\n", "\n") == text.replace("\r\n", "\n")
                    })
                    .cloned()
                    .unwrap_or_else(|| vec![text]);
                match edit {
                    ClipboardEdit::Paste { at, mode } => self.paste(&values, at, count, mode),
                    ClipboardEdit::Replace => self.replace_from_register(&values, count),
                    ClipboardEdit::Replay => self.replay_macro(register, &values, count),
                }
            }
            Request::Shell { token, outputs } => {
                let Some(PendingReply::Shell(kind)) = self.take_reply(token) else {
                    return Err("Shell output discarded because the editor changed");
                };
                self.use_shell_output(kind, outputs)?
            }
        };
        self.close_frame(&mut action);
        Ok(json!({
            "mode": self.mode,
            "selection": self.encode_selection(),
            "cursor": self.doc.char_to_utf16_cu(self.primary_cursor()),
            "recording": self.recording.as_ref().map(|recording| &recording.register),
            "awaitingKey": match self.pending_key {
                Some(PendingKey::Goto) => Some("goto"),
                Some(PendingKey::View { .. }) => Some("view"),
                Some(PendingKey::Space | PendingKey::Debug | PendingKey::DebugSwitch) => {
                    Some("space")
                }
                Some(PendingKey::Window | PendingKey::NewSplit) => Some("window"),
                Some(PendingKey::Jump { .. }) => Some("jump"),
                Some(_) => Some("target"),
                None => {
                    (self.awaiting_register || self.awaiting_insertion).then_some("target")
                }
            },
            "action": action,
        }))
    }

    fn encode_selection(&self) -> Selections {
        Selections {
            main_index: self.selection.primary_index(),
            selections: self
                .selection
                .iter()
                .map(|range| {
                    if self.mode == Mode::Insert {
                        let cursor = self.doc.char_to_utf16_cu(range.cursor(self.doc.slice(..)));
                        Offsets {
                            anchor: cursor,
                            head: cursor,
                        }
                    } else {
                        Offsets {
                            anchor: self.doc.char_to_utf16_cu(range.anchor),
                            head: self.doc.char_to_utf16_cu(range.head),
                        }
                    }
                })
                .collect(),
        }
    }

    fn normalize(&mut self) {
        self.selection = self.selection.clone().ensure_invariants(self.doc.slice(..));
    }

    fn apply(&mut self, transaction: &Transaction) -> Vec<Edit> {
        let before = self.doc.clone();
        assert!(transaction.apply(&mut self.doc));
        self.map_view(transaction);
        #[cfg(target_os = "wasi")]
        if let Some(syntax) = &mut self.syntax {
            if !syntax.update(&before, &self.doc, transaction.changes()) {
                self.syntax = None;
            }
        }
        self.selection = transaction
            .selection()
            .cloned()
            .unwrap_or_else(|| self.selection.clone().map(transaction.changes()));
        self.normalize();
        if let Some(replay) = self.replay.take() {
            self.replay = Some(replay.compose(transaction.clone()));
        }
        encode_edits(&before, transaction)
    }

    fn edit(&mut self, transaction: Transaction) -> Vec<Edit> {
        let original = State {
            doc: self.doc.clone(),
            selection: self.selection.clone(),
        };
        let changes = self.apply(&transaction);
        if !changes.is_empty() {
            let transaction = transaction.with_selection(self.selection.clone());
            if self.mode == Mode::Insert || self.replay.is_some() {
                self.pending_history = Some(match self.pending_history.take() {
                    Some((start, previous)) => (start, previous.compose(transaction)),
                    None => (original, transaction),
                });
            } else {
                self.commit_revision(&transaction, &original);
            }
        }
        changes
    }

    // Adapted from helix-view::editor::enter_normal_mode and helix-term's
    // insert_mode/append_mode (MPL-2.0). The host renders insert mode as
    // carets, but Rust keeps the block-cursor selection.
    fn normal_mode(&mut self) -> Vec<Edit> {
        let changes = if self.mode == Mode::Insert {
            self.clear_unused_indent()
        } else {
            Vec::new()
        };
        if self.appending {
            let text = self.doc.slice(..);
            self.selection = self.selection.clone().transform(|range| {
                let head = if range.head > range.anchor {
                    graphemes::prev_grapheme_boundary(text, range.to())
                } else {
                    range.to()
                };
                Range::new(range.from(), head)
            });
        }
        self.appending = false;
        self.mode = Mode::Normal;
        self.normalize();
        if self.replay.is_none() {
            self.commit_history();
        }
        changes
    }

    fn commit_history(&mut self) {
        if let Some((start, transaction)) = self.pending_history.take()
            && !transaction.changes().is_empty()
        {
            self.commit_revision(&transaction.with_selection(self.selection.clone()), &start);
        }
    }

    fn commit_revision(&mut self, transaction: &Transaction, original: &State) {
        self.history.commit_revision(transaction, original);
        self.jumps.map(transaction.changes(), self.doc.slice(..));
    }

    // Adapted from helix-view::editor::try_restore_indent (MPL-2.0).
    fn clear_unused_indent(&mut self) -> Vec<Edit> {
        if self.selection.len() != 1 {
            return Vec::new();
        }
        let Some((_, transaction)) = &self.pending_history else {
            return Vec::new();
        };
        let [
            Operation::Retain(start),
            Operation::Insert(insert),
            Operation::Retain(_),
        ] = transaction.changes().changes()
        else {
            return Vec::new();
        };
        let text = self.doc.slice(..);
        let range = self.selection.primary();
        let pos = range.cursor(text);
        let mut inserted = insert.graphemes(true);
        if start + insert.len() != pos
            || pos != line_end_char_index(&text, range.cursor_line(text))
            || !inserted.next().is_some_and(str_is_line_ending)
            || !inserted.all(|grapheme| grapheme.chars().all(char_is_whitespace))
        {
            return Vec::new();
        }
        let from = text.line_to_char(range.cursor_line(text));
        let transaction = Transaction::change(&self.doc, [(from, pos, None)].into_iter());
        self.edit(transaction)
    }

    fn insert(&mut self, after: bool) -> Vec<Edit> {
        self.mode = Mode::Insert;
        self.appending = after;
        if !after {
            self.selection = self
                .selection
                .clone()
                .transform(|range| Range::new(range.to(), range.from()));
            return Vec::new();
        }
        let end = self.doc.len_chars();
        let needs_newline = self
            .selection
            .iter()
            .last()
            .is_some_and(|range| !range.is_empty() && range.to() == end);
        let edits = if needs_newline {
            let ending = self.line_ending.as_str();
            self.edit(Transaction::change(
                &self.doc,
                [(end, end, Some(ending.into()))].into_iter(),
            ))
        } else {
            Vec::new()
        };
        let text = self.doc.slice(..);
        self.selection = self.selection.clone().transform(|range| {
            Range::new(
                range.from(),
                graphemes::next_grapheme_boundary(text, range.to()),
            )
        });
        self.normalize();
        edits
    }

    // Adapted from helix-term::commands::insert_with_indent (MPL-2.0).
    fn insert_at_line_boundary(&mut self, at_end: bool) -> Vec<Edit> {
        let text = self.doc.slice(..);
        let mut offset = 0;
        let mut ranges = SmallVec::with_capacity(self.selection.len());
        let transaction = Transaction::change_by_selection(&self.doc, &self.selection, |range| {
            let line = range.cursor_line(text);
            let start = text.line_to_char(line);
            let end = line_end_char_index(&text, line);
            if start == end {
                let indent = self.indent_for_newline(line, line, start);
                offset += indent.chars().count();
                ranges.push(Range::point(start + offset));
                return (start, start, Some(indent.into()));
            }

            let cursor = if at_end {
                end
            } else {
                start + text.line(line).first_non_whitespace_char().unwrap_or(0)
            };
            ranges.push(Range::point(cursor + offset));
            (start, start, None)
        })
        .with_selection(Selection::new(ranges, self.selection.primary_index()));
        self.mode = Mode::Insert;
        self.appending = false;
        self.edit(transaction)
    }

    // Adapted from helix-term::commands::open (MPL-2.0).
    fn open_line(
        &mut self,
        above: bool,
        count: usize,
        continue_comment: bool,
    ) -> Result<Vec<Edit>, &'static str> {
        const ERROR: &str = "Not enough memory to open the selected lines";
        let text = self.doc.slice(..);
        let ending = self.line_ending.as_str();
        let ending_width = self.line_ending.len_chars();
        let mut changes = Vec::with_capacity(self.selection.len());
        let mut ranges: SmallVec<_> = SmallVec::new();
        ranges
            .try_reserve_exact(self.selection.len().checked_mul(count).ok_or(ERROR)?)
            .map_err(|_| ERROR)?;
        let mut offset = 0;

        for range in &self.selection {
            let current_line = text.char_to_line(if above {
                range.from()
            } else {
                graphemes::prev_grapheme_boundary(text, range.to())
            });
            let new_line = if above {
                current_line
            } else {
                current_line + 1
            };
            let preceding_line = new_line.saturating_sub(1);
            let insert_at = if new_line == 0 {
                0
            } else {
                line_end_char_index(&text, preceding_line)
            };
            let (mut prefix, token) = self.indent_and_comment_for_newline(
                current_line,
                preceding_line,
                insert_at,
                continue_comment,
            );
            if let Some(token) = token {
                prefix.push_str(token);
                prefix.push(' ');
            }

            let prefix_width = prefix.chars().count();
            let pos = offset + insert_at + prefix_width;
            let (unit, first_cursor) = if new_line == 0 {
                (prefix + ending, pos)
            } else {
                (ending.to_owned() + prefix.as_str(), pos + ending_width)
            };
            let insertion = repeat_text(&unit, count).ok_or(ERROR)?;
            let line_width = ending_width + prefix_width;
            ranges.extend((0..count).map(|i| Range::point(first_cursor + i * line_width)));
            offset += count * line_width;
            changes.push((insert_at, insert_at, Some(insertion.into())));
        }

        let transaction = Transaction::change(&self.doc, changes.into_iter())
            .with_selection(Selection::new(ranges, self.selection.primary_index()));
        self.mode = Mode::Insert;
        self.appending = false;
        Ok(self.edit(transaction))
    }

    // The browser enters text and composes input methods, so only the result is known.
    fn record_typed(&mut self, transaction: &Transaction) {
        let cursor = self.selection.primary().cursor(self.doc.slice(..));
        let Some((from, to, insert)) = transaction
            .changes_iter()
            .find(|&(from, to, _)| from <= cursor && cursor <= to)
        else {
            return;
        };
        let events = &mut self.last_insert.events;
        let mut unrecorded = Vec::new();
        let keys = match &mut self.recording {
            Some(recording) => &mut recording.keys,
            None => &mut unrecorded,
        };
        let mut before = cursor - from;
        let after = to - cursor;
        while before > 0
            && let Some(InsertEvent::Typed(ch)) = events.last()
        {
            if keys.last() == write_key(&ch.to_string()).as_ref() {
                keys.pop();
            }
            events.pop();
            before -= 1;
        }
        keys.extend(std::iter::repeat_n("<backspace>".into(), before));
        keys.extend(std::iter::repeat_n("<del>".into(), after));
        keys.extend(
            insert
                .iter()
                .flat_map(|text| text.chars())
                .filter_map(|ch| write_key(&ch.to_string())),
        );
        if before + after > 0 {
            events.push(InsertEvent::Delete { before, after });
        }
        events.extend(
            insert
                .iter()
                .flat_map(|text| text.chars())
                .map(InsertEvent::Typed),
        );
    }

    // Adapted from helix-term::commands::insert::insert_char (MPL-2.0).
    fn insert_char(&mut self, ch: char) -> Vec<Edit> {
        let transaction = self
            .auto_pairs
            .as_ref()
            .and_then(|pairs| auto_pairs::hook(&self.doc, &self.selection, ch, pairs))
            .unwrap_or_else(|| {
                let cursors = self.selection.clone().cursors(self.doc.slice(..));
                Transaction::insert(&self.doc, &cursors, ch.to_string().into())
            });
        self.edit(transaction)
    }

    fn press(&mut self, key: &str, replayed: bool, recorded: bool) -> Action {
        self.prompt_text.clear();
        let inserting = self.mode == Mode::Insert;
        if !inserting && recorded {
            self.record_key(key);
        }
        let mut action = self.key(key);
        if inserting && replayed && !action.handled {
            // There is no browser input that would type the character.
            if let Some(ch) = key_character(key) {
                action.handled = true;
                action.changes = self.insert_char(ch);
                self.last_insert.events.push(InsertEvent::Typed(ch));
            }
        } else if inserting && recorded && action.handled {
            self.record_key(key);
        }
        action
    }

    fn record_key(&mut self, key: &str) {
        if let Some(recording) = &mut self.recording {
            recording.keys.extend(write_key(key));
        }
    }

    /// Records how the text in the prompt changed as keys typed at its end.
    fn record_prompt(&mut self, phase: &PromptPhase, text: &str, recorded: bool) {
        let end = match phase {
            PromptPhase::Update | PromptPhase::Recall => None,
            PromptPhase::Submit => Some("Enter"),
            PromptPhase::Cancel => Some("Escape"),
        };
        let previous = std::mem::take(&mut self.prompt_text);
        if recorded && !matches!(phase, PromptPhase::Cancel) {
            let kept = previous
                .chars()
                .zip(text.chars())
                .take_while(|(before, after)| before == after)
                .count();
            for _ in previous.chars().skip(kept) {
                self.record_key("Backspace");
            }
            for ch in text.chars().skip(kept) {
                self.record_key(&ch.to_string());
            }
        }
        match end {
            Some(key) if recorded => self.record_key(key),
            Some(_) => (),
            None => self.prompt_text = text.into(),
        }
    }

    // Adapted from helix-term::commands::record_macro (MPL-2.0).
    fn record_macro(&mut self, register: Option<String>, action: &mut Action) {
        let Some(Recording { register, mut keys }) = self.recording.take() else {
            let register = register.unwrap_or_else(|| "@".into());
            action.message = Some(format!("Recording to register [{register}]"));
            self.recording = Some(Recording {
                register,
                keys: Vec::new(),
            });
            return;
        };
        // The key that ends the recording.
        keys.pop();
        action.message = Some(format!("Recorded to register [{register}]"));
        let text = keys.concat();
        match register.as_str() {
            "_" => return,
            "#" | "." | "%" => {
                action.message = Some(format!("Register {register} does not support writing"));
                return;
            }
            "+" | "*" => action.effect = Some(Effect::WriteClipboard { text: text.clone() }),
            _ => (),
        }
        self.registers.insert(register, vec![text]);
        action.registers_changed = true;
    }

    // Adapted from helix-term::commands::replay_macro (MPL-2.0).
    fn replay_macro(&mut self, register: String, values: &[String], count: usize) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        match values {
            [text] => match parse_macro(text) {
                Ok(keys) => {
                    action.effect = Some(Effect::Replay {
                        register,
                        keys,
                        count,
                    });
                }
                Err(error) => action.message = Some(format!("Invalid macro: {error}")),
            },
            _ => action.message = Some(format!("Register [{register}] empty")),
        }
        action
    }

    // Adapted from the repeat operator in helix-term::ui::editor (MPL-2.0). The first
    // command runs without its count or register, and all repeats are one undo step.
    fn repeat_insert(&mut self, count: usize) -> Action {
        let before = self.doc.clone();
        // hx keeps a selected register for the next command.
        let register = self.register.take();
        let mut sticky_view = self.pending_key.take();
        let last = std::mem::replace(
            &mut self.last_insert,
            LastInsert {
                command: String::new(),
                events: Vec::new(),
            },
        );
        self.replay = Some(Transaction::new(&self.doc));
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        for _ in 0..count {
            let entered = self.key(&last.command);
            action.include(entered);
            for event in &last.events {
                let step = self.replay_event(event, &mut sticky_view);
                action.include(step);
            }
        }
        if let Some(replay) = self.replay.take() {
            action.changes = encode_edits(&before, &replay);
        }
        if self.mode != Mode::Insert {
            self.commit_history();
        }
        self.last_insert = last;
        self.pending_key = sticky_view;
        self.register = register;
        action
    }

    fn replay_event(
        &mut self,
        event: &InsertEvent,
        sticky_view: &mut Option<PendingKey>,
    ) -> Action {
        let mut action = Action::default();
        let (key, typed) = match event {
            InsertEvent::Key(key) => {
                let mut chars = key.chars();
                let typed = chars.next().filter(|_| chars.next().is_none());
                (key.clone(), typed)
            }
            InsertEvent::Typed(ch) => (ch.to_string(), Some(*ch)),
            &InsertEvent::Delete { before, after } => {
                let text = self.doc.slice(..);
                let transaction =
                    Transaction::delete_by_selection(&self.doc, &self.selection, |range| {
                        let cursor = range.cursor(text);
                        let end = (cursor + after).min(text.len_chars());
                        (cursor.saturating_sub(before), end)
                    });
                self.edit(transaction);
                return action;
            }
        };
        if key == "Escape" {
            *sticky_view = None;
            return self.key("Escape");
        }
        if sticky_view.is_some() {
            // hx looks up repeated keys in the sticky view keys, not in Insert mode.
            let key = if key == " " { "Space" } else { key.as_str() };
            if matches!(key, "/" | "?" | "n" | "N") {
                let mode = std::mem::replace(&mut self.mode, Mode::Normal);
                action = self.key(key);
                self.mode = mode;
                return action;
            }
            if is_view_key(key) {
                self.view_key(key, 1, &mut action);
                return action;
            }
        } else {
            action = self.insert_key(&key);
            if action.handled {
                return action;
            }
        }
        if let Some(ch) = typed {
            self.insert_char(ch);
        }
        action
    }

    fn is_pair(&self, open: char, close: char) -> bool {
        self.auto_pairs
            .as_ref()
            .and_then(|pairs| pairs.get(open))
            .is_some_and(|pair| pair.open == open && pair.close == close)
    }

    // Adapted from helix-term::commands::insert::smart_tab (MPL-2.0).
    fn insert_tab(&mut self, smart: bool, action: &mut Action) {
        let text = self.doc.slice(..);
        let indenting = self.selection.iter().all(|range| {
            let start = text.line_to_char(range.cursor_line(text));
            let prefix = text.slice(start..range.cursor(text));
            prefix.chars().all(char::is_whitespace)
        });
        if smart && self.config.smart_tab.enable && !indenting {
            #[cfg(target_os = "wasi")]
            if self.syntax.is_some()
                && let Some(motion) = SyntaxSelectionMotion::from_key("Alt-e", false)
            {
                self.apply_motion(RepeatableMotion::SyntaxSelection(motion), 1, action);
            }
            return;
        }
        let cursors = self.selection.clone().cursors(text);
        let indent = self.indent_style.as_str().into();
        action.changes = self.edit(Transaction::insert(&self.doc, &cursors, indent));
    }

    // Adapted from helix-term's insert keymap (MPL-2.0). The browser enters other
    // text, so that input methods and mobile keyboards keep working.
    fn insert_key(&mut self, key: &str) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        action.changes = match key {
            "Enter" | "Ctrl-j" => self.insert_newline(),
            "Backspace" | "Shift-Backspace" | "Ctrl-h" => {
                self.delete_in_insert(Direction::Backward, InsertDeletion::Grapheme)
            }
            "Delete" | "Ctrl-d" => {
                self.delete_in_insert(Direction::Forward, InsertDeletion::Grapheme)
            }
            "Ctrl-w" | "Alt-Backspace" => {
                self.delete_in_insert(Direction::Backward, InsertDeletion::Word)
            }
            "Alt-d" | "Alt-Delete" => {
                self.delete_in_insert(Direction::Forward, InsertDeletion::Word)
            }
            "Ctrl-u" => self.delete_in_insert(Direction::Backward, InsertDeletion::Line),
            "Ctrl-k" => self.delete_in_insert(Direction::Forward, InsertDeletion::Line),
            _ => {
                match key {
                    "Tab" | "Shift-Tab" => self.insert_tab(key == "Tab", &mut action),
                    "ArrowLeft" | "ArrowRight" | "ArrowDown" | "ArrowUp" => {
                        self.arrow_key(key, 1);
                        self.normalize();
                    }
                    "Home" => self.goto_key("h", None),
                    "End" => {
                        let text = self.doc.slice(..);
                        self.selection = self.selection.clone().transform(|range| {
                            let end = line_end_char_index(&text, range.cursor_line(text));
                            range.put_cursor(text, end, false)
                        });
                    }
                    "PageUp" | "PageDown" => self.view_key(key, 1, &mut action),
                    "Ctrl-s" => self.commit_history(),
                    "Ctrl-r" => self.awaiting_insertion = true,
                    "Ctrl-x" => {
                        // As in hx, `.` does not ask for completions again.
                        if self.replay.is_none() {
                            action.effect = Some(host_command("completion", None));
                        }
                    }
                    _ => {
                        let mut chars = key.chars();
                        let typed = chars.next().filter(|_| chars.next().is_none());
                        let Some(pair) =
                            typed.zip(self.auto_pairs.as_ref()).and_then(|(ch, pairs)| {
                                auto_pairs::hook(&self.doc, &self.selection, ch, pairs)
                            })
                        else {
                            return Action::default();
                        };
                        action.changes = self.edit(pair);
                    }
                }
                return action;
            }
        };
        action
    }

    // Adapted from helix-term::commands::insert::insert_newline (MPL-2.0).
    fn insert_newline(&mut self) -> Vec<Edit> {
        let text = self.doc.slice(..);
        let ending = self.line_ending.as_str();
        let mut ranges = SmallVec::with_capacity(self.selection.len());
        let mut offset = 0isize;
        let mut previous_cursor = 0;
        let transaction = Transaction::change_by_selection(&self.doc, &self.selection, |range| {
            let cursor = range.cursor(text);
            let line = text.char_to_line(cursor);
            let start = text.line_to_char(line);
            let mut insert = ending.to_owned();

            let (from, to, closing_indent) = if let Some(last) =
                text.slice(start..cursor).last_non_whitespace_char()
            {
                let from = (start + last + 1).clamp(previous_cursor, cursor);
                previous_cursor = cursor;
                let (indent, token) = self.indent_and_comment_for_newline(line, line, cursor, true);
                insert.push_str(&indent);
                let close = if let Some(token) = token {
                    insert.push_str(token);
                    insert.push(' ');
                    None
                } else if text
                    .get_char(cursor)
                    .is_some_and(|next| self.is_pair(text.char(cursor - 1), next))
                {
                    insert.push_str(self.indent_style.as_str());
                    Some(indent)
                } else {
                    None
                };
                (from, cursor, close)
            } else {
                (start, start, None)
            };

            let removed = (to - from) as isize;
            let cursor_offset = offset + insert.chars().count() as isize - removed;
            let anchor_offset = if cursor > range.anchor {
                offset
            } else {
                cursor_offset
            };
            ranges.push(Range::new(
                (range.anchor as isize + anchor_offset) as usize,
                (range.head as isize + cursor_offset) as usize,
            ));

            if let Some(indent) = closing_indent {
                insert.push_str(ending);
                insert.push_str(&indent);
            }
            offset += insert.chars().count() as isize - removed;
            (from, to, Some(insert.into()))
        })
        .with_selection(Selection::new(ranges, self.selection.primary_index()));
        self.edit(transaction)
    }

    // Adapted from helix-term::commands::insert::delete_char_backward (MPL-2.0).
    fn backspace_range(&self, text: RopeSlice, range: &Range) -> (usize, usize) {
        let cursor = range.cursor(text);
        if cursor == 0 {
            return (0, 0);
        }
        let previous = graphemes::prev_grapheme_boundary(text, cursor);
        let line_start = text.line_to_char(range.cursor_line(text));
        let prefix = text.slice(line_start..cursor);
        if line_start < cursor && prefix.chars().all(|ch| matches!(ch, ' ' | '\t')) {
            if text.char(cursor - 1) == '\t' {
                return (previous, cursor);
            }
            let width: usize = prefix
                .chars()
                .map(|ch| if ch == '\t' { self.tab_width } else { 1 })
                .sum();
            let level = self.indent_style.indent_width(self.tab_width);
            let to_remove = 1 + (width - 1) % level;
            let mut trailing = text.chars_at(cursor);
            let spaces = (0..to_remove)
                .take_while(|_| trailing.prev() == Some(' '))
                .count();
            return (cursor - spaces, cursor);
        }

        let paired = range.is_single_grapheme(text)
            && text
                .get_char(cursor)
                .is_some_and(|next| self.is_pair(text.char(cursor - 1), next));
        let end = if paired {
            graphemes::next_grapheme_boundary(text, cursor)
        } else {
            cursor
        };
        (previous, end)
    }

    // Adapted from helix-term's insert-mode character, word and line deletion (MPL-2.0).
    fn delete_in_insert(&mut self, direction: Direction, unit: InsertDeletion) -> Vec<Edit> {
        let text = self.doc.slice(..);
        let forward = direction == Direction::Forward;
        let mut forward_ranges = SmallVec::new();
        let mut append_newline = false;
        let mut transaction =
            Transaction::delete_by_selection(&self.doc, &self.selection, |range| {
                let cursor = range.cursor(text);
                if forward {
                    let end = match unit {
                        InsertDeletion::Grapheme => graphemes::next_grapheme_boundary(text, cursor),
                        InsertDeletion::Word => movement::move_next_word_end(text, *range, 1).to(),
                        InsertDeletion::Line => {
                            let line = range.cursor_line(text);
                            let end = line_end_char_index(&text, line);
                            if cursor == end {
                                text.line_to_char(line + 1)
                            } else {
                                end
                            }
                        }
                    };
                    let mut preserved = *range;
                    if range.head > range.anchor {
                        append_newline |= end == text.len_chars();
                        preserved.head += 1;
                    }
                    forward_ranges.push(preserved);
                    return (cursor, end);
                }
                match unit {
                    InsertDeletion::Grapheme => self.backspace_range(text, range),
                    InsertDeletion::Line => (kill_line_start(text, range), cursor),
                    InsertDeletion::Word => {
                        let start = movement::move_prev_word_start(text, *range, 1).from();
                        let mut removed = Range::new(start, cursor);
                        // Exclude the block cursor from the deletion unless it is at EOF.
                        if removed.to() == range.to() && range.to() != text.len_chars() {
                            removed = Range::new(
                                removed.from(),
                                graphemes::prev_grapheme_boundary(text, range.to()),
                            );
                        }
                        (removed.from(), removed.to())
                    }
                }
            });
        if append_newline {
            transaction = transaction.insert_at_eof(self.line_ending.as_str().into());
        }
        if forward {
            self.selection = Selection::new(forward_ranges, self.selection.primary_index())
                .ensure_invariants(text);
        }
        self.edit(transaction)
    }

    fn indent_and_comment_for_newline(
        &self,
        current: usize,
        preceding: usize,
        insert_at: usize,
        continue_comment: bool,
    ) -> (String, Option<&str>) {
        let text = self.doc.slice(..);
        let token = self.line_comment.as_deref().filter(|token| {
            continue_comment
                && self.config.continue_comments
                && !token.is_empty()
                && comment::get_comment_token(text, std::slice::from_ref(token), current).is_some()
        });
        let line = text.line(current);
        let indent = if let (Some(_), Some(end)) = (token, line.first_non_whitespace_char()) {
            line.slice(..end).to_string()
        } else {
            self.indent_for_newline(current, preceding, insert_at)
        };
        (indent, token)
    }

    fn indent_for_newline(&self, current: usize, _preceding: usize, _insert_at: usize) -> String {
        let text = self.doc.slice(..);
        #[cfg(target_os = "wasi")]
        if let Some(syntax) = &self.syntax {
            return syntax.indent_for_newline(
                text,
                &self.config.indent_heuristic,
                &self.indent_style,
                self.tab_width,
                _preceding,
                _insert_at,
                current,
            );
        }
        let width = self.indent_style.indent_width(self.tab_width);
        let levels = indent_level_for_line(text.line(current), self.tab_width, width);
        self.indent_style.as_str().repeat(levels)
    }

    fn key(&mut self, key: &str) -> Action {
        let inserting = self.mode == Mode::Insert;
        // As in hx, `.` repeats `Ctrl-r` without its register, and the next key names one.
        let names_register = self.awaiting_insertion;
        let action = self.run_key(key);
        if action.handled && self.replay.is_none() && !names_register {
            if inserting {
                self.last_insert.events.push(InsertEvent::Key(key.into()));
            } else if self.mode == Mode::Insert {
                self.last_insert = LastInsert {
                    command: key.into(),
                    events: Vec::new(),
                };
            }
        }
        action
    }

    fn run_key(&mut self, key: &str) -> Action {
        let key_value = unmodified_key(key);
        if matches!(
            key_value,
            "Shift" | "Control" | "Alt" | "Meta" | "AltGraph" | "Dead" | "Process"
        ) {
            return Action::default();
        }
        if self.mode != Mode::Insert || key == "Escape" {
            self.pending_reply = None;
        }
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        if self.replay.is_none() && std::mem::take(&mut self.awaiting_insertion) {
            if let Some(register) = register_name(key_value) {
                return self.paste_register(register, PasteAt::Cursor, 1, self.mode);
            }
            return action;
        }
        if key == "Escape" {
            // Leaving sticky keys also runs the usual Escape.
            if matches!(
                self.pending_key,
                Some(PendingKey::View { sticky: true } | PendingKey::Debug)
            ) {
                self.pending_key = None;
            }
            if self.pending_key.is_some() {
                if matches!(self.pending_key, Some(PendingKey::DebugSwitch)) {
                    self.pending_key = Some(PendingKey::Debug);
                } else {
                    self.cancel_pending_key();
                }
                self.count = None;
                self.register = None;
                return action;
            }
            action.changes = self.normal_mode();
            self.count = None;
            self.awaiting_register = false;
            self.register = None;
            self.pending_prompt = None;
            return action;
        }
        if self.mode == Mode::Insert {
            return self.insert_key(key);
        }
        if key == "."
            && !self.awaiting_register
            && matches!(
                self.pending_key,
                None | Some(PendingKey::View { sticky: true })
            )
        {
            let count = self.count.take().unwrap_or(1);
            return self.repeat_insert(count);
        }
        if !self.awaiting_register
            && matches!(
                self.pending_key,
                None | Some(
                    PendingKey::Bracket(_)
                        | PendingKey::Goto
                        | PendingKey::Space
                        | PendingKey::Window
                        | PendingKey::NewSplit
                        | PendingKey::View { .. }
                        | PendingKey::Debug
                        | PendingKey::DebugSwitch
                        | PendingKey::Match(MatchPrefix::Start)
                )
            )
            && self.read_count(key)
        {
            return action;
        }
        if let Some(pending) = self.pending_key.take() {
            match pending {
                PendingKey::Bracket(direction) => {
                    let count = self.count.take().unwrap_or(1);
                    let forward = direction == Direction::Forward;
                    match key {
                        "d" | "g" => {
                            let motion = RepeatableMotion::Host {
                                name: match (key, forward) {
                                    ("d", true) => "goto_next_diag",
                                    ("d", false) => "goto_prev_diag",
                                    (_, true) => "goto_next_change",
                                    (_, false) => "goto_prev_change",
                                },
                                // hx ignores the count for diagnostics.
                                count: if key == "d" { 1 } else { count },
                            };
                            self.apply_motion(motion, 1, &mut action);
                        }
                        "D" | "G" => {
                            let name = match (key, forward) {
                                ("D", true) => "goto_last_diag",
                                ("D", false) => "goto_first_diag",
                                (_, true) => "goto_last_change",
                                (_, false) => "goto_first_change",
                            };
                            action.effect = Some(host_command(name, None));
                        }
                        "p" => self.apply_motion(
                            RepeatableMotion::Paragraph { direction, count },
                            1,
                            &mut action,
                        ),
                        "Space" => match self.add_blank_lines(direction, count) {
                            Ok(changes) => action.changes = changes,
                            Err(message) => action.message = Some(message.into()),
                        },
                        _ => {
                            if let Some(object) = key_character(key).and_then(syntax_object_name) {
                                self.apply_motion(
                                    RepeatableMotion::Syntax {
                                        object,
                                        direction,
                                        count,
                                    },
                                    1,
                                    &mut action,
                                );
                            }
                        }
                    }
                }
                PendingKey::Match(prefix) => {
                    self.match_command(prefix, key, key_value, &mut action)
                }
                PendingKey::Goto => {
                    let count = self.count.take();
                    if matches!(key, "t" | "c" | "b" | "w") {
                        self.goto_window(key, count.unwrap_or(1), &mut action);
                    } else if let Some(name) = goto_host_command(key) {
                        action.effect = Some(host_command(name, count));
                    } else {
                        self.goto_key(key, count);
                    }
                }
                PendingKey::Space => action = self.space_key(key),
                PendingKey::Window if key == "n" => {
                    self.pending_key = Some(PendingKey::NewSplit);
                }
                PendingKey::Window | PendingKey::NewSplit => {
                    let count = self.count.take();
                    self.register = None;
                    let name = if matches!(pending, PendingKey::Window) {
                        window_command(key)
                    } else {
                        new_split_command(key)
                    };
                    action.effect = name.map(|name| host_command(name, count));
                }
                PendingKey::View { sticky } => {
                    if matches!(key, "/" | "?" | "n" | "N") {
                        action = self.key(key);
                    } else {
                        let count = self.count.take().unwrap_or(1);
                        self.view_key(key, count, &mut action);
                    }
                    if sticky {
                        self.pending_key = Some(PendingKey::View { sticky });
                    }
                }
                PendingKey::Debug | PendingKey::DebugSwitch => {
                    let count = self.count.take();
                    self.register = None;
                    let switching = matches!(pending, PendingKey::DebugSwitch);
                    self.pending_key = Some(if !switching && key == "s" {
                        PendingKey::DebugSwitch
                    } else {
                        PendingKey::Debug
                    });
                    action.effect =
                        debug_command(key, switching).map(|name| host_command(name, count));
                }
                PendingKey::Find(motion) => self.finish_find(motion, key_value, &mut action),
                PendingKey::Replace => action.changes = self.replace_character(key_value),
                PendingKey::Jump { words, first } => self.jump_key(key, words, first),
            }
            self.normalize();
            return action;
        }
        if self.awaiting_register {
            self.awaiting_register = false;
            self.register = register_name(key_value);
            return action;
        }
        if key == "\"" {
            self.awaiting_register = true;
            // hx runs this as a command of its own, which uses up a count before it.
            self.count = None;
            self.register = None;
            return action;
        }
        let count_prefix = self.count.take();
        let count = count_prefix.unwrap_or(1);
        let explicit_register = self.register.take();
        let register = explicit_register
            .clone()
            .unwrap_or_else(|| self.default_register());
        let motion: Option<fn(RopeSlice, Range, usize) -> Range> = match key {
            "w" => Some(movement::move_next_word_start),
            "b" => Some(movement::move_prev_word_start),
            "e" => Some(movement::move_next_word_end),
            "W" => Some(movement::move_next_long_word_start),
            "B" => Some(movement::move_prev_long_word_start),
            "E" => Some(movement::move_next_long_word_end),
            _ => None,
        };
        if let Some(motion) = motion {
            let text = self.doc.slice(..);
            self.selection = self.selection.clone().transform(|range| {
                let word = motion(text, range, count);
                if self.mode == Mode::Select {
                    range.put_cursor(text, word.cursor(text), true)
                } else {
                    word
                }
            });
            self.normalize();
            return action;
        }
        if let Some(motion) = SyntaxSelectionMotion::from_key(key, self.mode == Mode::Select) {
            self.apply_motion(RepeatableMotion::SyntaxSelection(motion), 1, &mut action);
            return action;
        }
        match key {
            "h" | "l" | "j" | "k" | "ArrowLeft" | "ArrowRight" | "ArrowDown" | "ArrowUp" => {
                self.arrow_key(key, count);
            }
            "g" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Goto);
            }
            "Space" | "Ctrl-w" => {
                self.count = count_prefix;
                self.register = explicit_register;
                self.pending_key = Some(if key == "Space" {
                    PendingKey::Space
                } else {
                    PendingKey::Window
                });
            }
            "z" | "Z" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::View { sticky: key == "Z" });
            }
            "Ctrl-b" | "PageUp" | "Ctrl-f" | "PageDown" | "Ctrl-u" | "Ctrl-d" => {
                self.view_key(key, count, &mut action);
            }
            "[" | "]" => {
                let direction = if key == "]" {
                    Direction::Forward
                } else {
                    Direction::Backward
                };
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Bracket(direction));
            }
            "G" => {
                if let Some(line) = count_prefix {
                    self.jumps.push(self.selection.clone());
                    self.goto_line(line - 1, false);
                }
            }
            "Ctrl-s" => {
                self.jumps.push(self.selection.clone());
                action.message = Some("Selection saved to jumplist".into());
            }
            "Ctrl-o" | "Ctrl-i" | "Tab" => {
                let jump = if key == "Ctrl-o" {
                    self.jumps.backward(&self.selection, count)
                } else {
                    self.jumps.forward(count)
                };
                if let Some(selection) = jump.cloned() {
                    self.selection = selection;
                    self.normalize();
                    self.center_hidden_cursor();
                }
            }
            "Q" => self.record_macro(explicit_register, &mut action),
            "q" => {
                let register = explicit_register.unwrap_or_else(|| "@".into());
                if matches!(register.as_str(), "+" | "*") {
                    return self.read_clipboard(register, ClipboardEdit::Replay, count);
                }
                let values = self.read_register(&register);
                return self.replay_macro(register, &values, count);
            }
            "Home" => self.goto_key("h", None),
            "End" => self.goto_key("l", None),
            "f" | "t" | "F" | "T" => {
                self.pending_key = Some(PendingKey::Find(CharacterMotion::new(
                    key,
                    self.mode == Mode::Select,
                    count,
                )));
            }
            "Alt-." => {
                if let Some(motion) = self.last_motion {
                    self.apply_motion(motion, count, &mut action);
                }
            }
            "%" => self.selection = Selection::single(0, self.doc.len_chars()),
            "x" | "X" | "Alt-x" => self.select_lines(key, count),
            "J" | "Alt-J" => action.changes = self.join_lines(key == "Alt-J"),
            ">" | "<" => self.change_indent(key == ">", count, &mut action),
            ";" => self.selection = self.selection.clone().cursors(self.doc.slice(..)),
            "Alt-;" => self.selection = self.selection.clone().transform(|range| range.flip()),
            "Alt-:" => {
                self.selection = self
                    .selection
                    .clone()
                    .transform(|range| range.with_direction(Direction::Forward));
            }
            "Alt--" => self.selection = self.selection.clone().merge_ranges(),
            "Alt-_" => self.selection = self.selection.clone().merge_consecutive_ranges(),
            "_" => self.selection = trim_selections(self.doc.slice(..), &self.selection),
            "C" | "Alt-C" => {
                let direction = if key == "C" {
                    Direction::Forward
                } else {
                    Direction::Backward
                };
                self.selection = copy_selection_on_line(
                    self.doc.slice(..),
                    &self.selection,
                    direction,
                    count,
                    self.tab_width,
                );
            }
            "&" => match align_selections(&self.doc, &self.selection, self.tab_width) {
                Ok(transaction) => {
                    action.changes = self.edit(transaction);
                    self.mode = Mode::Normal;
                }
                Err(message) => action.message = Some(message.into()),
            },
            "Alt-(" | "Alt-)" => {
                let rotation = if key == "Alt-)" {
                    ContentRotation::Forward
                } else {
                    ContentRotation::Backward
                };
                let transaction =
                    rotate_selection_contents(&self.doc, &self.selection, rotation, count_prefix);
                action.changes = self.edit(transaction);
            }
            "Alt-s" => {
                self.selection =
                    helix_core::selection::split_on_newline(self.doc.slice(..), &self.selection)
            }
            "," => {
                let range = self.selection.primary();
                self.selection = Selection::single(range.anchor, range.head);
            }
            "Alt-," => {
                if self.selection.len() == 1 {
                    action.message = Some("no selections remaining".into());
                } else {
                    self.selection = self
                        .selection
                        .clone()
                        .remove(self.selection.primary_index());
                }
            }
            "(" | ")" => {
                let len = self.selection.len();
                let shift = if key == ")" {
                    count % len
                } else {
                    len.saturating_sub(count) % len
                };
                self.selection
                    .set_primary_index((self.selection.primary_index() + shift) % len);
            }
            "v" => {
                if self.mode == Mode::Select {
                    self.mode = Mode::Normal;
                } else {
                    // Selections at the end of the document are also one character wide.
                    let text = self.doc.slice(..);
                    self.selection = self.selection.clone().transform(|range| {
                        if range.is_empty() && range.head == text.len_chars() {
                            let start = graphemes::prev_grapheme_boundary(text, range.anchor);
                            Range::new(start, range.head)
                        } else {
                            range
                        }
                    });
                    self.mode = Mode::Select;
                }
            }
            "i" | "a" => action.changes = self.insert(key == "a"),
            "r" => self.pending_key = Some(PendingKey::Replace),
            "R" => return self.replace_with_yanked(register, count),
            "~" | "`" | "Alt-`" => action.changes = self.change_case(key),
            "I" | "A" => action.changes = self.insert_at_line_boundary(key == "A"),
            "o" | "O" => match self.open_line(key == "O", count, true) {
                Ok(changes) => action.changes = changes,
                Err(message) => action.message = Some(message.into()),
            },
            "m" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Match(MatchPrefix::Start));
            }
            "Ctrl-c" => action.changes = self.toggle_comments("c"),
            "*" | "Alt-*" => {
                let register = explicit_register.unwrap_or_else(|| "/".into());
                let pattern = search_pattern(self.doc.slice(..), &self.selection, key == "*");
                action.message = Some(format!("register '{register}' set to '{pattern}'"));
                if register != "_" {
                    self.push_register(&register, pattern);
                    action.registers_changed = true;
                }
                self.last_search_register = register;
            }
            "Ctrl-a" | "Ctrl-x" => {
                let sign = if key == "Ctrl-a" { 1 } else { -1 };
                let amount = sign * i64::try_from(count).unwrap_or(i64::MAX);
                // The # register adds one more step for each following selection.
                let step = if explicit_register.as_deref() == Some("#") {
                    sign
                } else {
                    0
                };
                if let Some(transaction) =
                    increment_selections(&self.doc, &self.selection, amount, step)
                {
                    action.changes = self.edit(transaction);
                    self.mode = Mode::Normal;
                }
            }
            "/" | "?" | "s" | "S" | "K" | "Alt-K" => {
                let kind = match key {
                    "/" => PromptKind::Search,
                    "?" => PromptKind::BackwardSearch,
                    "s" => PromptKind::SelectionSearch,
                    "K" => PromptKind::KeepSelections,
                    "Alt-K" => PromptKind::RemoveSelections,
                    _ => PromptKind::SplitSelection,
                };
                let register = explicit_register.unwrap_or_else(|| "/".into());
                // Only searches choose the register that n and N read.
                if matches!(kind, PromptKind::Search | PromptKind::BackwardSearch) {
                    self.last_search_register = register.clone();
                }
                let history = self.read_register(&register);
                self.pending_prompt = Some(PendingPrompt {
                    kind,
                    selection: self.selection.clone(),
                    top: self.frame.as_ref().map(|frame| frame.top),
                    register,
                });
                action.effect = Some(Effect::Prompt { kind, history });
            }
            "|" | "Alt-|" | "!" | "Alt-!" | "$" => {
                let kind = match key {
                    "|" => PromptKind::Pipe,
                    "Alt-|" => PromptKind::PipeTo,
                    "!" => PromptKind::InsertOutput,
                    "Alt-!" => PromptKind::AppendOutput,
                    _ => PromptKind::KeepPipe,
                };
                let register = "|".to_owned();
                let history = self.read_register(&register);
                self.pending_prompt = Some(PendingPrompt {
                    kind,
                    selection: self.selection.clone(),
                    top: None,
                    register,
                });
                action.effect = Some(Effect::Prompt { kind, history });
            }
            "=" => {
                if self.selection.len() == 1 {
                    action.effect = Some(host_command("format_selections", None));
                } else {
                    let message = "format_selections only supports a single selection for now";
                    action.message = Some(message.into());
                }
            }
            "n" | "N" => {
                let search_register = explicit_register
                    .as_ref()
                    .unwrap_or(&self.last_search_register);
                if let Some(query) = self
                    .registers
                    .get(search_register)
                    .and_then(|values| values.first())
                {
                    if let Some(regex) = self.config.search.regex(query) {
                        for _ in 0..count {
                            match self.find_match(&regex, key == "N", self.mode == Mode::Select) {
                                Ok(false) => (),
                                Ok(true) => {
                                    action.message = Some("Wrapped around document".into());
                                }
                                Err(error) => {
                                    action.message = None;
                                    action.error = Some(error.into());
                                    break;
                                }
                            }
                        }
                    } else {
                        action.error = Some(format!("Invalid regex: {query}"));
                    }
                }
            }
            "y" | "d" | "c" | "Alt-d" | "Alt-c" => {
                if !key.starts_with("Alt-") {
                    if key == "y" {
                        action.message = Some(self.yank_message(&register));
                    }
                    action.registers_changed = register != "_";
                    action.effect = self.yank(register);
                }
                let changing = matches!(key, "c" | "Alt-c");
                if key != "y" {
                    let transaction =
                        Transaction::delete_by_selection(&self.doc, &self.selection, |r| {
                            (r.from(), r.to())
                        });
                    let before = self.doc.clone();
                    let whole_lines = changing && selects_whole_lines(&before, &self.selection);
                    if changing {
                        self.mode = Mode::Insert;
                    }
                    action.changes = self.edit(transaction);
                    if changing {
                        self.appending = false;
                    }
                    if whole_lines {
                        if let Err(message) = self.open_line(true, count, false) {
                            action.message = Some(message.into());
                        }
                        if self.replay.is_none()
                            && let Some((_, transaction)) = &self.pending_history
                        {
                            action.changes = encode_edits(&before, transaction);
                        }
                    }
                }
                if !changing {
                    self.normal_mode();
                }
            }
            "p" | "P" => {
                let at = if key == "p" {
                    PasteAt::After
                } else {
                    PasteAt::Before
                };
                return self.paste_yanked(register, at, count);
            }
            "u" => self.travel_history(true, count, &mut action, |history| {
                history.undo().cloned().into_iter().collect()
            }),
            "U" => self.travel_history(false, count, &mut action, |history| {
                history.redo().cloned().into_iter().collect()
            }),
            "Alt-u" => self.travel_history(true, count, &mut action, |history| {
                history.earlier(UndoKind::Steps(1))
            }),
            "Alt-U" => self.travel_history(false, count, &mut action, |history| {
                history.later(UndoKind::Steps(1))
            }),
            _ => return Action::default(),
        }
        self.normalize();
        action
    }

    // u and U follow the current undo branch; Alt-u and Alt-U visit every revision
    // in the order it was made.
    fn travel_history(
        &mut self,
        backward: bool,
        count: usize,
        action: &mut Action,
        step: impl Fn(&mut History) -> Vec<Transaction>,
    ) {
        let before = self.doc.clone();
        let mut batch: Option<Transaction> = None;
        for _ in 0..count {
            let transactions = step(&mut self.history);
            if transactions.is_empty() {
                action.message = Some(
                    if backward {
                        "Already at oldest change"
                    } else {
                        "Already at newest change"
                    }
                    .into(),
                );
                break;
            }
            for transaction in &transactions {
                self.apply(transaction);
            }
            // Like hx, move the jumps once per step, which can cross several revisions.
            if let Some(step) = transactions.into_iter().reduce(Transaction::compose) {
                self.jumps.map(step.changes(), self.doc.slice(..));
                batch = Some(match batch {
                    Some(previous) => previous.compose(step),
                    None => step,
                });
            }
        }
        if let Some(batch) = batch {
            action.changes = encode_edits(&before, &batch);
        }
    }

    fn read_count(&mut self, key: &str) -> bool {
        let [digit @ b'0'..=b'9'] = key.as_bytes() else {
            return false;
        };
        if *digit == b'0' && self.count.is_none() {
            return false;
        }
        let count = self
            .count
            .unwrap_or_default()
            .saturating_mul(10)
            .saturating_add(usize::from(digit - b'0'));
        // hx ignores digits that would make the count larger than this.
        if count <= 100_000_000 {
            self.count = Some(count);
        }
        true
    }

    fn arrow_key(&mut self, key: &str, count: usize) {
        let direction = if matches!(key, "l" | "j" | "ArrowRight" | "ArrowDown") {
            Direction::Forward
        } else {
            Direction::Backward
        };
        let motion = if matches!(key, "j" | "k" | "ArrowDown" | "ArrowUp") {
            CursorMotion::VisualLine
        } else {
            CursorMotion::Horizontal
        };
        self.move_cursor(motion, direction, count);
    }

    fn move_cursor(&mut self, motion: CursorMotion, direction: Direction, count: usize) {
        let behavior = if self.mode == Mode::Select {
            Movement::Extend
        } else {
            Movement::Move
        };
        let motion = match motion {
            CursorMotion::Horizontal => movement::move_horizontally,
            CursorMotion::VisualLine => movement::move_vertically_visual,
            CursorMotion::LogicalLine => movement::move_vertically,
        };
        self.selection = self.selection.clone().transform(|range| {
            motion(
                self.doc.slice(..),
                range,
                direction,
                count,
                behavior,
                &self.format,
                &mut Default::default(),
            )
        });
    }

    // Adapted from helix-term's goto commands (MPL-2.0).
    fn goto_key(&mut self, key: &str, count: Option<usize>) {
        let extend = self.mode == Mode::Select;
        let count = count.unwrap_or(1);
        match key {
            "g" | "e" => {
                self.jumps.push(self.selection.clone());
                self.goto_line(if key == "g" { count - 1 } else { usize::MAX }, extend);
            }
            "." => {
                if let Some(pos) = self.history.last_edit_pos() {
                    let text = self.doc.slice(..);
                    self.selection = self
                        .selection
                        .clone()
                        .transform(|range| range.put_cursor(text, pos, extend));
                }
            }
            "j" | "k" => self.move_cursor(
                CursorMotion::LogicalLine,
                if key == "j" {
                    Direction::Forward
                } else {
                    Direction::Backward
                },
                count,
            ),
            "h" | "l" | "s" | "|" => {
                let text = self.doc.slice(..);
                self.selection = self.selection.clone().transform(|range| {
                    let line = range.cursor_line(text);
                    let start = text.line_to_char(line);
                    let pos = match key {
                        "h" => start,
                        "l" => graphemes::prev_grapheme_boundary(
                            text,
                            line_end_char_index(&text, line),
                        )
                        .max(start),
                        "s" => {
                            let Some(indent) = text.line(line).first_non_whitespace_char() else {
                                return range;
                            };
                            start + indent
                        }
                        _ => graphemes::nth_next_grapheme_boundary(text, start, count - 1)
                            .min(line_end_char_index(&text, line)),
                    };
                    range.put_cursor(text, pos, extend)
                });
            }
            _ => (),
        }
    }

    fn cancel_pending_key(&mut self) {
        if let Some(PendingKey::Match(MatchPrefix::ReplaceSurround { original, .. })) =
            self.pending_key.take()
        {
            self.selection = original;
        }
    }

    fn cancel_offset_preview(&mut self) {
        if matches!(
            self.pending_key,
            Some(PendingKey::Jump { .. } | PendingKey::Match(MatchPrefix::ReplaceSurround { .. }))
        ) {
            self.cancel_pending_key();
        }
    }

    fn view(&self, height: usize) -> View<'_> {
        View {
            text: self.doc.slice(..),
            format: &self.format,
            height: height.max(1),
            scrolloff: self.config.scrolloff,
        }
    }

    fn primary_cursor(&self) -> usize {
        self.selection.primary().cursor(self.doc.slice(..))
    }

    fn open_frame(&self, window: Window) -> Option<Frame> {
        let first = char_offset(&self.doc, *window.rows.first()?).ok()?;
        // A host may stop scrolling at the end of the document, but Helix does not.
        let top = self
            .requested_top
            .filter(|&top| window.at_end && top > first)
            .map_or(first, |top| {
                self.view(window.height)
                    .keep_visible(top, self.primary_cursor())
            });
        Some(Frame {
            top,
            left: window.left,
            shown: top,
            shifted: false,
            window,
        })
    }

    /// Follow an edit as Document::apply does in helix-view.
    fn map_view(&mut self, transaction: &Transaction) {
        let changes = transaction.changes();
        if changes.is_empty() {
            return;
        }
        let map = |pos: usize| changes.map_pos(pos, Assoc::Before);
        self.requested_top = self.requested_top.map(map);
        if let Some(frame) = &mut self.frame {
            let shown = map(frame.shown);
            frame.shifted |= shown != frame.shown;
            frame.shown = shown;
            frame.top = map(frame.top);
        }
        if let Some(origin) = &mut self.goto_origin {
            *origin = origin.clone().map(changes);
        }
        if let Some(prompt) = &mut self.pending_prompt {
            prompt.selection = prompt.selection.clone().map(changes);
            prompt.top = prompt.top.map(map);
        }
    }

    // hx keeps the cursor inside the scroll margins after every key.
    fn close_frame(&mut self, action: &mut Action) {
        let Some(mut frame) = self.frame.take() else {
            return;
        };
        let cursor = self.primary_cursor();
        let top = self
            .view(frame.window.height)
            .keep_visible(frame.top, cursor);
        self.requested_top = Some(top);
        let mut scroll = action.scroll.take().unwrap_or_default();
        if top != frame.shown || frame.shifted {
            scroll.top = Some(self.doc.char_to_utf16_cu(top));
        }
        if let Some(left) = scroll.left {
            frame.left = Some(left);
        }
        if let Some(shown) = frame.left.filter(|_| !self.format.soft_wrap) {
            let width = usize::from(self.format.viewport_width);
            let left =
                keep_column_visible(shown, self.cursor_column(), width, self.config.scrolloff);
            if left != shown {
                scroll.left = Some(left);
            }
        }
        if scroll.top.is_some() || scroll.left.is_some() {
            action.scroll = Some(scroll);
        }
    }

    fn cursor_column(&self) -> usize {
        let text = self.doc.slice(..);
        let cursor = self.primary_cursor();
        let line = text.line_to_char(text.char_to_line(cursor));
        helix_core::visual_offset_from_block(text, line, cursor, &self.format, &Default::default())
            .0
            .col
    }

    // Adapted from helix-view's ensure_cursor_in_view_center (MPL-2.0).
    fn center_hidden_cursor(&mut self) {
        let Some((top, height)) = self
            .frame
            .as_ref()
            .map(|frame| (frame.top, frame.window.height))
        else {
            return;
        };
        let cursor = self.primary_cursor();
        let view = self.view(height);
        let hidden = View {
            scrolloff: 0,
            ..view
        }
        .keep_visible(top, cursor)
            != top;
        if hidden {
            let top = view.row_start(cursor, -((view.height as isize - 1) / 2));
            self.scroll_to(top);
        }
    }

    fn scroll_to(&mut self, top: usize) {
        if let Some(frame) = &mut self.frame {
            frame.top = top;
        }
    }

    // Adapted from helix-term's page, scroll and align_view commands (MPL-2.0).
    fn view_key(&mut self, key: &str, count: usize, action: &mut Action) {
        if key == "m" {
            if !self.format.soft_wrap {
                let half = usize::from(self.format.viewport_width) / 2;
                action.scroll = Some(Scroll {
                    top: None,
                    left: Some(self.cursor_column().saturating_sub(half)),
                });
            }
            return;
        }
        let Some((top, height)) = self
            .frame
            .as_ref()
            .map(|frame| (frame.top, frame.window.height))
        else {
            return;
        };
        let view = self.view(height);
        let last_row = view.height - 1;
        let align = match key {
            "z" | "c" => Some(last_row / 2),
            "t" => Some(0),
            "b" => Some(last_row),
            _ => None,
        };
        if let Some(above) = align {
            let top = view.row_start(self.primary_cursor(), -(above as isize));
            self.scroll_to(top);
            return;
        }
        let half = view.height / 2;
        let (direction, rows, cursor_follows) = match key {
            "k" | "ArrowUp" => (Direction::Backward, count, false),
            "j" | "ArrowDown" => (Direction::Forward, count, false),
            "Ctrl-b" | "PageUp" => (Direction::Backward, view.height, false),
            "Ctrl-f" | "PageDown" => (Direction::Forward, view.height, false),
            "Ctrl-u" | "Backspace" => (Direction::Backward, half, true),
            "Ctrl-d" | "Space" => (Direction::Forward, half, true),
            _ => return,
        };
        let mut selection = self.selection.clone();
        let top = view.scroll(
            top,
            &mut selection,
            direction,
            rows,
            cursor_follows,
            self.mode == Mode::Select,
        );
        self.selection = selection;
        self.normalize();
        self.scroll_to(top);
    }

    // Adapted from helix-term's goto_window (MPL-2.0). The host measures its
    // visible rows, including wrapped rows and the current scroll position.
    fn goto_window(&mut self, key: &str, count: usize, action: &mut Action) {
        let Some(window) = self.frame.as_ref().map(|frame| &frame.window) else {
            return;
        };
        let last = window.rows.len() - 1;
        let text = self.doc.slice(..);
        if key == "w" {
            let Ok(first) = char_offset(&self.doc, window.rows[0]) else {
                return;
            };
            let alphabet = &self.config.jump_label_alphabet.0;
            let limit = alphabet.len().pow(2);
            let words = jump_words(text, self.selection.primary(), first, window.height, limit);
            if words.is_empty() {
                return;
            }
            let labels = words
                .iter()
                .enumerate()
                .map(|(i, word)| {
                    let at = self.doc.char_to_utf16_cu(word.from());
                    let label = [alphabet[i / alphabet.len()], alphabet[i % alphabet.len()]]
                        .into_iter()
                        .collect();
                    (at, JumpLabel { at, label })
                })
                .collect::<BTreeMap<_, _>>()
                .into_values()
                .collect();
            self.pending_key = Some(PendingKey::Jump { words, first: None });
            action.effect = Some(Effect::JumpLabels { labels });
            return;
        }
        let margin = self
            .config
            .scrolloff
            .min(window.height.saturating_sub(1) / 2);
        let inset = margin.saturating_add(count - 1);
        let row = match key {
            "t" => inset,
            "b" => last.saturating_sub(inset),
            _ => last / 2,
        }
        .max(margin)
        .min(last.saturating_sub(margin));
        if let Ok(pos) = char_offset(&self.doc, window.rows[row]) {
            let extend = self.mode == Mode::Select;
            self.selection = self
                .selection
                .clone()
                .transform(|range| range.put_cursor(text, pos, extend));
        }
    }

    fn jump_key(&mut self, key: &str, words: Vec<Range>, first: Option<usize>) {
        let alphabet = &self.config.jump_label_alphabet.0;
        let Some(index) =
            key_character(key).and_then(|ch| alphabet.iter().position(|&label| label == ch))
        else {
            return;
        };
        if let Some(first) = first {
            if let Some(&target) = words.get(first + index) {
                self.selection =
                    jump_selection(target, self.selection.primary(), self.mode == Mode::Select);
            }
        } else {
            let first = index * alphabet.len();
            if first <= words.len() {
                self.pending_key = Some(PendingKey::Jump {
                    words,
                    first: Some(first),
                });
            }
        }
    }

    fn goto_line(&mut self, line: usize, extend: bool) {
        let text = self.doc.slice(..);
        let mut last = text.len_lines() - 1;
        if text.line(last).len_chars() == 0 {
            last = last.saturating_sub(1);
        }
        let pos = text.line_to_char(line.min(last));
        self.selection = self
            .selection
            .clone()
            .transform(|range| range.put_cursor(text, pos, extend));
    }

    fn finish_find(&mut self, motion: CharacterMotion, key: &str, action: &mut Action) {
        if key == "Enter" {
            self.selection = motion.search_line_ending(self.doc.slice(..), &self.selection);
        } else if let Some(ch) = key_character(key) {
            self.apply_motion(RepeatableMotion::Find(motion, ch), 1, action);
        }
    }

    fn apply_motion(&mut self, motion: RepeatableMotion, repeats: usize, action: &mut Action) {
        self.last_motion = Some(motion);
        if let RepeatableMotion::Host { name, count } = motion {
            action.effect = Some(host_command(name, Some(count.saturating_mul(repeats))));
            return;
        }
        let text = self.doc.slice(..);
        let extend = self.mode == Mode::Select;
        for _ in 0..repeats {
            match motion.apply(
                text,
                &mut self.selection,
                extend,
                #[cfg(target_os = "wasi")]
                self.syntax.as_mut(),
            ) {
                Ok(true) => (),
                Ok(false) => break,
                Err(message) => {
                    action.message = Some(message.into());
                    break;
                }
            }
        }
    }

    // Adapted from helix-term's add_newline_impl (MPL-2.0).
    fn add_blank_lines(
        &mut self,
        direction: Direction,
        count: usize,
    ) -> Result<Vec<Edit>, &'static str> {
        let lines = repeat_text(self.line_ending.as_str(), count)
            .ok_or("Not enough memory to add blank lines")?;
        let lines = Tendril::from(lines);
        let text = self.doc.slice(..);
        let transaction = Transaction::change_by_selection(&self.doc, &self.selection, |range| {
            let (first, last) = range.line_range(text);
            let line = match direction {
                Direction::Backward => first,
                Direction::Forward => last + 1,
            };
            let pos = text.line_to_char(line);
            (pos, pos, Some(lines.clone()))
        });
        Ok(self.edit(transaction))
    }

    // Adapted from helix-term's replace (MPL-2.0).
    fn replace_character(&mut self, key: &str) -> Vec<Edit> {
        let mut utf8 = [0; 4];
        let replacement = if key == "Enter" {
            self.line_ending.as_str()
        } else if let Some(ch) = key_character(key) {
            ch.encode_utf8(&mut utf8)
        } else {
            return Vec::new();
        };
        let transaction = self
            .replacement_transaction(|text| Some(text.graphemes().map(|_| replacement).collect()));
        let changes = self.edit(transaction);
        self.normal_mode();
        changes
    }

    // Adapted from helix-term's switch_case_impl and case converters (MPL-2.0).
    fn change_case(&mut self, key: &str) -> Vec<Edit> {
        let transaction = self.replacement_transaction(|text| {
            let replacement: Tendril = match key {
                "`" => text.chunks().map(str::to_lowercase).collect(),
                "Alt-`" => text.chunks().map(str::to_uppercase).collect(),
                _ => {
                    let mut converted = String::new();
                    for ch in text.chars() {
                        if ch.is_lowercase() {
                            converted.extend(ch.to_uppercase());
                        } else if ch.is_uppercase() {
                            converted.extend(ch.to_lowercase());
                        } else {
                            converted.push(ch);
                        }
                    }
                    converted.into()
                }
            };
            Some(replacement)
        });
        let changes = self.edit(transaction);
        self.normal_mode();
        changes
    }

    fn replacement_transaction(
        &self,
        mut replacement: impl FnMut(RopeSlice) -> Option<Tendril>,
    ) -> Transaction {
        let text = self.doc.slice(..);
        Transaction::change_by_selection(&self.doc, &self.selection, |range| {
            let insert = (!range.is_empty())
                .then(|| replacement(range.slice(text)))
                .flatten();
            (range.from(), range.to(), insert)
        })
    }

    // Adapted from helix-term's replace_with_yanked_impl (MPL-2.0).
    fn replace_from_register(&mut self, values: &[String], count: usize) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        let Some(last) = values.last() else {
            return action;
        };
        let mut values = values.iter().chain(std::iter::repeat(last));
        let line_ending = self.line_ending.as_str();
        let transaction = self.replacement_transaction(|_| {
            let value = values
                .next()
                .unwrap()
                .replace("\r\n", "\n")
                .replace('\r', "\n");
            let value = if line_ending == "\n" {
                value
            } else {
                value.replace('\n', line_ending)
            };
            let repeated = if value.is_empty() {
                Some(value)
            } else {
                repeat_text(&value, count)
            };
            if repeated.is_none() {
                action.message = Some("Not enough memory to replace with the register".into());
            }
            repeated.map(Tendril::from)
        });
        if action.message.is_none() {
            action.changes = self.edit(transaction);
        }
        action
    }

    // Adapted from helix-term::commands::{indent, unindent} (MPL-2.0).
    fn change_indent(&mut self, increase: bool, count: usize, action: &mut Action) {
        let text = self.doc.slice(..);
        let lines = self
            .selection
            .line_ranges(text)
            .flat_map(|(first, last)| first..=last);
        let transaction = if increase {
            let Some(indentation) = repeat_text(self.indent_style.as_str(), count) else {
                action.message = Some("Not enough memory to indent the selection".into());
                return;
            };
            let indentation = Tendril::from(indentation);
            Transaction::change(
                &self.doc,
                lines.filter_map(|line| {
                    if text
                        .line(line)
                        .chunks()
                        .all(|chunk| chunk.trim().is_empty())
                    {
                        return None;
                    }
                    let start = text.line_to_char(line);
                    Some((start, start, Some(indentation.clone())))
                }),
            )
        } else {
            let tab_width = self.tab_width;
            let indent_width = self
                .indent_style
                .indent_width(tab_width)
                .saturating_mul(count);
            Transaction::change(
                &self.doc,
                lines.filter_map(|line| {
                    let mut width = 0;
                    let mut removed = 0;
                    for ch in text.line(line).chars() {
                        match ch {
                            ' ' => width += 1,
                            '\t' => width = (width / tab_width + 1) * tab_width,
                            _ => break,
                        }
                        removed += 1;
                        if width >= indent_width {
                            break;
                        }
                    }
                    let start = text.line_to_char(line);
                    (removed > 0).then_some((start, start + removed, None))
                }),
            )
        };
        action.changes = self.edit(transaction);
        self.mode = Mode::Normal;
    }

    // Adapted from helix-term's extend_line_below and line bounds commands (MPL-2.0).
    fn select_lines(&mut self, key: &str, count: usize) {
        let text = self.doc.slice(..);
        let line_start = |line: usize| text.line_to_char(line.min(text.len_lines()));
        self.selection = self.selection.clone().transform(|range| {
            let (first, last) = range.line_range(text);
            let mut start = line_start(first);
            let mut end = line_start(last + 1);
            match key {
                "x" => {
                    let complete = range.from() == start && range.to() == end;
                    let extra = if complete { count } else { count - 1 };
                    return Range::new(start, line_start((last + 1).saturating_add(extra)));
                }
                "Alt-x" => {
                    if first == last {
                        return range;
                    }
                    if start != range.from() {
                        start = line_start(first + 1);
                    }
                    if end != range.to() {
                        end = line_start(last);
                    }
                }
                _ => {}
            }
            Range::new(start, end).with_direction(range.direction())
        });
    }

    // Adapted from helix-term::commands::join_selections_impl (MPL-2.0).
    fn join_lines(&mut self, select_space: bool) -> Vec<Edit> {
        let text = self.doc.slice(..);
        let skip_indent =
            |pos| movement::skip_while(text, pos, |ch| matches!(ch, ' ' | '\t')).unwrap_or(pos);
        let comment = self
            .line_comment
            .as_deref()
            .filter(|token| !token.is_empty());
        let mut changes = Vec::new();
        for range in &self.selection {
            let (first, mut last) = range.line_range(text);
            if first == last {
                last = (last + 1).min(text.len_lines() - 1);
            }
            let mut in_comment = comment.is_some_and(|token| {
                text.slice(skip_indent(text.line_to_char(first))..)
                    .starts_with(token)
            });
            for line in first..last {
                let from = line_end_char_index(&text, line);
                let mut to = skip_indent(text.line_to_char(line + 1));
                if let Some(token) = comment.filter(|token| text.slice(to..).starts_with(token)) {
                    if in_comment {
                        to = skip_indent(to + token.chars().count());
                    }
                    in_comment = true;
                }
                let space = (to != line_end_char_index(&text, line + 1)).then(|| " ".into());
                changes.push((from, to, space));
            }
        }
        if changes.is_empty() {
            return Vec::new();
        }
        changes.sort_unstable_by_key(|(from, _, _)| *from);
        changes.dedup();

        let mut selection = None;
        if select_space {
            let mut removed = 0;
            let ranges: helix_core::SmallVec<_> = changes
                .iter()
                .filter_map(|(from, to, insert)| {
                    let point = from - removed;
                    removed += to - from;
                    insert.as_ref().map(|_| {
                        removed -= 1;
                        Range::point(point)
                    })
                })
                .collect();
            if !ranges.is_empty() {
                selection = Some(Selection::new(ranges, 0));
            }
        }
        let mut transaction = Transaction::change(&self.doc, changes.into_iter());
        if let Some(selection) = selection {
            transaction = transaction.with_selection(selection);
        }
        self.edit(transaction)
    }

    // Adapted from helix-term::commands::select_textobject and match_brackets (MPL-2.0).
    fn match_command(
        &mut self,
        prefix: MatchPrefix,
        key: &str,
        key_value: &str,
        action: &mut Action,
    ) {
        let text = self.doc.slice(..);
        #[cfg(target_os = "wasi")]
        let syntax = self.syntax.as_ref().map(crate::syntax::SyntaxSession::tree);
        match prefix {
            MatchPrefix::Start => {
                let count = self.count.take().unwrap_or(1);
                match key {
                    "i" => {
                        self.pending_key = Some(PendingKey::Match(MatchPrefix::Object(
                            TextObject::Inside,
                            count,
                        )))
                    }
                    "a" => {
                        self.pending_key = Some(PendingKey::Match(MatchPrefix::Object(
                            TextObject::Around,
                            count,
                        )))
                    }
                    "s" => self.pending_key = Some(PendingKey::Match(MatchPrefix::AddSurround)),
                    "r" | "d" => {
                        self.pending_key = Some(PendingKey::Match(MatchPrefix::FindSurround {
                            count,
                            replace: key == "r",
                        }));
                    }
                    "m" => {
                        let extend = self.mode == Mode::Select;
                        self.selection = self.selection.clone().transform(|range| {
                            let pos = range.cursor(text);
                            #[cfg(target_os = "wasi")]
                            let matched = match syntax {
                                Some(syntax) => {
                                    helix_core::match_brackets::find_matching_bracket_fuzzy(
                                        syntax, text, pos,
                                    )
                                }
                                None => {
                                    helix_core::match_brackets::find_matching_bracket_plaintext(
                                        text, pos,
                                    )
                                }
                            };
                            #[cfg(not(target_os = "wasi"))]
                            let matched =
                                helix_core::match_brackets::find_matching_bracket_plaintext(
                                    text, pos,
                                );
                            matched.map_or(range, |pos| range.put_cursor(text, pos, extend))
                        });
                    }
                    _ => action.handled = false,
                }
            }
            MatchPrefix::AddSurround => action.changes = self.add_surround(key_value),
            MatchPrefix::FindSurround { count, replace } => {
                self.find_surround(key_value, count, replace, action);
            }
            MatchPrefix::ReplaceSurround {
                original,
                positions,
            } => {
                self.selection = original;
                if let Some(ch) = surround_character(key_value) {
                    action.changes = self.replace_surround(positions, ch);
                }
            }
            MatchPrefix::Object(kind, count) => {
                let Some(character) = key.chars().next().filter(|_| key.chars().count() == 1)
                else {
                    return;
                };
                if let Some(_object_name) = syntax_object_name(character) {
                    #[cfg(target_os = "wasi")]
                    if let Some(syntax) = &self.syntax {
                        self.selection = self.selection.clone().transform(|range| {
                            syntax.text_object(text, range, kind, _object_name, count)
                        });
                        self.normalize();
                        return;
                    }
                    action.message =
                        Some("This text object requires a Helix Tree-sitter grammar".into());
                    return;
                }
                self.selection = self.selection.clone().transform(|range| match character {
                    'w' | 'W' => {
                        textobject::textobject_word(text, range, kind, count, character == 'W')
                    }
                    'p' => textobject::textobject_paragraph(text, range, kind, count),
                    #[cfg(target_os = "wasi")]
                    'm' => textobject::textobject_pair_surround_closest(
                        syntax, text, range, kind, count,
                    ),
                    #[cfg(not(target_os = "wasi"))]
                    'm' => {
                        textobject::textobject_pair_surround_closest(None, text, range, kind, count)
                    }
                    #[cfg(target_os = "wasi")]
                    ch if !ch.is_ascii_alphanumeric() => {
                        textobject::textobject_pair_surround(syntax, text, range, kind, ch, count)
                    }
                    #[cfg(not(target_os = "wasi"))]
                    ch if !ch.is_ascii_alphanumeric() => {
                        textobject::textobject_pair_surround(None, text, range, kind, ch, count)
                    }
                    _ => range,
                });
            }
        }
        self.normalize();
    }

    // Adapted from helix-term's surround_add (MPL-2.0).
    fn add_surround(&mut self, key: &str) -> Vec<Edit> {
        let (open, close): (Tendril, Tendril) = if key == "Enter" {
            let ending = self.line_ending.as_str();
            (ending.into(), ending.into())
        } else if let Some(ch) = surround_character(key) {
            let (open, close) = helix_core::match_brackets::get_pair(ch);
            (open.to_string().into(), close.to_string().into())
        } else {
            return Vec::new();
        };
        let width = open.chars().count() + close.chars().count();
        let mut changes = Vec::with_capacity(self.selection.len() * 2);
        let mut ranges = SmallVec::with_capacity(self.selection.len());
        for (index, range) in self.selection.iter().enumerate() {
            changes.push((range.from(), range.from(), Some(open.clone())));
            changes.push((range.to(), range.to(), Some(close.clone())));
            let offset = index * width;
            ranges.push(
                Range::new(range.from() + offset, range.to() + offset + width)
                    .with_direction(range.direction()),
            );
        }
        let transaction = Transaction::change(&self.doc, changes.into_iter())
            .with_selection(Selection::new(ranges, self.selection.primary_index()));
        let changes = self.edit(transaction);
        self.normal_mode();
        changes
    }

    // Adapted from helix-term's surround_replace and surround_delete (MPL-2.0).
    fn find_surround(&mut self, key: &str, count: usize, replace: bool, action: &mut Action) {
        let Some(ch) = surround_character(key) else {
            return;
        };
        #[cfg(target_os = "wasi")]
        let syntax = self.syntax.as_ref().map(crate::syntax::SyntaxSession::tree);
        #[cfg(not(target_os = "wasi"))]
        let syntax = None;
        let mut positions = match surround::get_surround_pos(
            syntax,
            self.doc.slice(..),
            &self.selection,
            (ch != 'm').then_some(ch),
            count,
        ) {
            Ok(positions) => positions,
            Err(error) => {
                action.message = Some(error.to_string());
                return;
            }
        };
        if replace {
            let ranges = positions.iter().copied().map(Range::point).collect();
            let preview = Selection::new(ranges, self.selection.primary_index() * 2);
            let original = std::mem::replace(&mut self.selection, preview);
            self.pending_key = Some(PendingKey::Match(MatchPrefix::ReplaceSurround {
                original,
                positions,
            }));
        } else {
            positions.sort_unstable();
            let transaction = Transaction::change(
                &self.doc,
                positions.into_iter().map(|pos| (pos, pos + 1, None)),
            );
            action.changes = self.edit(transaction);
            self.normal_mode();
        }
    }

    fn replace_surround(&mut self, positions: Vec<usize>, ch: char) -> Vec<Edit> {
        let (open, close) = helix_core::match_brackets::get_pair(ch);
        let mut replacements: Vec<_> = positions
            .chunks_exact(2)
            .flat_map(|pair| [(pair[0], open), (pair[1], close)])
            .collect();
        replacements.sort_unstable();
        let transaction = Transaction::change(
            &self.doc,
            replacements
                .into_iter()
                .map(|(pos, ch)| (pos, pos + 1, Some(ch.to_string().into()))),
        );
        let changes = self.edit(transaction);
        self.normal_mode();
        changes
    }

    // The native regex prompt replays each preview from the original selection.
    fn prompt(&mut self, phase: PromptPhase, query: String) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        let Some(prompt) = self.pending_prompt.take() else {
            return action;
        };
        if prompt.kind.is_deferred() && !matches!(phase, PromptPhase::Submit) {
            if matches!(phase, PromptPhase::Update) {
                self.pending_prompt = Some(prompt);
            }
            return action;
        }
        // Submitting an empty prompt repeats the newest entry in its register.
        let query = if matches!(phase, PromptPhase::Submit) && query.is_empty() {
            self.registers
                .get(&prompt.register)
                .and_then(|values| values.first())
                .cloned()
                .unwrap_or_default()
        } else {
            query
        };
        if prompt.kind.is_deferred() {
            if !query.is_empty() {
                self.record_entry(&prompt.register, &query);
                action.registers_changed = true;
                action.effect = Some(if prompt.kind.is_shell() {
                    self.run_shell(prompt.kind, query)
                } else {
                    Effect::Command {
                        name: "global_search",
                        count: 1,
                        args: vec![query],
                    }
                });
            }
            return action;
        }
        let regex = self.config.search.regex(&query);
        let cancelled = matches!(phase, PromptPhase::Cancel);
        // An emptied prompt keeps showing its last preview, as in hx.
        if cancelled || !query.is_empty() {
            self.selection = prompt.selection.clone();
        }
        if (cancelled || regex.is_none())
            && let Some(top) = prompt.top
        {
            self.scroll_to(top);
        }
        if !cancelled && !query.is_empty() {
            if let Some(regex) = regex {
                if matches!(phase, PromptPhase::Submit) {
                    self.jumps.push(self.selection.clone());
                }
                match prompt.kind {
                    PromptKind::Search | PromptKind::BackwardSearch => {
                        // Only `n` and `N` tell how the search went.
                        let _ = self.find_match(
                            &regex,
                            matches!(prompt.kind, PromptKind::BackwardSearch),
                            self.mode == Mode::Select,
                        );
                    }
                    PromptKind::SelectionSearch => {
                        if let Some(selection) = helix_core::selection::select_on_matches(
                            self.doc.slice(..),
                            &self.selection,
                            &regex,
                        ) {
                            self.selection = selection;
                        } else {
                            action.message = Some("nothing selected".into());
                        }
                    }
                    PromptKind::SplitSelection => {
                        self.selection = helix_core::selection::split_on_matches(
                            self.doc.slice(..),
                            &self.selection,
                            &regex,
                        );
                    }
                    PromptKind::KeepSelections | PromptKind::RemoveSelections => {
                        if let Some(selection) = helix_core::selection::keep_or_remove_matches(
                            self.doc.slice(..),
                            &self.selection,
                            &regex,
                            matches!(prompt.kind, PromptKind::RemoveSelections),
                        ) {
                            self.selection = selection;
                        } else {
                            action.message = Some("no selections remaining".into());
                        }
                    }
                    _ => unreachable!("deferred prompts have no preview"),
                }
                if matches!(phase, PromptPhase::Submit) {
                    self.record_entry(&prompt.register, &query);
                    action.registers_changed = true;
                }
            } else if matches!(phase, PromptPhase::Submit) {
                action.message = Some("Invalid regex".into());
            }
        }
        if matches!(phase, PromptPhase::Update) {
            self.pending_prompt = Some(prompt);
        }
        self.normalize();
        action
    }

    /// Returns whether the search went past an end of the document.
    // Adapted from helix-term::commands::search_impl (MPL-2.0).
    fn find_match(
        &mut self,
        regex: &rope::Regex,
        backwards: bool,
        extend: bool,
    ) -> Result<bool, &'static str> {
        let text = self.doc.slice(..);
        let primary = self.selection.primary();
        let start = text.char_to_byte(if backwards {
            graphemes::ensure_grapheme_boundary_prev(text, primary.from())
        } else {
            graphemes::ensure_grapheme_boundary_next(text, primary.to())
        });
        let mut found = if backwards {
            regex.find_iter(text.regex_input_at_bytes(..start)).last()
        } else {
            regex.find(text.regex_input_at_bytes(start..))
        };
        let wrapped = found.is_none();
        if wrapped && self.config.search.wrap_around {
            found = if backwards {
                regex.find_iter(text.regex_input_at_bytes(start..)).last()
            } else {
                regex.find(text.regex_input())
            };
        }
        let found = found.ok_or("No more matches")?;
        if found.end() == 0 {
            // An empty match at the start selects nothing.
            return Ok(wrapped);
        }
        let range = Range::new(
            text.byte_to_char(found.start()),
            text.byte_to_char(found.end()),
        )
        .with_direction(primary.direction());
        self.selection = if extend {
            self.selection.clone().push(range)
        } else {
            self.selection
                .clone()
                .replace(self.selection.primary_index(), range)
        };
        self.normalize();
        self.center_hidden_cursor();
        Ok(wrapped)
    }

    // Search history keeps its newest entry first, as hx reads it.
    fn push_register(&mut self, register: &str, value: String) {
        self.registers
            .entry(register.into())
            .or_default()
            .insert(0, value);
    }

    /// Adds to the history of a prompt, which does not store an entry twice in a row.
    fn record_entry(&mut self, register: &str, entry: &str) {
        let last = self.registers.get(register).and_then(|saved| saved.first());
        if last.is_none_or(|last| last != entry) {
            self.push_register(register, entry.into());
        }
    }

    fn run_shell(&mut self, kind: PromptKind, command: String) -> Effect {
        let inputs = match kind {
            // Every selection gets the same output.
            PromptKind::InsertOutput | PromptKind::AppendOutput => vec![None],
            _ => self
                .selection
                .fragments(self.doc.slice(..))
                .map(|text| Some(text.into_owned()))
                .collect(),
        };
        Effect::Shell {
            token: self.expect_reply(PendingReply::Shell(kind)),
            command,
            inputs,
            keep_going: matches!(kind, PromptKind::KeepPipe),
        }
    }

    // Adapted from helix-term::commands::{shell, shell_keep_pipe} (MPL-2.0).
    fn use_shell_output(
        &mut self,
        kind: PromptKind,
        outputs: Vec<Option<String>>,
    ) -> Result<Action, &'static str> {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        let shared = matches!(kind, PromptKind::InsertOutput | PromptKind::AppendOutput);
        if outputs.len() != if shared { 1 } else { self.selection.len() } {
            return Err("Unexpected number of shell outputs");
        }
        let primary = self.selection.primary_index();
        if matches!(kind, PromptKind::KeepPipe) {
            let succeeded = |index: &usize| outputs[*index].is_some();
            let kept: Vec<_> = (0..outputs.len()).filter(succeeded).collect();
            if kept.is_empty() {
                action.message = Some("No selections remaining".into());
                return Ok(action);
            }
            let index = kept.iter().position(|index| *index >= primary);
            let ranges = kept.iter().map(|&index| self.selection.ranges()[index]);
            self.selection =
                Selection::new(ranges.collect(), index.unwrap_or_else(|| kept.len() - 1));
            return Ok(action);
        }
        let outputs: Vec<_> = outputs
            .into_iter()
            .collect::<Option<_>>()
            .ok_or("Shell command failed")?;
        if matches!(kind, PromptKind::PipeTo) {
            return Ok(action);
        }
        let text = self.doc.slice(..);
        let mut outputs = outputs
            .iter()
            .zip(&self.selection)
            .map(|(output, range): (&String, _)| {
                // Only a selection that ends its line keeps the last line ending.
                if range.slice(text).ends_with("\n") {
                    output
                } else {
                    output
                        .strip_suffix("\r\n")
                        .or_else(|| output.strip_suffix('\n'))
                        .unwrap_or(output)
                }
            })
            .cycle();
        let mut changes = Vec::with_capacity(self.selection.len());
        let mut ranges = SmallVec::with_capacity(self.selection.len());
        let (mut added, mut removed) = (0, 0);
        for range in &self.selection {
            let output = outputs.next().unwrap_or_default();
            let (from, to) = match kind {
                PromptKind::InsertOutput => (range.from(), range.from()),
                PromptKind::AppendOutput => (range.to(), range.to()),
                _ => (range.from(), range.to()),
            };
            let start = from + added - removed;
            let len = output.chars().count();
            ranges.push(Range::new(start, start + len).with_direction(range.direction()));
            changes.push((from, to, Some(output.into())));
            added += len;
            removed += to - from;
        }
        let transaction = Transaction::change(&self.doc, changes.into_iter())
            .with_selection(Selection::new(ranges, primary));
        action.changes = self.edit(transaction);
        Ok(action)
    }

    fn yank(&mut self, register: String) -> Option<Effect> {
        if register == "_" {
            return None;
        }
        let values: Vec<_> = self
            .selection
            .fragments(self.doc.slice(..))
            .map(|value| value.into_owned())
            .collect();
        let effect = matches!(register.as_str(), "+" | "*").then(|| Effect::WriteClipboard {
            text: values.join("\n"),
        });
        self.registers.insert(register, values);
        effect
    }

    fn yank_message(&self, register: &str) -> String {
        let count = self.selection.len();
        let plural = if count == 1 { "" } else { "s" };
        format!("yanked {count} selection{plural} to register {register}")
    }

    fn paste_yanked(&mut self, register: String, at: PasteAt, count: usize) -> Action {
        let mode = self.mode;
        self.normal_mode();
        self.paste_register(register, at, count, mode)
    }

    fn paste_register(
        &mut self,
        register: String,
        at: PasteAt,
        count: usize,
        mode: Mode,
    ) -> Action {
        if matches!(register.as_str(), "+" | "*") {
            let edit = ClipboardEdit::Paste { at, mode };
            return self.read_clipboard(register, edit, count);
        }
        let values = self.read_register(&register);
        self.paste(&values, at, count, mode)
    }

    // Adapted from helix-view::register::Registers::read (MPL-2.0).
    fn read_register(&self, register: &str) -> Vec<String> {
        match register {
            "_" => Vec::new(),
            "#" => (1..=self.selection.len()).map(|i| i.to_string()).collect(),
            "." => self
                .selection
                .fragments(self.doc.slice(..))
                .map(|text| text.into_owned())
                .collect(),
            _ => self.registers.get(register).cloned().unwrap_or_default(),
        }
    }

    fn replace_with_yanked(&mut self, register: String, count: usize) -> Action {
        self.normal_mode();
        if matches!(register.as_str(), "+" | "*") {
            return self.read_clipboard(register, ClipboardEdit::Replace, count);
        }
        let values = self.read_register(&register);
        self.replace_from_register(&values, count)
    }

    // Adapted from helix-term's space keymap and clipboard commands (MPL-2.0).
    fn space_key(&mut self, key: &str) -> Action {
        let count_prefix = self.count.take();
        let count = count_prefix.unwrap_or(1);
        let register = self.register.take();
        let clipboard = || "+".to_owned();
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        match key {
            "y" => {
                action.message = Some(self.yank_message("+"));
                action.registers_changed = true;
                action.effect = self.yank(clipboard());
                self.normal_mode();
            }
            "Y" => {
                let range = self.selection.primary();
                let text = range.fragment(self.doc.slice(..)).into_owned();
                self.registers.insert(clipboard(), vec![text.clone()]);
                action.message = Some("yanked primary selection to register +".into());
                action.registers_changed = true;
                action.effect = Some(Effect::WriteClipboard { text });
                self.normal_mode();
            }
            "p" => return self.paste_yanked(clipboard(), PasteAt::After, count),
            "P" => return self.paste_yanked(clipboard(), PasteAt::Before, count),
            "R" => return self.replace_with_yanked(clipboard(), count),
            "c" | "C" | "Alt-c" => action.changes = self.toggle_comments(key),
            "/" => {
                let register = register.unwrap_or_else(|| "/".into());
                let kind = PromptKind::GlobalSearch;
                self.last_search_register = register.clone();
                let history = self.read_register(&register);
                self.pending_prompt = Some(PendingPrompt {
                    kind,
                    selection: self.selection.clone(),
                    top: None,
                    register,
                });
                action.effect = Some(Effect::Prompt { kind, history });
            }
            "w" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Window);
            }
            "G" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Debug);
            }
            _ => {
                action.effect =
                    space_host_command(key).map(|name| host_command(name, count_prefix));
            }
        }
        action
    }

    // Adapted from helix-term::commands::{toggle_comments, toggle_line_comments,
    // toggle_block_comments} (MPL-2.0).
    fn toggle_comments(&mut self, key: &str) -> Vec<Edit> {
        let (doc, selection) = (&self.doc, &self.selection);
        let line = self.line_comment.as_deref();
        let default_tokens = [BlockCommentToken::default()];
        let has_block = self.block_comments.is_some();
        let block = self.block_comments.as_deref().unwrap_or(&default_tokens);
        let text = doc.slice(..);
        let lines = || comment::split_lines_of_selection(text, selection);
        let transaction = match key {
            "Alt-c" if line.is_none() && has_block => {
                comment::toggle_block_comments(doc, &lines(), block)
            }
            "C" if line.is_none() || has_block => {
                comment::toggle_block_comments(doc, selection, block)
            }
            "c" if line.is_none() || has_block => {
                let lines = lines();
                let (lines_commented, line_changes) =
                    comment::find_block_comments(block, text, &lines);
                let (commented, changes) = comment::find_block_comments(block, text, selection);
                if lines_commented || (!commented && line.is_none() && has_block) {
                    comment::create_block_comment_transaction(
                        doc,
                        &lines,
                        lines_commented,
                        line_changes,
                    )
                    .0
                } else if commented {
                    comment::create_block_comment_transaction(doc, selection, commented, changes).0
                } else {
                    comment::toggle_line_comments(doc, selection, line)
                }
            }
            _ => comment::toggle_line_comments(doc, selection, line),
        };
        let changes = self.edit(transaction);
        self.normal_mode();
        changes
    }

    fn read_clipboard(&mut self, register: String, edit: ClipboardEdit, count: usize) -> Action {
        let token = self.expect_reply(PendingReply::Clipboard {
            register,
            count,
            edit,
        });
        Action {
            handled: true,
            effect: Some(Effect::ReadClipboard { token }),
            ..Action::default()
        }
    }

    fn expect_reply(&mut self, reply: PendingReply) -> u32 {
        self.last_token = self.last_token.wrapping_add(1);
        self.pending_reply = Some((self.last_token, reply));
        self.last_token
    }

    fn take_reply(&mut self, token: u32) -> Option<PendingReply> {
        let reply = self
            .pending_reply
            .take_if(|(expected, _)| *expected == token);
        reply.map(|(_, reply)| reply)
    }

    // Adapted from helix-term::commands::paste_bracketed_value (MPL-2.0).
    fn paste_text(&mut self, text: String) -> Action {
        let count = self.count.take().unwrap_or(1);
        let mode = self.mode;
        let at = if mode == Mode::Normal {
            PasteAt::Before
        } else {
            PasteAt::Cursor
        };
        self.commit_history();
        self.awaiting_insertion = false;
        let action = self.paste(&[text], at, count, mode);
        self.commit_history();
        if mode == Mode::Select {
            self.mode = Mode::Normal;
        }
        action
    }

    // Adapted from helix-term::commands::paste_impl (MPL-2.0).
    fn paste(&mut self, values: &[String], at: PasteAt, count: usize, mode: Mode) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        let Some(last) = values.last() else {
            return action;
        };
        // A paste in Insert mode is its own undo step.
        if mode == Mode::Insert {
            self.commit_history();
        }
        let linewise = values.iter().any(|value| value.ends_with(['\n', '\r']));
        let mut values = values.iter().chain(std::iter::repeat(last));
        let mut offset = 0;
        let mut ranges = Vec::new();
        let mut transaction =
            Transaction::change_by_selection(&self.doc, &self.selection, |range| {
                let pos = match (at, linewise) {
                    (PasteAt::Before, true) => {
                        self.doc.line_to_char(self.doc.char_to_line(range.from()))
                    }
                    (PasteAt::After, true) => {
                        let line = range.line_range(self.doc.slice(..)).1;
                        self.doc.line_to_char((line + 1).min(self.doc.len_lines()))
                    }
                    (PasteAt::Before, false) => range.from(),
                    (PasteAt::After, false) => range.to(),
                    (PasteAt::Cursor, _) => range.cursor(self.doc.slice(..)),
                };
                let value = values
                    .next()
                    .unwrap()
                    .replace("\r\n", "\n")
                    .replace('\r', "\n");
                let mut repeated = String::new();
                if !value
                    .len()
                    .checked_mul(count)
                    .is_some_and(|bytes| repeated.try_reserve_exact(bytes).is_ok())
                {
                    action.message = Some("Not enough memory to paste the register".into());
                    return (pos, pos, None);
                }
                if !value.is_empty() {
                    for _ in 0..count {
                        repeated.push_str(&value);
                    }
                }
                let len = repeated.chars().count();
                ranges.push(
                    Range::new(pos + offset, pos + offset + len).with_direction(range.direction()),
                );
                offset += len;
                (pos, pos, Some(repeated.into()))
            });
        if action.message.is_some() {
            return action;
        }
        if mode == Mode::Normal {
            transaction = transaction.with_selection(Selection::new(
                ranges.into_iter().collect(),
                self.selection.primary_index(),
            ));
        }
        action.changes = self.edit(transaction);
        if mode == Mode::Insert {
            self.commit_history();
        }
        action
    }
}

fn char_offset(doc: &Rope, offset: usize) -> Result<usize, &'static str> {
    if offset > doc.len_utf16_cu() {
        return Err("Helix position is outside the document");
    }
    let pos = doc.utf16_cu_to_char(offset);
    if doc.char_to_utf16_cu(pos) != offset {
        return Err("Helix position splits a surrogate pair");
    }
    Ok(pos)
}

fn decode_selection(doc: &Rope, selection: Selections) -> Result<Selection, &'static str> {
    if selection.main_index >= selection.selections.len() {
        return Err("Invalid primary selection");
    }
    let ranges = selection
        .selections
        .into_iter()
        .map(|range| {
            Ok::<_, &'static str>(Range::new(
                char_offset(doc, range.anchor)?,
                char_offset(doc, range.head)?,
            ))
        })
        .collect::<Result<_, _>>()?;
    Ok(Selection::new(ranges, selection.main_index))
}

fn decode_edits(doc: &Rope, edits: Vec<Edit>) -> Result<Vec<helix_core::Change>, &'static str> {
    let mut end = 0;
    edits
        .into_iter()
        .map(|edit| {
            if edit.from < end || edit.from > edit.to {
                return Err("Invalid or overlapping Helix edit");
            }
            end = edit.to;
            Ok((
                char_offset(doc, edit.from)?,
                char_offset(doc, edit.to)?,
                Some(edit.insert.into()),
            ))
        })
        .collect()
}

fn host_command(name: &'static str, count: Option<usize>) -> Effect {
    Effect::Command {
        name,
        count: count.unwrap_or(1),
        args: Vec::new(),
    }
}

// The key tables below follow helix-term::keymap::default (MPL-2.0).
fn space_host_command(key: &str) -> Option<&'static str> {
    Some(match key {
        "f" => "file_picker",
        "F" => "file_picker_in_current_directory",
        "e" => "file_explorer",
        "E" => "file_explorer_in_current_buffer_directory",
        "b" => "buffer_picker",
        "j" => "jumplist_picker",
        "s" => "symbol_picker",
        "S" => "workspace_symbol_picker",
        "d" => "diagnostics_picker",
        "D" => "workspace_diagnostics_picker",
        "g" => "changed_file_picker",
        "a" => "code_action",
        "'" => "last_picker",
        "k" => "hover",
        "r" => "rename_symbol",
        "h" => "select_references_to_symbol_under_cursor",
        "?" => "command_palette",
        _ => return None,
    })
}

fn goto_host_command(key: &str) -> Option<&'static str> {
    Some(match key {
        "f" => "goto_file",
        "d" => "goto_definition",
        "D" => "goto_declaration",
        "y" => "goto_type_definition",
        "r" => "goto_reference",
        "i" => "goto_implementation",
        "a" => "goto_last_accessed_file",
        "m" => "goto_last_modified_file",
        "n" => "goto_next_buffer",
        "p" => "goto_previous_buffer",
        _ => return None,
    })
}

fn window_command(key: &str) -> Option<&'static str> {
    Some(match key {
        "w" | "Ctrl-w" => "rotate_view",
        "s" | "Ctrl-s" => "hsplit",
        "v" | "Ctrl-v" => "vsplit",
        "t" | "Ctrl-t" => "transpose_view",
        "f" => "goto_file_hsplit",
        "F" => "goto_file_vsplit",
        "q" | "Ctrl-q" => "wclose",
        "o" | "Ctrl-o" => "wonly",
        "h" | "Ctrl-h" | "ArrowLeft" => "jump_view_left",
        "j" | "Ctrl-j" | "ArrowDown" => "jump_view_down",
        "k" | "Ctrl-k" | "ArrowUp" => "jump_view_up",
        "l" | "Ctrl-l" | "ArrowRight" => "jump_view_right",
        "H" => "swap_view_left",
        "J" => "swap_view_down",
        "K" => "swap_view_up",
        "L" => "swap_view_right",
        _ => return None,
    })
}

fn new_split_command(key: &str) -> Option<&'static str> {
    match key {
        "s" | "Ctrl-s" => Some("hsplit_new"),
        "v" | "Ctrl-v" => Some("vsplit_new"),
        _ => None,
    }
}

fn debug_command(key: &str, switching: bool) -> Option<&'static str> {
    Some(match (key, switching) {
        ("t", true) => "dap_switch_thread",
        ("f", true) => "dap_switch_stack_frame",
        ("l", false) => "dap_launch",
        ("r", false) => "dap_restart",
        ("b", false) => "dap_toggle_breakpoint",
        ("c", false) => "dap_continue",
        ("h", false) => "dap_pause",
        ("i", false) => "dap_step_in",
        ("o", false) => "dap_step_out",
        ("n", false) => "dap_next",
        ("v", false) => "dap_variables",
        ("t", false) => "dap_terminate",
        ("Ctrl-c", false) => "dap_edit_condition",
        ("Ctrl-l", false) => "dap_edit_log",
        ("e", false) => "dap_enable_exceptions",
        ("E", false) => "dap_disable_exceptions",
        _ => return None,
    })
}

fn is_view_key(key: &str) -> bool {
    matches!(
        key,
        "z" | "c"
            | "t"
            | "b"
            | "m"
            | "k"
            | "j"
            | "ArrowUp"
            | "ArrowDown"
            | "Ctrl-b"
            | "PageUp"
            | "Ctrl-f"
            | "PageDown"
            | "Ctrl-u"
            | "Backspace"
            | "Ctrl-d"
            | "Space"
    )
}

fn encode_edits(doc: &Rope, transaction: &Transaction) -> Vec<Edit> {
    transaction
        .changes_iter()
        .map(|(from, to, insert)| Edit {
            from: doc.char_to_utf16_cu(from),
            to: doc.char_to_utf16_cu(to),
            insert: insert.unwrap_or_default().to_string(),
        })
        .collect()
}

fn repeat_text(text: &str, count: usize) -> Option<String> {
    let mut repeated = String::new();
    repeated
        .try_reserve_exact(text.len().checked_mul(count)?)
        .ok()?;
    for _ in 0..count {
        repeated.push_str(text);
    }
    Some(repeated)
}

// Adapted from helix-term's selection_is_linewise (MPL-2.0).
fn selects_whole_lines(doc: &Rope, selection: &Selection) -> bool {
    let text = doc.slice(..);
    selection.iter().all(|range| {
        let (first, last) = range.line_range(text);
        range.slice(text).len_lines() >= 2
            && text.line_to_char(first) == range.from()
            && text.line_to_char((last + 1).min(text.len_lines())) == range.to()
    })
}

// Adapted from the horizontal part of offset_coords_to_in_view_center (MPL-2.0).
fn keep_column_visible(left: usize, column: usize, width: usize, scrolloff: usize) -> usize {
    let last = (left + width.saturating_sub(1)).saturating_sub(scrolloff.min(width / 2));
    let margin = scrolloff.min(width.saturating_sub(1) / 2);
    if column > last {
        left + column - last
    } else if column < left + margin {
        column.saturating_sub(margin)
    } else {
        left
    }
}

fn text_format(viewport: Option<Viewport>, wrap_width: Option<usize>) -> TextFormat {
    let mut format = TextFormat::default();
    if let Some(viewport) = viewport {
        let capped = wrap_width
            .and_then(|width| u16::try_from(width).ok())
            .filter(|&width| viewport.wrap && width < viewport.columns);
        let columns = capped.unwrap_or(viewport.columns).max(4);
        format.soft_wrap = viewport.wrap && columns > 10;
        format.viewport_width = columns;
        format.tab_width = viewport.tab_width.max(1);
        format.max_wrap = 20.min(columns / 4);
        format.max_indent_retain = 40.min(columns * 2 / 5);
        format.wrap_indicator = "↪ ".into();
        format.soft_wrap_at_text_width = capped.is_some();
    }
    format
}

// Adapted from helix-term's kill_to_line_start (MPL-2.0).
fn kill_line_start(text: RopeSlice, range: &Range) -> usize {
    let line = range.cursor_line(text);
    let start = text.line_to_char(line);
    let cursor = range.cursor(text);
    if cursor == start && line != 0 {
        return line_end_char_index(&text, line - 1);
    }
    text.line(line)
        .first_non_whitespace_char()
        .map(|indent| start + indent)
        .filter(|&indent| indent < cursor)
        .unwrap_or(start)
}

fn unmodified_key(mut key: &str) -> &str {
    for modifier in ["Ctrl-", "Alt-", "Meta-", "Shift-"] {
        key = key.strip_prefix(modifier).unwrap_or(key);
    }
    key
}

fn key_character(key: &str) -> Option<char> {
    match key {
        "Tab" => Some('\t'),
        "Space" => Some(' '),
        _ => {
            let mut chars = key.chars();
            chars.next().filter(|_| chars.next().is_none())
        }
    }
}

fn register_name(key: &str) -> Option<String> {
    surround_character(key).map(String::from)
}

fn surround_character(key: &str) -> Option<char> {
    key_character(key).filter(|ch| *ch != '\t')
}

fn syntax_object_name(ch: char) -> Option<&'static str> {
    match ch {
        'f' => Some("function"),
        'a' => Some("parameter"),
        't' => Some("class"),
        'c' => Some("comment"),
        'e' => Some("entry"),
        'T' => Some("test"),
        _ => None,
    }
}
