use std::collections::BTreeMap;

use helix_core::{
    LineEnding, NATIVE_LINE_ENDING, Operation, Range, Rope, RopeSlice, Selection, SmallVec,
    Tendril, Transaction,
    auto_pairs::DEFAULT_PAIRS,
    chars::char_is_whitespace,
    comment, graphemes,
    history::{History, State, UndoKind},
    indent::{IndentStyle, auto_detect_indent_style, indent_level_for_line},
    line_ending::{auto_detect_line_ending, line_end_char_index, str_is_line_ending},
    movement::{self, Direction, Movement},
    surround,
    textobject::{self, TextObject},
    unicode::segmentation::UnicodeSegmentation,
};
use helix_stdx::rope::{self, RopeSliceExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::navigation::{
    CharacterMotion, JUMP_ALPHABET, RepeatableMotion, SyntaxSelectionMotion, jump_selection,
    jump_words,
};
use crate::selection::{
    ContentRotation, align_selections, copy_selection_on_line, increment_selections,
    rotate_selection_contents, search_pattern, trim_selections,
};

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
    language: Option<String>,
    scrolloff: Option<usize>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Request {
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
        #[serde(flatten)]
        selection: Selections,
    },
    Key {
        key: String,
        viewport: Option<Viewport>,
        window: Option<Window>,
    },
    Prompt {
        phase: PromptPhase,
        text: String,
    },
    Clipboard {
        token: u32,
        text: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Effect {
    ReadClipboard { token: u32 },
    WriteClipboard { text: String },
    Prompt { kind: PromptKind },
    JumpLabels { labels: Vec<JumpLabel> },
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
    message: Option<String>,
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
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptPhase {
    Update,
    Submit,
    Cancel,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewport {
    columns: u16,
    tab_width: u16,
    wrap: bool,
    wrap_at_text_width: bool,
}

#[derive(Deserialize)]
pub struct Window {
    height: usize,
    rows: Vec<usize>,
}

struct PendingPrompt {
    kind: PromptKind,
    selection: Selection,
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

enum ClipboardEdit {
    Paste { after: bool, mode: Mode },
    Replace,
}

struct PendingClipboard {
    token: u32,
    count: usize,
    edit: ClipboardEdit,
}

pub struct Session {
    doc: Rope,
    selection: Selection,
    mode: Mode,
    count: Option<usize>,
    awaiting_register: bool,
    register: Option<String>,
    default_register: String,
    registers: Registers,
    history: History,
    pending_history: Option<(State, Transaction)>,
    appending: bool,
    next_clipboard: u32,
    pending_clipboard: Option<PendingClipboard>,
    pending_prompt: Option<PendingPrompt>,
    pending_key: Option<PendingKey>,
    last_motion: Option<RepeatableMotion>,
    last_search_register: String,
    line_comment: Option<String>,
    indent_style: IndentStyle,
    tab_width: usize,
    line_ending: LineEnding,
    scrolloff: usize,
    #[cfg(target_os = "wasi")]
    syntax: Option<crate::syntax::SyntaxSession>,
}

impl Session {
    pub fn new(init: Init) -> Result<Self, &'static str> {
        let doc = Rope::from_str(&init.text);
        let selection = decode_selection(&doc, init.selection)?;
        // The bundled languages use two spaces in the pinned Helix languages.toml.
        let (default_indent, tab_width) = match init.language.as_deref() {
            Some("json" | "javascript" | "typescript" | "tsx") => (IndentStyle::Spaces(2), 2),
            _ => (IndentStyle::Tabs, 4),
        };
        let indent_style = auto_detect_indent_style(&doc).unwrap_or(default_indent);
        let line_ending = auto_detect_line_ending(&doc).unwrap_or(NATIVE_LINE_ENDING);
        #[cfg(target_os = "wasi")]
        let syntax = crate::syntax::SyntaxSession::new(init.language.as_deref(), &doc);
        let mut session = Self {
            doc,
            selection,
            mode: init.mode,
            count: None,
            awaiting_register: false,
            register: None,
            default_register: init.default_register.unwrap_or_else(|| "\"".into()),
            registers: init.registers,
            history: History::default(),
            pending_history: None,
            appending: false,
            next_clipboard: 0,
            pending_clipboard: None,
            pending_prompt: None,
            pending_key: None,
            last_motion: None,
            last_search_register: "/".into(),
            line_comment: init
                .line_comment
                .or_else(|| match init.language.as_deref() {
                    Some("javascript" | "typescript" | "tsx") => Some("//".into()),
                    _ => None,
                }),
            indent_style,
            tab_width,
            line_ending,
            scrolloff: init.scrolloff.unwrap_or(5),
            #[cfg(target_os = "wasi")]
            syntax,
        };
        session.normalize();
        Ok(session)
    }

    pub fn receive(&mut self, request: Request) -> Result<Value, &'static str> {
        let action = match request {
            Request::State => {
                return Ok(json!({"mode": self.mode, "registers": self.registers,
                                 "selection": self.encode_selection()}));
            }
            Request::Registers { registers } => {
                self.registers = registers;
                Action::default()
            }
            Request::Reset => {
                self.pending_clipboard = None;
                self.count = None;
                self.register = None;
                self.awaiting_register = false;
                self.cancel_pending_key();
                self.pending_prompt = None;
                Action {
                    changes: self.normal_mode(),
                    ..Action::default()
                }
            }
            Request::Select { selection } => {
                let selection = decode_selection(&self.doc, selection)?;
                self.pending_clipboard = None;
                self.cancel_offset_preview();
                self.selection = selection;
                self.normalize();
                Action::default()
            }
            Request::Edit { batches, selection } => {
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
                self.pending_clipboard = None;
                self.cancel_offset_preview();
                if let Some(transaction) = transaction {
                    let transaction = if self.mode == Mode::Insert {
                        transaction
                    } else {
                        transaction.with_selection(selection)
                    };
                    self.edit(transaction);
                }
                Action::default()
            }
            Request::Key {
                key,
                viewport,
                window,
            } => self.key(&key, viewport, window),
            Request::Prompt { phase, text } => self.prompt(phase, text),
            Request::Clipboard { token, text } => {
                let pending = self
                    .pending_clipboard
                    .take_if(|pending| pending.token == token)
                    .ok_or("Clipboard edit discarded because the editor changed")?;
                match pending.edit {
                    ClipboardEdit::Paste { after, mode } => {
                        self.paste(&[text], after, pending.count, mode)
                    }
                    ClipboardEdit::Replace => self.replace_from_register(&[text], pending.count),
                }
            }
        };
        Ok(json!({
            "mode": self.mode,
            "selection": self.encode_selection(),
            "awaitingKey": match self.pending_key {
                Some(PendingKey::Goto) => Some("goto"),
                Some(PendingKey::Jump { .. }) => Some("jump"),
                Some(_) => Some("target"),
                None => None,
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
            if self.mode == Mode::Insert {
                self.pending_history = Some(match self.pending_history.take() {
                    Some((start, previous)) => (start, previous.compose(transaction)),
                    None => (original, transaction),
                });
            } else {
                self.history.commit_revision(&transaction, &original);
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
        if let Some((start, transaction)) = self.pending_history.take()
            && !transaction.changes().is_empty()
        {
            self.history
                .commit_revision(&transaction.with_selection(self.selection.clone()), &start);
        }
        changes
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
    fn open_line(&mut self, above: bool, count: usize) -> Result<Vec<Edit>, &'static str> {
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
            let (mut prefix, token) =
                self.indent_and_comment_for_newline(current_line, preceding_line, insert_at);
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

            let (from, to, closing_indent) =
                if let Some(last) = text.slice(start..cursor).last_non_whitespace_char() {
                    let from = (start + last + 1).clamp(previous_cursor, cursor);
                    previous_cursor = cursor;
                    let (indent, token) = self.indent_and_comment_for_newline(line, line, cursor);
                    insert.push_str(&indent);
                    let close = if let Some(token) = token {
                        insert.push_str(token);
                        insert.push(' ');
                        None
                    } else if text
                        .get_char(cursor)
                        .is_some_and(|next| DEFAULT_PAIRS.contains(&(text.char(cursor - 1), next)))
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
                .is_some_and(|next| DEFAULT_PAIRS.contains(&(text.char(cursor - 1), next)));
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
    ) -> (String, Option<&str>) {
        let text = self.doc.slice(..);
        let token = self.line_comment.as_deref().filter(|token| {
            !token.is_empty()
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

    fn key(&mut self, key: &str, viewport: Option<Viewport>, window: Option<Window>) -> Action {
        let key_value = unmodified_key(key);
        if matches!(
            key_value,
            "Shift" | "Control" | "Alt" | "Meta" | "AltGraph" | "Dead" | "Process"
        ) {
            return Action::default();
        }
        if self.mode != Mode::Insert || key == "Escape" {
            self.pending_clipboard = None;
        }
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        if key == "Escape" {
            if self.pending_key.is_some() {
                self.cancel_pending_key();
                self.count = None;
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
                _ => return Action::default(),
            };
            return action;
        }
        if !self.awaiting_register
            && matches!(
                self.pending_key,
                None | Some(
                    PendingKey::Bracket(_)
                        | PendingKey::Goto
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
                    match key {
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
                    if let Some(window) = window.filter(|_| matches!(key, "t" | "c" | "b" | "w")) {
                        self.goto_window(key, count.unwrap_or(1), window, &mut action);
                    } else {
                        self.goto_key(key, count, viewport);
                    }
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
            if key.chars().count() == 1 {
                self.register = Some(key.into());
            }
            return action;
        }
        if key == "\"" {
            self.awaiting_register = true;
            return action;
        }
        let count_prefix = self.count.take();
        let count = count_prefix.unwrap_or(1);
        let explicit_register = self.register.take();
        let register = explicit_register
            .clone()
            .unwrap_or_else(|| self.default_register.clone());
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
                self.move_cursor(motion, direction, count, viewport);
            }
            "g" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Goto);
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
                    self.goto_line(line - 1, false);
                }
            }
            "Home" => self.goto_key("h", None, viewport),
            "End" => self.goto_key("l", None, viewport),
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
                self.mode = if self.mode == Mode::Select {
                    Mode::Normal
                } else {
                    Mode::Select
                }
            }
            "i" | "a" => action.changes = self.insert(key == "a"),
            "r" => self.pending_key = Some(PendingKey::Replace),
            "R" => {
                self.normal_mode();
                if matches!(register.as_str(), "+" | "*") {
                    action.effect = Some(self.read_clipboard(ClipboardEdit::Replace, count));
                } else if let Some(values) = self.registers.get(&register).cloned() {
                    return self.replace_from_register(&values, count);
                }
            }
            "~" | "`" | "Alt-`" => action.changes = self.change_case(key),
            "I" | "A" => action.changes = self.insert_at_line_boundary(key == "A"),
            "o" | "O" => match self.open_line(key == "O", count) {
                Ok(changes) => action.changes = changes,
                Err(message) => action.message = Some(message.into()),
            },
            "m" => {
                self.count = count_prefix;
                self.pending_key = Some(PendingKey::Match(MatchPrefix::Start));
            }
            "Ctrl-c" => {
                let edit = helix_core::comment::toggle_line_comments(
                    &self.doc,
                    &self.selection,
                    self.line_comment.as_deref(),
                );
                action.changes = self.edit(edit);
                self.normal_mode();
            }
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
                self.pending_prompt = Some(PendingPrompt {
                    kind,
                    selection: self.selection.clone(),
                    register,
                });
                action.effect = Some(Effect::Prompt { kind });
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
                    if let Some(regex) = search_regex(query) {
                        for _ in 0..count {
                            if !self.find_match(&regex, key == "N", self.mode == Mode::Select) {
                                action.message = Some("No more matches".into());
                                break;
                            }
                        }
                    }
                }
            }
            "y" | "d" | "c" | "Alt-d" | "Alt-c" => {
                if !key.starts_with("Alt-") {
                    action.registers_changed = register != "_";
                    action.effect = self.yank(register);
                }
                let changing = matches!(key, "c" | "Alt-c");
                if key != "y" {
                    let transaction =
                        Transaction::delete_by_selection(&self.doc, &self.selection, |r| {
                            (r.from(), r.to())
                        });
                    if changing {
                        self.mode = Mode::Insert;
                    }
                    action.changes = self.edit(transaction);
                    if changing {
                        self.appending = false;
                    }
                }
                if !changing {
                    self.normal_mode();
                }
            }
            "p" | "P" => {
                let after = key == "p";
                let mode = self.mode;
                self.normal_mode();
                if matches!(register.as_str(), "+" | "*") {
                    action.effect =
                        Some(self.read_clipboard(ClipboardEdit::Paste { after, mode }, count));
                } else if let Some(values) = self.registers.get(&register).cloned() {
                    return self.paste(&values, after, count, mode);
                }
            }
            "u" | "U" | "Alt-u" | "Alt-U" => self.travel_history(key, count, &mut action),
            _ => return Action::default(),
        }
        self.normalize();
        action
    }

    // u and U follow the current undo branch; Alt-u and Alt-U visit every revision
    // in the order it was made.
    fn travel_history(&mut self, key: &str, count: usize, action: &mut Action) {
        let backward = matches!(key, "u" | "Alt-u");
        let before = self.doc.clone();
        let mut batch: Option<Transaction> = None;
        for _ in 0..count {
            let transactions: Vec<_> = match key {
                "u" => self.history.undo().cloned().into_iter().collect(),
                "U" => self.history.redo().cloned().into_iter().collect(),
                "Alt-u" => self.history.earlier(UndoKind::Steps(1)),
                _ => self.history.later(UndoKind::Steps(1)),
            };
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
            for transaction in transactions {
                self.apply(&transaction);
                batch = Some(match batch {
                    Some(previous) => previous.compose(transaction),
                    None => transaction,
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
        self.count = Some(count);
        true
    }

    fn move_cursor(
        &mut self,
        motion: CursorMotion,
        direction: Direction,
        count: usize,
        viewport: Option<Viewport>,
    ) {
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
        let mut format = helix_core::doc_formatter::TextFormat::default();
        if let Some(viewport) = viewport {
            let columns = viewport.columns.max(4);
            format.soft_wrap = viewport.wrap && columns > 10;
            format.viewport_width = columns;
            format.tab_width = viewport.tab_width.max(1);
            format.max_wrap = 20.min(columns / 4);
            format.max_indent_retain = 40.min(columns * 2 / 5);
            format.wrap_indicator = "↪ ".into();
            format.soft_wrap_at_text_width = viewport.wrap_at_text_width;
        }
        self.selection = self.selection.clone().transform(|range| {
            motion(
                self.doc.slice(..),
                range,
                direction,
                count,
                behavior,
                &format,
                &mut Default::default(),
            )
        });
    }

    // Adapted from helix-term's goto commands (MPL-2.0).
    fn goto_key(&mut self, key: &str, count: Option<usize>, viewport: Option<Viewport>) {
        let extend = self.mode == Mode::Select;
        let count = count.unwrap_or(1);
        match key {
            "g" => self.goto_line(count - 1, extend),
            "e" => self.goto_line(usize::MAX, extend),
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
                viewport,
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

    // Adapted from helix-term's goto_window (MPL-2.0). The host measures its
    // visible rows, including wrapped rows and the current scroll position.
    fn goto_window(&mut self, key: &str, count: usize, window: Window, action: &mut Action) {
        let Some(last) = window.rows.len().checked_sub(1) else {
            return;
        };
        let text = self.doc.slice(..);
        if key == "w" {
            let Ok(first) = char_offset(&self.doc, window.rows[0]) else {
                return;
            };
            let words = jump_words(text, self.selection.primary(), first, window.height);
            if words.is_empty() {
                return;
            }
            let alphabet_len = JUMP_ALPHABET.len();
            let labels = words
                .iter()
                .enumerate()
                .map(|(i, word)| {
                    let at = self.doc.char_to_utf16_cu(word.from());
                    let label = [
                        JUMP_ALPHABET[i / alphabet_len],
                        JUMP_ALPHABET[i % alphabet_len],
                    ]
                    .into_iter()
                    .map(char::from)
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
        let margin = self.scrolloff.min(window.height.saturating_sub(1) / 2);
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
        let [ch] = key.as_bytes() else {
            return;
        };
        let Some(index) = JUMP_ALPHABET.iter().position(|candidate| candidate == ch) else {
            return;
        };
        if let Some(first) = first {
            if let Some(&target) = words.get(first + index) {
                self.selection =
                    jump_selection(target, self.selection.primary(), self.mode == Mode::Select);
            }
        } else {
            let first = index * JUMP_ALPHABET.len();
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
        self.selection = prompt.selection.clone();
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
        if !matches!(phase, PromptPhase::Cancel) && !query.is_empty() {
            if let Some(regex) = search_regex(&query) {
                match prompt.kind {
                    PromptKind::Search | PromptKind::BackwardSearch => {
                        self.find_match(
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
                }
                if matches!(phase, PromptPhase::Submit) {
                    // hx does not store a repeated entry twice in a row.
                    if self
                        .registers
                        .get(&prompt.register)
                        .and_then(|values| values.first())
                        != Some(&query)
                    {
                        self.push_register(&prompt.register, query);
                    }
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

    // Adapted from helix-term::commands::search_impl (MPL-2.0).
    fn find_match(&mut self, regex: &rope::Regex, backwards: bool, extend: bool) -> bool {
        let text = self.doc.slice(..);
        let primary = self.selection.primary();
        let start = text.char_to_byte(if backwards {
            graphemes::ensure_grapheme_boundary_prev(text, primary.from())
        } else {
            graphemes::ensure_grapheme_boundary_next(text, primary.to())
        });
        let found = if backwards {
            regex
                .find_iter(text.regex_input_at_bytes(..start))
                .last()
                .or_else(|| regex.find_iter(text.regex_input_at_bytes(start..)).last())
        } else {
            regex
                .find(text.regex_input_at_bytes(start..))
                .or_else(|| regex.find(text.regex_input()))
        };
        let Some(found) = found.filter(|m| m.end() != 0) else {
            return false;
        };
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
        true
    }

    // Search history keeps its newest entry first, as hx reads it.
    fn push_register(&mut self, register: &str, value: String) {
        self.registers
            .entry(register.into())
            .or_default()
            .insert(0, value);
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

    fn read_clipboard(&mut self, edit: ClipboardEdit, count: usize) -> Effect {
        self.next_clipboard = self.next_clipboard.wrapping_add(1);
        let token = self.next_clipboard;
        self.pending_clipboard = Some(PendingClipboard { token, count, edit });
        Effect::ReadClipboard { token }
    }

    // Adapted from helix-term::commands::paste_impl (MPL-2.0).
    fn paste(&mut self, values: &[String], after: bool, count: usize, mode: Mode) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        let Some(last) = values.last() else {
            return action;
        };
        let linewise = values.iter().any(|value| value.ends_with(['\n', '\r']));
        let mut values = values.iter().chain(std::iter::repeat(last));
        let mut offset = 0;
        let mut ranges = Vec::new();
        let mut transaction =
            Transaction::change_by_selection(&self.doc, &self.selection, |range| {
                let pos = match (after, linewise) {
                    (false, true) => self.doc.line_to_char(self.doc.char_to_line(range.from())),
                    (true, true) => {
                        let line = range.line_range(self.doc.slice(..)).1;
                        self.doc.line_to_char((line + 1).min(self.doc.len_lines()))
                    }
                    (false, false) => range.from(),
                    (true, false) => range.to(),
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

fn search_regex(query: &str) -> Option<rope::Regex> {
    rope::RegexBuilder::new()
        .syntax(
            rope::Config::new()
                .case_insensitive(!query.chars().any(char::is_uppercase))
                .multi_line(true),
        )
        .build(query)
        .ok()
}
