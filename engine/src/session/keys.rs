// The commands that keys run, by their name in hx. Adapted from helix-term's commands and
// from the key handling in helix-term::ui::editor (MPL-2.0).

use helix_core::{
    Range, RopeSlice, Selection, Transaction,
    graphemes::{self, nth_next_grapheme_boundary},
    history::UndoKind,
    line_ending::line_end_char_index,
    movement::{self, Direction},
    textobject::TextObject,
};
use helix_stdx::rope::RopeSliceExt;

use super::{
    Action, ClipboardEdit, CopySource, CursorMotion, Effect, InsertDeletion, InsertEvent,
    LastInsert, MatchPrefix, Mode, PasteAt, PendingKey, PendingPrompt, PromptKind, PromptPhase,
    Scrolling, Session, encode_edits, host_command, register_name, surround_character,
    syntax_object_name, unmodified_key,
};
use crate::keymap::{Command, Match};
use crate::navigation::{CharacterMotion, RepeatableMotion, SyntaxSelectionMotion};
use crate::selection::{
    ContentOrder, align_selections, copy_selection_on_line, increment_selections,
    reorder_selection_contents, search_pattern, trim_selections,
};

/// What was typed before a command.
#[derive(Clone, Default)]
pub(super) struct Context {
    count: Option<usize>,
    register: Option<String>,
}

impl Context {
    fn count(&self) -> usize {
        self.count.unwrap_or(1)
    }
}

/// The rest of a sequence, for after the host did its part of the command before.
pub(super) struct Queue {
    commands: Vec<Command>,
    context: Context,
}

impl Session {
    pub(super) fn press(&mut self, key: &str, replayed: bool, recorded: bool) -> Action {
        // hx never sees a lone modifier, or keys such as Cmd-C, which the terminal handles.
        if matches!(
            unmodified_key(key),
            "Shift" | "Control" | "Alt" | "Meta" | "AltGraph" | "Dead" | "Process"
        ) || key.contains("Meta-")
            && (self.pending_key.is_some() || !self.keymap.is_bound(self.mode, key))
        {
            return Action::default();
        }
        self.prompt_text.clear();
        let inserting = self.mode == Mode::Insert;
        let recorded = recorded && self.recording.is_some();
        if recorded {
            self.record_key(key);
        }
        if !inserting || key == "Escape" {
            self.drop_reply();
        }
        let mut action = self.key(key);
        if inserting && !action.handled {
            if recorded && let Some(recording) = &mut self.recording {
                // The text that the browser enters is recorded instead.
                recording.keys.pop();
            }
            // There is no browser input that would type the character of a macro.
            if replayed && let Some(ch) = super::key_character(key) {
                action.handled = true;
                action.changes = self.insert_char(ch);
                self.last_insert.events.push(InsertEvent::Typed(ch));
            }
        }
        action
    }

    /// Runs a command as if a key was bound to it.
    pub(super) fn run_named(&mut self, name: &str) -> Result<Action, &'static str> {
        let command = crate::keymap::find_static(name).ok_or("Unknown Helix command")?;
        self.drop_reply();
        let action = self.run_commands(&[Command::Static(command)], Context::default());
        self.end_key();
        Ok(action)
    }

    pub(super) fn run_queue(&mut self) -> Action {
        let action = match self.queue.take() {
            Some(Queue { commands, context }) => {
                self.batch(|session| session.run_sequence(&commands, context))
            }
            None => Action::default(),
        };
        self.end_key();
        action
    }

    fn key(&mut self, key: &str) -> Action {
        let action = if let Some(pending) = self.pending_key.take() {
            self.finish_command(pending, key)
        } else if self.mode == Mode::Insert {
            let action = self.insert_key(key);
            if action.handled {
                self.last_insert.events.push(InsertEvent::Key(key.into()));
            }
            action
        } else {
            self.command_key(key)
        };
        self.end_key();
        action
    }

    // As in hx, everything that a key did outside Insert mode is one step to undo.
    fn end_key(&mut self) {
        if self.mode != Mode::Insert && self.queue.is_none() {
            self.commit_history();
        }
    }

    fn command_key(&mut self, key: &str) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        if let &[digit @ b'0'..=b'9'] = key.as_bytes()
            && (self.count.is_some() || digit != b'0' && !self.keymap.binds_digit(self.mode, key))
        {
            self.add_to_count(digit);
            return action;
        }
        // hx repeats the last insertion even if the config binds `.` to something else.
        if key == "." && !self.keymap.is_pending() {
            let count = self.count.take().unwrap_or(1);
            return self.repeat_insert(count);
        }
        if key == "Escape" && !self.keymap.is_pending() {
            self.pending_prompt = None;
        }
        let context = Context {
            count: self.count,
            register: self.register.take(),
        };
        match self.keymap.press(self.mode, key) {
            Match::Commands(commands) => {
                self.count = None;
                action = self.run_commands(&commands, context);
            }
            Match::Pending if self.keymap.is_pending() => self.register = context.register,
            Match::Pending | Match::Cancelled(_) => self.count = None,
            Match::NotFound => {
                self.count = None;
                // The browser may use a key that is not part of an open menu.
                action.handled = self.keymap.is_sticky();
            }
        }
        action
    }

    fn add_to_count(&mut self, digit: u8) {
        let count = self
            .count
            .unwrap_or_default()
            .saturating_mul(10)
            .saturating_add(usize::from(digit - b'0'));
        // hx ignores digits that would make the count larger than this.
        if count <= 100_000_000 {
            self.count = Some(count);
        }
    }

    // The browser enters other text, so that input methods and mobile keyboards keep working.
    fn insert_key(&mut self, key: &str) -> Action {
        match self.keymap.press(Mode::Insert, key) {
            Match::Commands(commands) => self.run_commands(&commands, Context::default()),
            Match::Pending => Action {
                handled: true,
                ..Action::default()
            },
            Match::Cancelled(keys) => self.batch(|session| {
                let mut action = Action {
                    handled: true,
                    ..Action::default()
                };
                for key in keys {
                    if let Some(ch) = surround_character(unmodified_key(&key)) {
                        session.insert_char(ch);
                    } else if let Match::Commands(commands) =
                        session.keymap.press(Mode::Insert, &key)
                        && let [command] = &*commands
                    {
                        action.include(session.run_command(command, &Context::default()));
                    }
                }
                action
            }),
            Match::NotFound => {
                let mut chars = key.chars();
                let typed = chars.next().filter(|_| chars.next().is_none());
                typed
                    .and_then(|ch| self.auto_pair(ch))
                    .map_or_else(Action::default, |pair| Action {
                        handled: true,
                        changes: self.edit(pair),
                        ..Action::default()
                    })
            }
        }
    }

    // The first command runs without its count or register, and all repeats are one undo step.
    fn repeat_insert(&mut self, count: usize) -> Action {
        let last = std::mem::replace(&mut self.last_insert, LastInsert::new("no_op"));
        self.repeating = true;
        let action = self.batch(|session| {
            let mut action = Action {
                handled: true,
                ..Action::default()
            };
            for _ in 0..count {
                let command = Command::Static(last.command);
                action.include(session.run_command(&command, &Context::default()));
                for event in &last.events {
                    action.include(session.replay_event(event));
                }
            }
            action
        });
        self.repeating = false;
        self.last_insert = last;
        action
    }

    fn replay_event(&mut self, event: &InsertEvent) -> Action {
        let (key, typed) = match event {
            InsertEvent::Key(key) => (key.clone(), surround_character(key)),
            // The browser entered this text because no key was bound to it.
            InsertEvent::Typed(ch) if !self.keymap.is_sticky() => {
                self.insert_char(*ch);
                return Action::default();
            }
            InsertEvent::Typed(' ') => ("Space".into(), Some(' ')),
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
                return Action::default();
            }
            InsertEvent::Leave => {
                self.normal_mode();
                return Action::default();
            }
        };
        let action = self.insert_key(&key);
        if !action.handled
            && let Some(ch) = typed
        {
            self.insert_char(ch);
        }
        action
    }

    /// Collects the changes of several commands, which are one step to undo.
    fn batch(&mut self, run: impl FnOnce(&mut Self) -> Action) -> Action {
        if self.batch.is_some() {
            return run(self);
        }
        let before = self.doc.clone();
        self.batch = Some(Transaction::new(&self.doc));
        let mut action = run(self);
        if let Some(batch) = self.batch.take() {
            action.changes = encode_edits(&before, &batch);
        }
        action
    }

    fn run_commands(&mut self, commands: &[Command], context: Context) -> Action {
        if let [command] = commands {
            return self.enter_command(command, &context);
        }
        self.batch(|session| session.run_sequence(commands, context))
    }

    fn run_sequence(&mut self, commands: &[Command], context: Context) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        for (index, command) in commands.iter().enumerate() {
            let next = self.enter_command(command, &context);
            let needs_host = next.effect.is_some();
            action.include(next);
            let rest = &commands[index + 1..];
            if needs_host && !self.repeating && !rest.is_empty() {
                self.queue = Some(Queue {
                    commands: rest.to_vec(),
                    context,
                });
                break;
            }
        }
        action
    }

    /// Runs a command, and remembers it for `.` if it enters Insert mode.
    fn enter_command(&mut self, command: &Command, context: &Context) -> Action {
        let inserting = self.mode == Mode::Insert;
        let action = self.run_command(command, context);
        if !inserting
            && self.mode == Mode::Insert
            && !self.repeating
            && let Command::Static(name) = command
        {
            self.last_insert = LastInsert::new(name);
        }
        action
    }

    fn run_command(&mut self, command: &Command, context: &Context) -> Action {
        match command {
            Command::Static(name) => {
                let mut action = self.run_static(name, context);
                // A later command of a sequence may show its own message.
                action.handled |= self.batch.is_some();
                action
            }
            Command::Typed(line) => {
                let mut action = self.command_line(PromptPhase::Submit, line);
                if !action.handled {
                    action.handled = true;
                    action.effect = Some(Effect::Typed { line: line.clone() });
                }
                action
            }
            Command::Macro(keys) => Action {
                handled: true,
                effect: Some(Effect::Replay {
                    register: "@".into(),
                    keys: keys.clone(),
                    count: 1,
                    bound: true,
                }),
                ..Action::default()
            },
        }
    }

    /// Passes a key to the command that asked for it.
    fn finish_command(&mut self, pending: PendingKey, key: &str) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        if key == "Escape" {
            self.pending_key = Some(pending);
            self.cancel_pending_key();
            self.count = None;
            self.register = None;
            return action;
        }
        let key_value = unmodified_key(key);
        match pending {
            PendingKey::Match(prefix) => self.finish_match(prefix, key, key_value, &mut action),
            PendingKey::Find(motion) => self.finish_find(motion, key_value, &mut action),
            PendingKey::Replace => action.changes = self.replace_character(key_value),
            PendingKey::Jump {
                words,
                first,
                extend,
            } => self.jump_key(key, words, first, extend),
            PendingKey::Register => self.register = register_name(key_value),
            PendingKey::InsertRegister => {
                if let Some(register) = register_name(key_value) {
                    return self.paste_register(register, PasteAt::Cursor, 1, self.mode);
                }
            }
            PendingKey::CopyRegister(source) => {
                if let Some(name) = register_name(key_value) {
                    self.copy_register(source, name, &mut action);
                }
            }
        }
        self.normalize();
        action
    }

    // Adapted from helix-term's copy_between_registers (MPL-2.0).
    fn copy_register(&mut self, source: Option<CopySource>, name: String, action: &mut Action) {
        let Some(CopySource { register, values }) = source else {
            let values = self.read_register(&name);
            if values.is_empty() && name != "_" {
                action.error = Some(format!("register {name} is empty"));
            } else {
                self.pending_key = Some(PendingKey::CopyRegister(Some(CopySource {
                    register: name,
                    values,
                })));
            }
            return;
        };
        let count = values.len();
        let plural = if count == 1 { "" } else { "s" };
        let message = format!("yanked {count} value{plural} from register {register} to {name}");
        self.write_register(name, values, message, action);
    }

    fn run_static(&mut self, name: &'static str, context: &Context) -> Action {
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        let count = context.count();
        let register = || {
            context
                .register
                .clone()
                .unwrap_or_else(|| self.default_register())
        };
        let selecting = self.mode == Mode::Select;
        // The commands that always extend are named after those that follow the mode.
        let extend = selecting || name.starts_with("extend_");
        let text = self.doc.slice(..);
        match name {
            "no_op" => {}
            "normal_mode" => action.changes = self.normal_mode(),
            "select_mode" => {
                // Selections at the end of the document are also one character wide.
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
            "exit_select_mode" => self.exit_select_mode(),
            "command_mode" => action.effect = Some(Effect::CommandLine),

            "move_char_left" | "extend_char_left" => self.move_cursor(
                CursorMotion::Horizontal,
                Direction::Backward,
                count,
                name == "extend_char_left",
            ),
            "move_char_right" | "extend_char_right" => self.move_cursor(
                CursorMotion::Horizontal,
                Direction::Forward,
                count,
                name == "extend_char_right",
            ),
            "move_visual_line_up" | "extend_visual_line_up" => self.move_cursor(
                CursorMotion::VisualLine,
                Direction::Backward,
                count,
                name == "extend_visual_line_up",
            ),
            "move_visual_line_down" | "extend_visual_line_down" => self.move_cursor(
                CursorMotion::VisualLine,
                Direction::Forward,
                count,
                name == "extend_visual_line_down",
            ),
            "move_line_up" | "extend_line_up" => self.move_cursor(
                CursorMotion::LogicalLine,
                Direction::Backward,
                count,
                name == "extend_line_up",
            ),
            "move_line_down" | "extend_line_down" => self.move_cursor(
                CursorMotion::LogicalLine,
                Direction::Forward,
                count,
                name == "extend_line_down",
            ),

            "find_till_char" | "extend_till_char" => {
                self.find_char(Direction::Forward, false, name, count)
            }
            "find_next_char" | "extend_next_char" => {
                self.find_char(Direction::Forward, true, name, count)
            }
            "till_prev_char" | "extend_till_prev_char" => {
                self.find_char(Direction::Backward, false, name, count)
            }
            "find_prev_char" | "extend_prev_char" => {
                self.find_char(Direction::Backward, true, name, count)
            }
            "repeat_last_motion" => {
                if let Some(motion) = self.last_motion {
                    self.apply_motion(motion, count, &mut action);
                }
            }

            "goto_line_start" | "extend_to_line_start" => {
                self.move_in_line(extend, |text, line| text.line_to_char(line))
            }
            "goto_line_end" | "extend_to_line_end" => self.move_in_line(extend, |text, line| {
                graphemes::prev_grapheme_boundary(text, line_end_char_index(&text, line))
                    .max(text.line_to_char(line))
            }),
            "goto_line_end_newline" | "extend_to_line_end_newline" => {
                self.move_in_line(extend, |text, line| line_end_char_index(&text, line))
            }
            "goto_first_nonwhitespace" | "extend_to_first_nonwhitespace" => {
                self.selection = self.selection.clone().transform(|range| {
                    let line = range.cursor_line(text);
                    let indent = text.line(line).first_non_whitespace_char();
                    indent.map_or(range, |indent| {
                        range.put_cursor(text, text.line_to_char(line) + indent, extend)
                    })
                });
            }
            "goto_column" | "extend_to_column" => {
                self.move_in_line(name == "extend_to_column", |text, line| {
                    nth_next_grapheme_boundary(text, text.line_to_char(line), count - 1)
                        .min(line_end_char_index(&text, line))
                })
            }
            "goto_file_start" | "extend_to_file_start" => {
                self.jumps.push(self.selection.clone());
                self.goto_line(count - 1, name == "extend_to_file_start");
            }
            "goto_line" => {
                if let Some(line) = context.count {
                    self.jumps.push(self.selection.clone());
                    self.goto_line(line - 1, false);
                }
            }
            "goto_last_line" | "extend_to_last_line" => {
                self.jumps.push(self.selection.clone());
                self.goto_line(usize::MAX, name == "extend_to_last_line");
            }
            "goto_file_end" | "extend_to_file_end" => {
                self.jumps.push(self.selection.clone());
                self.put_cursors(text.len_chars(), name == "extend_to_file_end");
            }
            "goto_last_modification" => {
                if let Some(pos) = self.history.last_edit_pos() {
                    self.put_cursors(pos, selecting);
                }
            }
            "goto_window_top" | "goto_window_center" | "goto_window_bottom" => {
                self.goto_window(name, count)
            }
            "goto_word" | "extend_to_word" => {
                self.show_jump_labels(name == "extend_to_word", &mut action)
            }
            "save_selection" => {
                self.jumps.push(self.selection.clone());
                action.message = Some("Selection saved to jumplist".into());
            }
            "jump_backward" | "jump_forward" => {
                let jump = if name == "jump_backward" {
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

            "scroll_up" => self.scroll_view(Direction::Backward, Scrolling::Rows(count)),
            "scroll_down" => self.scroll_view(Direction::Forward, Scrolling::Rows(count)),
            "page_up" => self.scroll_view(Direction::Backward, Scrolling::PAGE),
            "page_down" => self.scroll_view(Direction::Forward, Scrolling::PAGE),
            "half_page_up" => self.scroll_view(Direction::Backward, Scrolling::HALF_PAGE),
            "half_page_down" => self.scroll_view(Direction::Forward, Scrolling::HALF_PAGE),
            "page_cursor_up" => self.scroll_view(Direction::Backward, Scrolling::CURSOR_PAGE),
            "page_cursor_down" => self.scroll_view(Direction::Forward, Scrolling::CURSOR_PAGE),
            "page_cursor_half_up" => {
                self.scroll_view(Direction::Backward, Scrolling::CURSOR_HALF_PAGE)
            }
            "page_cursor_half_down" => {
                self.scroll_view(Direction::Forward, Scrolling::CURSOR_HALF_PAGE)
            }
            "align_view_middle" => self.align_column(&mut action),
            "align_view_top" | "align_view_center" | "align_view_bottom" => self.align_view(name),

            "goto_next_paragraph" | "goto_prev_paragraph" => {
                let direction = if name == "goto_next_paragraph" {
                    Direction::Forward
                } else {
                    Direction::Backward
                };
                self.apply_motion(
                    RepeatableMotion::Paragraph { direction, count },
                    1,
                    &mut action,
                );
            }
            "goto_next_diag" | "goto_prev_diag" | "goto_next_change" | "goto_prev_change" => {
                // hx ignores the count for diagnostics.
                let count = if name.ends_with("diag") { 1 } else { count };
                self.apply_motion(RepeatableMotion::Host { name, count }, 1, &mut action);
            }
            "match_brackets" => self.match_brackets(),
            "select_textobject_around" => {
                self.pending_key = Some(PendingKey::Match(MatchPrefix::Object(
                    TextObject::Around,
                    count,
                )));
            }
            "select_textobject_inner" => {
                self.pending_key = Some(PendingKey::Match(MatchPrefix::Object(
                    TextObject::Inside,
                    count,
                )));
            }
            "surround_add" => self.pending_key = Some(PendingKey::Match(MatchPrefix::AddSurround)),
            "surround_replace" | "surround_delete" => {
                self.pending_key = Some(PendingKey::Match(MatchPrefix::FindSurround {
                    count,
                    replace: name == "surround_replace",
                }));
            }

            "select_all" => self.selection = Selection::single(0, self.doc.len_chars()),
            "extend_line" => {
                let above = self.selection.primary().direction() == Direction::Backward;
                self.extend_lines(above, count);
            }
            "extend_line_above" | "extend_line_below" => {
                self.extend_lines(name == "extend_line_above", count)
            }
            "select_line_above" | "select_line_below" => {
                self.select_lines(name == "select_line_above", count)
            }
            "extend_to_line_bounds" => self.extend_to_line_bounds(),
            "shrink_to_line_bounds" => self.shrink_to_line_bounds(),
            "collapse_selection" => {
                self.selection = self.selection.clone().cursors(text);
            }
            "flip_selections" => {
                self.selection = self.selection.clone().transform(|range| range.flip());
            }
            "ensure_selections_forward" => {
                self.selection = self
                    .selection
                    .clone()
                    .transform(|range| range.with_direction(Direction::Forward));
            }
            "merge_selections" => self.selection = self.selection.clone().merge_ranges(),
            "merge_consecutive_selections" => {
                self.selection = self.selection.clone().merge_consecutive_ranges();
            }
            "trim_selections" => self.selection = trim_selections(text, &self.selection),
            "split_selection_on_newline" => {
                self.selection = helix_core::selection::split_on_newline(text, &self.selection);
            }
            "copy_selection_on_next_line" | "copy_selection_on_prev_line" => {
                let direction = if name == "copy_selection_on_next_line" {
                    Direction::Forward
                } else {
                    Direction::Backward
                };
                self.selection =
                    copy_selection_on_line(text, &self.selection, direction, count, self.tab_width);
            }
            "keep_primary_selection" => {
                let range = self.selection.primary();
                self.selection = Selection::single(range.anchor, range.head);
            }
            "remove_primary_selection" => {
                if self.selection.len() == 1 {
                    action.message = Some("no selections remaining".into());
                } else {
                    self.selection = self
                        .selection
                        .clone()
                        .remove(self.selection.primary_index());
                }
            }
            "rotate_selections_forward" | "rotate_selections_backward" => {
                let len = self.selection.len();
                let shift = if name == "rotate_selections_forward" {
                    count % len
                } else {
                    len.saturating_sub(count) % len
                };
                self.selection
                    .set_primary_index((self.selection.primary_index() + shift) % len);
            }
            "rotate_selections_first" => self.selection.set_primary_index(0),
            "rotate_selections_last" => {
                self.selection.set_primary_index(self.selection.len() - 1);
            }
            "rotate_selection_contents_forward"
            | "rotate_selection_contents_backward"
            | "reverse_selection_contents" => {
                let order = match name {
                    "rotate_selection_contents_forward" => ContentOrder::RotateForward,
                    "rotate_selection_contents_backward" => ContentOrder::RotateBackward,
                    _ => ContentOrder::Reverse,
                };
                let transaction =
                    reorder_selection_contents(&self.doc, &self.selection, order, context.count);
                action.changes = self.edit(transaction);
            }
            "align_selections" => {
                match align_selections(&self.doc, &self.selection, self.tab_width) {
                    Ok(transaction) => {
                        action.changes = self.edit(transaction);
                        self.exit_select_mode();
                    }
                    Err(message) => action.message = Some(message.into()),
                }
            }

            "search" | "rsearch" | "select_regex" | "split_selection" | "keep_selections"
            | "remove_selections" | "global_search" => {
                let kind = match name {
                    "search" => PromptKind::Search,
                    "rsearch" => PromptKind::BackwardSearch,
                    "select_regex" => PromptKind::SelectionSearch,
                    "split_selection" => PromptKind::SplitSelection,
                    "keep_selections" => PromptKind::KeepSelections,
                    "remove_selections" => PromptKind::RemoveSelections,
                    _ => PromptKind::GlobalSearch,
                };
                let register = context.register.clone().unwrap_or_else(|| "/".into());
                // Only searches choose the register that n and N read.
                if matches!(name, "search" | "rsearch" | "global_search") {
                    self.last_search_register = register.clone();
                }
                action.effect = Some(self.open_prompt(kind, register));
            }
            "shell_pipe"
            | "shell_pipe_to"
            | "shell_insert_output"
            | "shell_append_output"
            | "shell_keep_pipe" => {
                let kind = match name {
                    "shell_pipe" => PromptKind::Pipe,
                    "shell_pipe_to" => PromptKind::PipeTo,
                    "shell_insert_output" => PromptKind::InsertOutput,
                    "shell_append_output" => PromptKind::AppendOutput,
                    _ => PromptKind::KeepPipe,
                };
                action.effect = Some(self.open_prompt(kind, "|".into()));
            }
            "search_next" | "search_prev" | "extend_search_next" | "extend_search_prev" => {
                self.repeat_search(
                    name.ends_with("prev"),
                    name.starts_with("extend_"),
                    context,
                    &mut action,
                );
            }
            "search_selection" | "search_selection_detect_word_boundaries" => {
                let register = context.register.clone().unwrap_or_else(|| "/".into());
                let pattern = search_pattern(text, &self.selection, name != "search_selection");
                self.set_search(register, pattern, &mut action);
            }
            "make_search_word_bounded" => {
                let register = context
                    .register
                    .clone()
                    .unwrap_or_else(|| self.last_search_register.clone());
                if let Some(regex) = self.read_register(&register).first()
                    && !(regex.starts_with("\\b") && regex.ends_with("\\b"))
                {
                    let start = if regex.starts_with("\\b") { "" } else { "\\b" };
                    let end = if regex.ends_with("\\b") { "" } else { "\\b" };
                    let pattern = format!("{start}{regex}{end}");
                    self.set_search(register, pattern, &mut action);
                }
            }

            "insert_mode" | "append_mode" => action.changes = self.insert(name == "append_mode"),
            "insert_at_line_start" | "insert_at_line_end" => {
                action.changes = self.insert_at_line_boundary(name == "insert_at_line_end");
            }
            "open_below" | "open_above" => {
                match self.open_line(name == "open_above", count, true) {
                    Ok(changes) => action.changes = changes,
                    Err(message) => action.message = Some(message.into()),
                }
            }

            "yank" => {
                let register = register();
                self.yank(register, &mut action);
            }
            "yank_to_clipboard" => self.yank("+".into(), &mut action),
            "yank_to_primary_clipboard" => self.yank("*".into(), &mut action),
            "yank_joined" | "yank_joined_to_clipboard" | "yank_joined_to_primary_clipboard" => {
                let register = match name {
                    "yank_joined_to_clipboard" => "+".into(),
                    "yank_joined_to_primary_clipboard" => "*".into(),
                    _ => register(),
                };
                self.yank_joined(register, None, &mut action);
                self.exit_select_mode();
            }
            "yank_main_selection_to_clipboard" | "yank_main_selection_to_primary_clipboard" => {
                let primary = name == "yank_main_selection_to_primary_clipboard";
                self.yank_primary(if primary { "*" } else { "+" }, &mut action);
                self.exit_select_mode();
            }
            "paste_after" => return self.paste_yanked(register(), PasteAt::After, count),
            "paste_before" => return self.paste_yanked(register(), PasteAt::Before, count),
            "paste_clipboard_after" => {
                return self.paste_yanked("+".into(), PasteAt::After, count);
            }
            "paste_clipboard_before" => {
                return self.paste_yanked("+".into(), PasteAt::Before, count);
            }
            "paste_primary_clipboard_after" => {
                return self.paste_yanked("*".into(), PasteAt::After, count);
            }
            "paste_primary_clipboard_before" => {
                return self.paste_yanked("*".into(), PasteAt::Before, count);
            }
            "replace_with_yanked" => return self.replace_with_yanked(register(), count),
            "replace_selections_with_clipboard" => {
                return self.replace_with_yanked("+".into(), count);
            }
            "replace_selections_with_primary_clipboard" => {
                return self.replace_with_yanked("*".into(), count);
            }
            "select_register" => self.pending_key = Some(PendingKey::Register),
            "insert_register" => self.pending_key = Some(PendingKey::InsertRegister),
            "copy_between_registers" => self.pending_key = Some(PendingKey::CopyRegister(None)),

            "delete_selection" | "change_selection" => {
                let register = register();
                self.delete(
                    Some(register),
                    name == "change_selection",
                    count,
                    &mut action,
                );
            }
            "delete_selection_noyank" | "change_selection_noyank" => {
                self.delete(None, name == "change_selection_noyank", count, &mut action);
            }
            "replace" => self.pending_key = Some(PendingKey::Replace),
            "switch_case" | "switch_to_lowercase" | "switch_to_uppercase" => {
                action.changes = self.change_case(name);
            }
            "increment" | "decrement" => {
                let sign = if name == "increment" { 1 } else { -1 };
                let amount = sign * i64::try_from(count).unwrap_or(i64::MAX);
                // The # register adds one more step for each following selection.
                let step = if context.register.as_deref() == Some("#") {
                    sign
                } else {
                    0
                };
                if let Some(transaction) =
                    increment_selections(&self.doc, &self.selection, amount, step)
                {
                    action.changes = self.edit(transaction);
                    self.exit_select_mode();
                }
            }
            "join_selections" | "join_selections_space" => {
                action.changes = self.join_lines(name == "join_selections_space");
            }
            "indent" | "unindent" => self.change_indent(name == "indent", count, &mut action),
            "add_newline_above" | "add_newline_below" => {
                let direction = if name == "add_newline_below" {
                    Direction::Forward
                } else {
                    Direction::Backward
                };
                match self.add_blank_lines(direction, count) {
                    Ok(changes) => action.changes = changes,
                    Err(message) => action.message = Some(message.into()),
                }
            }
            "toggle_comments" | "toggle_line_comments" | "toggle_block_comments" => {
                action.changes = self.toggle_comments(name);
            }
            "format_selections" => {
                if self.selection.len() == 1 {
                    action.effect = Some(host_command("format_selections", None));
                } else {
                    let message = "format_selections only supports a single selection for now";
                    action.message = Some(message.into());
                }
            }

            "undo" => self.travel_history(true, count, &mut action, |history| {
                history.undo().cloned().into_iter().collect()
            }),
            "redo" => self.travel_history(false, count, &mut action, |history| {
                history.redo().cloned().into_iter().collect()
            }),
            "earlier" => self.travel_history(true, count, &mut action, |history| {
                history.earlier(UndoKind::Steps(1))
            }),
            "later" => self.travel_history(false, count, &mut action, |history| {
                history.later(UndoKind::Steps(1))
            }),
            "commit_undo_checkpoint" => self.commit_history(),

            "record_macro" => self.record_macro(context.register.clone(), &mut action),
            "replay_macro" => {
                let register = context.register.clone().unwrap_or_else(|| "@".into());
                if matches!(register.as_str(), "+" | "*") {
                    return self.read_clipboard(register, ClipboardEdit::Replay, count);
                }
                let values = self.read_register(&register);
                return self.replay_macro(register, &values, count);
            }

            "insert_newline" => action.changes = self.insert_newline(),
            "delete_char_backward" => {
                action.changes =
                    self.delete_in_insert(Direction::Backward, InsertDeletion::Graphemes(count));
            }
            "delete_char_forward" => {
                action.changes =
                    self.delete_in_insert(Direction::Forward, InsertDeletion::Graphemes(count));
            }
            "delete_word_backward" => {
                action.changes =
                    self.delete_in_insert(Direction::Backward, InsertDeletion::Words(count));
            }
            "delete_word_forward" => {
                action.changes =
                    self.delete_in_insert(Direction::Forward, InsertDeletion::Words(count));
            }
            "kill_to_line_start" => {
                action.changes = self.delete_in_insert(Direction::Backward, InsertDeletion::Line);
            }
            "kill_to_line_end" => {
                action.changes = self.delete_in_insert(Direction::Forward, InsertDeletion::Line);
            }
            "smart_tab" | "insert_tab" => self.insert_tab(name == "smart_tab", &mut action),
            "goto_next_tabstop" | "goto_prev_tabstop" => {
                action.error = Some("no snippet is currently active".into());
            }
            "completion" => {
                // As in hx, `.` does not ask for completions again.
                if !self.repeating {
                    action.effect = Some(host_command("completion", None));
                }
            }
            // A page cannot be suspended.
            "suspend" => return Action::default(),
            _ => {
                if let Some(motion) = word_motion(name) {
                    self.selection = self.selection.clone().transform(|range| {
                        let word = motion(text, range, count);
                        if name.starts_with("extend_") {
                            range.put_cursor(text, word.cursor(text), true)
                        } else {
                            word
                        }
                    });
                } else if let Some(motion) = SyntaxSelectionMotion::from_command(name) {
                    self.apply_motion(RepeatableMotion::SyntaxSelection(motion), 1, &mut action);
                } else if let Some((direction, object)) = syntax_object(name) {
                    let motion = RepeatableMotion::Syntax {
                        object,
                        direction,
                        count,
                    };
                    self.apply_motion(motion, 1, &mut action);
                } else {
                    action.effect = Some(host_command(name, context.count));
                }
            }
        }
        self.normalize();
        action
    }

    fn find_char(&mut self, direction: Direction, inclusive: bool, name: &str, count: usize) {
        self.pending_key = Some(PendingKey::Find(CharacterMotion {
            direction,
            inclusive,
            extend: name.starts_with("extend_"),
            count,
        }));
    }

    fn move_in_line(&mut self, extend: bool, target: impl Fn(RopeSlice, usize) -> usize) {
        let text = self.doc.slice(..);
        self.selection = self.selection.clone().transform(|range| {
            range.put_cursor(text, target(text, range.cursor_line(text)), extend)
        });
    }

    fn open_prompt(&mut self, kind: PromptKind, register: String) -> Effect {
        let history = self.read_register(&register);
        self.pending_prompt = Some(PendingPrompt {
            kind,
            selection: self.selection.clone(),
            top: self
                .frame
                .as_ref()
                .filter(|_| !kind.is_deferred())
                .map(|frame| frame.top),
            register,
        });
        Effect::Prompt { kind, history }
    }

    fn set_search(&mut self, register: String, pattern: String, action: &mut Action) {
        action.message = Some(format!("register '{register}' set to '{pattern}'"));
        if register != "_" {
            self.push_register(&register, pattern);
            action.registers_changed = true;
        }
        self.last_search_register = register;
    }

    // Adapted from helix-term's search_next_or_prev_impl (MPL-2.0).
    fn repeat_search(
        &mut self,
        backwards: bool,
        extend: bool,
        context: &Context,
        action: &mut Action,
    ) {
        let register = context
            .register
            .as_ref()
            .unwrap_or(&self.last_search_register);
        let Some(query) = self
            .registers
            .get(register)
            .and_then(|values| values.first())
        else {
            return;
        };
        let Some(regex) = self.config.search.regex(query) else {
            action.error = Some(format!("Invalid regex: {query}"));
            return;
        };
        for _ in 0..context.count() {
            match self.find_match(&regex, backwards, extend) {
                Ok(false) => (),
                Ok(true) => action.message = Some("Wrapped around document".into()),
                Err(error) => {
                    action.message = None;
                    action.error = Some(error.into());
                    break;
                }
            }
        }
    }

    // Adapted from helix-term's delete_selection_impl (MPL-2.0).
    fn delete(
        &mut self,
        register: Option<String>,
        changing: bool,
        count: usize,
        action: &mut Action,
    ) {
        if let Some(register) = register {
            let values = self.selected_texts();
            action.registers_changed = register != "_";
            action.effect = self.store(register, values);
        }
        let transaction = Transaction::delete_by_selection(&self.doc, &self.selection, |range| {
            (range.from(), range.to())
        });
        if changing && super::selects_whole_lines(&self.doc, &self.selection) {
            let deletion = self.batch(|session| {
                let mut action = Action::default();
                session.edit(transaction);
                if let Err(message) = session.open_line(true, count, false) {
                    action.message = Some(message.into());
                }
                action
            });
            action.changes = deletion.changes;
            action.message = deletion.message;
            self.mode = Mode::Insert;
            return;
        }
        if changing {
            self.mode = Mode::Insert;
        }
        action.changes = self.edit(transaction);
        self.exit_select_mode();
    }

    fn selected_texts(&self) -> Vec<String> {
        self.selection
            .fragments(self.doc.slice(..))
            .map(|value| value.into_owned())
            .collect()
    }

    fn yank(&mut self, register: String, action: &mut Action) {
        let values = self.selected_texts();
        let count = values.len();
        let plural = if count == 1 { "" } else { "s" };
        let message = format!("yanked {count} selection{plural} to register {register}");
        self.write_register(register, values, message, action);
        self.exit_select_mode();
    }
}

fn word_motion(name: &str) -> Option<fn(RopeSlice, Range, usize) -> Range> {
    let motion = name
        .strip_prefix("move_")
        .or_else(|| name.strip_prefix("extend_"))?;
    Some(match motion {
        "next_word_start" => movement::move_next_word_start,
        "next_word_end" => movement::move_next_word_end,
        "prev_word_start" => movement::move_prev_word_start,
        "prev_word_end" => movement::move_prev_word_end,
        "next_long_word_start" => movement::move_next_long_word_start,
        "next_long_word_end" => movement::move_next_long_word_end,
        "prev_long_word_start" => movement::move_prev_long_word_start,
        "prev_long_word_end" => movement::move_prev_long_word_end,
        "next_sub_word_start" => movement::move_next_sub_word_start,
        "next_sub_word_end" => movement::move_next_sub_word_end,
        "prev_sub_word_start" => movement::move_prev_sub_word_start,
        "prev_sub_word_end" => movement::move_prev_sub_word_end,
        _ => return None,
    })
}

fn syntax_object(name: &str) -> Option<(Direction, &'static str)> {
    let (direction, object) = if let Some(object) = name.strip_prefix("goto_next_") {
        (Direction::Forward, object)
    } else {
        (Direction::Backward, name.strip_prefix("goto_prev_")?)
    };
    let ch = match object {
        "function" => 'f',
        "class" => 't',
        "parameter" => 'a',
        "comment" => 'c',
        "entry" => 'e',
        "test" => 'T',
        _ => return None,
    };
    Some((direction, syntax_object_name(ch)?))
}
