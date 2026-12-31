//! The commands typed after `:` that need nothing from the host. Everything here is
//! adapted from helix-term::commands::typed and helix-view::expansion (MPL-2.0).

use std::borrow::Cow;
use std::fmt::Write;

use helix_core::command_line::{
    self, Args, ExpansionKind, Flag, Signature, Token, TokenKind, Tokenizer,
};
use helix_core::history::UndoKind;
use helix_core::indent::{IndentStyle, MAX_INDENT};
use helix_core::{Tendril, Transaction, graphemes, wrap};
use serde::Serialize;
use serde_json::{Value, json};

use super::{
    Action, ClipboardEdit, Effect, LanguageDefaults, Mode, PasteAt, PromptKind, PromptPhase,
    Session,
};

#[derive(Serialize)]
pub struct TypableCommand {
    name: &'static str,
    aliases: &'static [&'static str],
    help: &'static str,
    #[serde(skip)]
    signature: Signature,
    #[serde(skip)]
    run: fn(&mut Session, &Args, &mut Action) -> Result<(), String>,
}

const fn positionals(least: usize, most: Option<usize>) -> Signature {
    Signature {
        positionals: (least, most),
        ..Signature::DEFAULT
    }
}

const NO_ARGUMENTS: Signature = positionals(0, Some(0));
const ONE_OPTIONAL: Signature = positionals(0, Some(1));
/// Takes all of its input as it is, without quoting or flags.
const SHELL: Signature = Signature {
    raw_after: Some(1),
    ..positionals(1, Some(2))
};

pub const COMMANDS: &[TypableCommand] = &[
    TypableCommand {
        name: "goto",
        aliases: &["g"],
        help: "Goto line number.",
        signature: positionals(1, Some(1)),
        run: |session, args, _| session.goto_argument(args),
    },
    TypableCommand {
        name: "indent-style",
        aliases: &[],
        help: "Set the indentation style for editing. ('t' for tabs or 1-16 for number of spaces.)",
        signature: ONE_OPTIONAL,
        run: Session::set_indent_style,
    },
    TypableCommand {
        name: "earlier",
        aliases: &["ear"],
        help: "Jump back to an earlier point in edit history. Accepts a number of steps or a time span.",
        signature: ONE_OPTIONAL,
        run: |session, args, action| session.travel_to(args, true, action),
    },
    TypableCommand {
        name: "later",
        aliases: &["lat"],
        help: "Jump to a later point in edit history. Accepts a number of steps or a time span.",
        signature: ONE_OPTIONAL,
        run: |session, args, action| session.travel_to(args, false, action),
    },
    TypableCommand {
        name: "yank-join",
        aliases: &[],
        help: "Yank joined selections. A separator can be provided as first argument. Default value is newline.",
        signature: ONE_OPTIONAL,
        run: |session, args, action| {
            let register = session.default_register();
            session.yank_joined(args, &register, action)
        },
    },
    TypableCommand {
        name: "clipboard-yank",
        aliases: &[],
        help: "Yank main selection into system clipboard.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.yank_primary("+", action),
    },
    TypableCommand {
        name: "clipboard-yank-join",
        aliases: &[],
        help: "Yank joined selections into system clipboard. A separator can be provided as first argument. Default value is newline.",
        signature: ONE_OPTIONAL,
        run: |session, args, action| session.yank_joined(args, "+", action),
    },
    TypableCommand {
        name: "primary-clipboard-yank",
        aliases: &[],
        help: "Yank main selection into system primary clipboard.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.yank_primary("*", action),
    },
    TypableCommand {
        name: "primary-clipboard-yank-join",
        aliases: &[],
        help: "Yank joined selections into system primary clipboard. A separator can be provided as first argument. Default value is newline.",
        signature: ONE_OPTIONAL,
        run: |session, args, action| session.yank_joined(args, "*", action),
    },
    TypableCommand {
        name: "clipboard-paste-after",
        aliases: &[],
        help: "Paste system clipboard after selections.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.paste_clipboard("+", PasteAt::After, action),
    },
    TypableCommand {
        name: "clipboard-paste-before",
        aliases: &[],
        help: "Paste system clipboard before selections.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.paste_clipboard("+", PasteAt::Before, action),
    },
    TypableCommand {
        name: "clipboard-paste-replace",
        aliases: &[],
        help: "Replace selections with content of system clipboard.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.replace_with_clipboard("+", action),
    },
    TypableCommand {
        name: "primary-clipboard-paste-after",
        aliases: &[],
        help: "Paste primary clipboard after selections.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.paste_clipboard("*", PasteAt::After, action),
    },
    TypableCommand {
        name: "primary-clipboard-paste-before",
        aliases: &[],
        help: "Paste primary clipboard before selections.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.paste_clipboard("*", PasteAt::Before, action),
    },
    TypableCommand {
        name: "primary-clipboard-paste-replace",
        aliases: &[],
        help: "Replace selections with content of system primary clipboard.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| session.replace_with_clipboard("*", action),
    },
    TypableCommand {
        name: "character-info",
        aliases: &["char"],
        help: "Get info about the character under the primary cursor.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| {
            action.message = session.character_info();
            Ok(())
        },
    },
    TypableCommand {
        name: "tree-sitter-scopes",
        aliases: &[],
        help: "Display tree sitter scopes, primarily for theming and development.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| {
            action.message = Some(session.syntax_scopes());
            Ok(())
        },
    },
    TypableCommand {
        name: "tree-sitter-subtree",
        aliases: &["ts-subtree"],
        help: "Display the smallest tree-sitter subtree that spans the primary selection, primarily for debugging queries.",
        signature: NO_ARGUMENTS,
        run: |session, _, action| {
            action.message = session.syntax_subtree();
            Ok(())
        },
    },
    TypableCommand {
        name: "set-language",
        aliases: &["lang"],
        help: "Set the language of current buffer (show current language if no value specified).",
        signature: ONE_OPTIONAL,
        run: Session::set_language,
    },
    TypableCommand {
        name: "set-option",
        aliases: &["set"],
        help: "Set a config option at runtime.\nFor example to set the scroll margins, use `:set scrolloff 3`.",
        signature: Signature {
            raw_after: Some(1),
            ..positionals(2, Some(2))
        },
        run: Session::set_option,
    },
    TypableCommand {
        name: "toggle-option",
        aliases: &["toggle"],
        help: "Toggle a config option at runtime.\nFor example to toggle auto pairs, use `:toggle auto-pairs`.",
        signature: Signature {
            raw_after: Some(1),
            ..positionals(1, None)
        },
        run: Session::toggle_option,
    },
    TypableCommand {
        name: "get-option",
        aliases: &["get"],
        help: "Get the current value of a config option.",
        signature: positionals(1, Some(1)),
        run: Session::get_option,
    },
    TypableCommand {
        name: "sort",
        aliases: &[],
        help: "Sort ranges in selection.",
        signature: Signature {
            flags: &[
                Flag {
                    name: "insensitive",
                    alias: Some('i'),
                    doc: "sort the ranges case-insensitively",
                    ..Flag::DEFAULT
                },
                Flag {
                    name: "reverse",
                    alias: Some('r'),
                    doc: "sort ranges in reverse order",
                    ..Flag::DEFAULT
                },
            ],
            ..NO_ARGUMENTS
        },
        run: Session::sort,
    },
    TypableCommand {
        name: "reflow",
        aliases: &[],
        help: "Hard-wrap the current selection of lines to a given width.",
        signature: ONE_OPTIONAL,
        run: Session::reflow,
    },
    TypableCommand {
        name: "insert-output",
        aliases: &[],
        help: "Run shell command, inserting output before each selection.",
        signature: SHELL,
        run: |session, args, action| session.shell(PromptKind::InsertOutput, args, action),
    },
    TypableCommand {
        name: "append-output",
        aliases: &[],
        help: "Run shell command, appending output after each selection.",
        signature: SHELL,
        run: |session, args, action| session.shell(PromptKind::AppendOutput, args, action),
    },
    TypableCommand {
        name: "pipe",
        aliases: &["|"],
        help: "Pipe each selection to the shell command.",
        signature: SHELL,
        run: |session, args, action| session.shell(PromptKind::Pipe, args, action),
    },
    TypableCommand {
        name: "pipe-to",
        aliases: &[],
        help: "Pipe each selection to the shell command, ignoring output.",
        signature: SHELL,
        run: |session, args, action| session.shell(PromptKind::PipeTo, args, action),
    },
    TypableCommand {
        name: "clear-register",
        aliases: &[],
        help: "Clear given register. If no argument is provided, clear all registers.",
        signature: ONE_OPTIONAL,
        run: Session::clear_register,
    },
    TypableCommand {
        name: "echo",
        aliases: &[],
        help: "Prints the given arguments to the statusline.",
        signature: positionals(1, None),
        run: |_, args, action| {
            action.message = Some(args.join(" "));
            Ok(())
        },
    },
    TypableCommand {
        name: "noop",
        aliases: &[],
        help: "Does nothing.",
        signature: positionals(0, None),
        run: |_, _, _| Ok(()),
    },
];

fn find(name: &str) -> Option<&'static TypableCommand> {
    COMMANDS
        .iter()
        .find(|command| command.name == name || command.aliases.contains(&name))
}

impl Session {
    /// Runs a command line when it is submitted, and previews `:goto` while the user types.
    /// The host looks up any command that is not handled.
    pub(super) fn command_line(&mut self, phase: PromptPhase, line: &str) -> Action {
        let (name, rest, _) = command_line::split(line);
        // A number is a line to go to.
        let (name, rest) = if name.parse::<usize>().is_ok() && rest.trim().is_empty() {
            ("goto", name)
        } else {
            (name, rest)
        };
        let Some(command) = find(name) else {
            return Action::default();
        };
        let mut action = Action {
            handled: true,
            ..Action::default()
        };
        match phase {
            PromptPhase::Submit => {
                let result = self
                    .parse_arguments(rest, command.signature)
                    .and_then(|args| (command.run)(self, &args, &mut action));
                if let Err(error) = result {
                    action.error = Some(format!("'{}': {error}", command.name));
                }
            }
            _ if command.name != "goto" => (),
            PromptPhase::Cancel => self.cancel_goto(),
            PromptPhase::Update | PromptPhase::Recall => self.preview_goto(rest),
        }
        action
    }

    fn parse_arguments<'a>(&self, line: &'a str, signature: Signature) -> Result<Args<'a>, String> {
        Args::parse(line, signature, true, |token| Ok(self.expand(token)?))
            .map_err(|error| error.to_string())
    }

    fn preview_goto(&mut self, args: &str) {
        let args = Args::parse(args, positionals(1, Some(1)), false, |token| {
            Ok(token.content)
        })
        .expect("arguments are not validated");
        if let Some(line) = args.first() {
            // The error of an incomplete line only matters once it is submitted.
            let _ = self.goto_typed_line(line);
        } else {
            self.cancel_goto();
        }
    }

    fn goto_argument(&mut self, args: &Args) -> Result<(), String> {
        self.goto_typed_line(&args[0])?;
        if let Some(origin) = self.goto_origin.take() {
            self.jumps.push(origin);
        }
        Ok(())
    }

    fn goto_typed_line(&mut self, line: &str) -> Result<(), String> {
        self.goto_origin
            .get_or_insert_with(|| self.selection.clone());
        let line = line.parse::<u64>().map_err(|error| error.to_string())?;
        // hx accepts line 0 but does not move to it.
        if let Some(line) = line.checked_sub(1) {
            let line = usize::try_from(line).unwrap_or(usize::MAX);
            self.goto_line(line, self.mode == Mode::Select);
            self.normalize();
        }
        Ok(())
    }

    fn cancel_goto(&mut self) {
        if let Some(origin) = self.goto_origin.take() {
            self.selection = origin;
            self.normalize();
        }
    }

    fn expand<'a>(&self, token: Token<'a>) -> Result<Cow<'a, str>, String> {
        match token.kind {
            TokenKind::Unquoted | TokenKind::Quoted(_) => Ok(token.content),
            TokenKind::Expand => self.expand_text(token.content),
            TokenKind::Expansion(ExpansionKind::Variable) => self
                .expand_variable(&token.content)
                .map(Cow::Owned)
                .ok_or_else(|| format!("unknown variable '{}'", token.content)),
            TokenKind::Expansion(ExpansionKind::Unicode) => u32::from_str_radix(&token.content, 16)
                .ok()
                .and_then(char::from_u32)
                .map(|ch| Cow::Owned(ch.to_string()))
                .ok_or_else(|| {
                    format!(
                        "could not interpret '{}' as a Unicode character code",
                        token.content
                    )
                }),
            // The arguments are needed at once, but a host runs shell commands later.
            TokenKind::Expansion(ExpansionKind::Shell) => {
                Err("shell expansions are not available in this editor".into())
            }
            TokenKind::ExpansionKind => unreachable!("only incomplete lines end in one"),
        }
    }

    fn expand_text<'a>(&self, content: Cow<'a, str>) -> Result<Cow<'a, str>, String> {
        let mut expanded = String::new();
        let mut start = 0;
        while let Some(offset) = content[start..].find('%') {
            let index = start + offset;
            if content[index + 1..].starts_with('%') {
                // Two percent signs stand for one.
                expanded.push_str(&content[start..=index]);
                start = index + 2;
            } else {
                expanded.push_str(&content[start..index]);
                let mut tokenizer = Tokenizer::new(&content[index..], true);
                let token = tokenizer
                    .parse_percent_token()
                    .expect("the text starts with a percent sign")
                    .map_err(|error| error.to_string())?;
                expanded.push_str(&self.expand(token)?);
                start = index + tokenizer.pos();
            }
        }
        if expanded.is_empty() {
            return Ok(content);
        }
        expanded.push_str(&content[start..]);
        Ok(Cow::Owned(expanded))
    }

    fn expand_variable(&self, name: &str) -> Option<String> {
        let text = self.doc.slice(..);
        let range = self.selection.primary();
        Some(match name {
            "cursor_line" => (range.cursor_line(text) + 1).to_string(),
            "cursor_column" => {
                let position = helix_core::coords_at_pos(text, range.cursor(text));
                (position.col + 1).to_string()
            }
            // The host does not tell what it calls the document.
            "buffer_name" => "[scratch]".into(),
            "line_ending" => self.line_ending.as_str().into(),
            "language" => self.language_name().into(),
            "selection" => range.fragment(text).into(),
            "selection_line_start" => (range.line_range(text).0 + 1).to_string(),
            "selection_line_end" => (range.line_range(text).1 + 1).to_string(),
            _ => return None,
        })
    }

    fn language_name(&self) -> &str {
        self.language.as_deref().unwrap_or("text")
    }

    fn set_indent_style(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        let Some(style) = args.first() else {
            action.message = Some(match self.indent_style {
                IndentStyle::Tabs => "tabs".into(),
                IndentStyle::Spaces(1) => "1 space".into(),
                IndentStyle::Spaces(count) => format!("{count} spaces"),
            });
            return Ok(());
        };
        self.indent_style = if style == "0" || "tabs".starts_with(&style.to_lowercase()) {
            IndentStyle::Tabs
        } else {
            style
                .parse()
                .ok()
                .filter(|count| (1..=MAX_INDENT).contains(count))
                .map(IndentStyle::Spaces)
                .ok_or("invalid indent style")?
        };
        Ok(())
    }

    fn travel_to(
        &mut self,
        args: &Args,
        backward: bool,
        action: &mut Action,
    ) -> Result<(), String> {
        let kind: UndoKind = args.join(" ").parse()?;
        self.travel_history(backward, 1, action, |history| {
            if backward {
                history.earlier(kind)
            } else {
                history.later(kind)
            }
        });
        Ok(())
    }

    fn write_register(
        &mut self,
        register: &str,
        value: String,
        status: String,
        action: &mut Action,
    ) {
        match register {
            "#" | "." | "%" => {
                action.error = Some(format!("Register {register} does not support writing"));
                return;
            }
            "+" | "*" => {
                action.effect = Some(Effect::WriteClipboard {
                    text: value.clone(),
                });
            }
            _ => (),
        }
        action.message = Some(status);
        if register != "_" {
            self.registers.insert(register.into(), vec![value]);
            action.registers_changed = true;
        }
    }

    fn yank_joined(
        &mut self,
        args: &Args,
        register: &str,
        action: &mut Action,
    ) -> Result<(), String> {
        let separator = args.first().unwrap_or(self.line_ending.as_str());
        let mut joined = String::new();
        for fragment in self.selection.fragments(self.doc.slice(..)) {
            if !joined.is_empty() {
                joined.push_str(separator);
            }
            joined.push_str(&fragment);
        }
        let count = self.selection.len();
        let plural = if count == 1 { "" } else { "s" };
        let status = format!("joined and yanked {count} selection{plural} to register {register}");
        self.write_register(register, joined, status, action);
        Ok(())
    }

    fn yank_primary(&mut self, register: &str, action: &mut Action) -> Result<(), String> {
        let text = self.selection.primary().fragment(self.doc.slice(..)).into();
        let status = format!("yanked primary selection to register {register}");
        self.write_register(register, text, status, action);
        Ok(())
    }

    fn paste_clipboard(
        &mut self,
        register: &str,
        at: PasteAt,
        action: &mut Action,
    ) -> Result<(), String> {
        let mode = self.mode;
        *action = self.read_clipboard(register.into(), ClipboardEdit::Paste { at, mode }, 1);
        Ok(())
    }

    fn replace_with_clipboard(
        &mut self,
        register: &str,
        action: &mut Action,
    ) -> Result<(), String> {
        *action = self.read_clipboard(register.into(), ClipboardEdit::Replace, 1);
        Ok(())
    }

    fn clear_register(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        let clear_clipboard = || Effect::WriteClipboard {
            text: String::new(),
        };
        let Some(register) = args.first() else {
            self.registers.clear();
            action.registers_changed = true;
            action.effect = Some(clear_clipboard());
            action.message = Some("All registers cleared".into());
            return Ok(());
        };
        if register.chars().count() != 1 {
            return Err(format!("Invalid register {register}"));
        }
        let clipboard = matches!(register, "+" | "*");
        if self.registers.remove(register).is_some() || clipboard {
            action.registers_changed = true;
            action.effect = clipboard.then(clear_clipboard);
            action.message = Some(format!("Register {register} cleared"));
        } else {
            action.error = Some(format!("Register {register} not found"));
        }
        Ok(())
    }

    fn character_info(&self) -> Option<String> {
        let text = self.doc.slice(..);
        let start = self.primary_cursor();
        let end = graphemes::next_grapheme_boundary(text, start);
        if start == end {
            return None;
        }
        let grapheme = text.slice(start..end).to_string();
        let mut info = String::from("\"");
        for ch in grapheme.chars() {
            match ch {
                '\0' => info.push_str("\\0"),
                '\t' => info.push_str("\\t"),
                '\n' => info.push_str("\\n"),
                '\r' => info.push_str("\\r"),
                _ => info.push(ch),
            }
        }
        let codes: Vec<_> = grapheme
            .chars()
            .map(|ch| format!("U+{:0>4x}", u32::from(ch)))
            .collect();
        let _ = write!(info, "\" ({})", codes.join(" "));
        if let [byte] = grapheme.as_bytes() {
            let _ = write!(info, " Dec {byte}");
        }
        info.push_str(" Hex");
        for (i, ch) in grapheme.chars().enumerate() {
            if i != 0 {
                info.push_str(" +");
            }
            for byte in ch.encode_utf8(&mut [0; 4]).bytes() {
                let _ = write!(info, " {byte:0>2x}");
            }
        }
        Some(info)
    }

    fn syntax_scopes(&self) -> String {
        #[cfg(target_os = "wasi")]
        if let Some(syntax) = &self.syntax {
            return syntax.scopes(self.doc.slice(..), self.primary_cursor());
        }
        "[]".into()
    }

    fn syntax_subtree(&self) -> Option<String> {
        #[cfg(target_os = "wasi")]
        if let Some(syntax) = &self.syntax {
            return syntax.subtree(self.doc.slice(..), self.selection.primary());
        }
        None
    }

    fn set_language(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        let Some(language) = args.first() else {
            action.message = Some(self.language_name().into());
            return Ok(());
        };
        let language = (language != "text").then_some(language);
        if let Some(language) = language
            && !LanguageDefaults::is_known(language)
        {
            return Err(format!("invalid language id: {language}"));
        }
        let defaults = LanguageDefaults::new(language);
        self.language = language.map(String::from);
        self.line_comment = defaults.line_comment;
        self.block_comments = defaults.block_comments;
        self.tab_width = defaults.tab_width;
        self.detect_format(defaults.indent_style);
        #[cfg(target_os = "wasi")]
        {
            self.syntax = crate::syntax::SyntaxSession::new(language, &self.doc);
        }
        Ok(())
    }

    /// Changes one option through JSON, which knows the names and types of all of them.
    fn update_option(
        &mut self,
        key: &str,
        update: impl FnOnce(&mut Value) -> Result<(), String>,
        invalid: impl FnOnce(serde_json::Error) -> String,
    ) -> Result<(), String> {
        let mut config = json!(self.config);
        let value = config
            .pointer_mut(&format!("/{}", key.replace('.', "/")))
            .ok_or_else(|| format!("Unknown key `{key}`"))?;
        update(value)?;
        let config = serde_json::from_value(config).map_err(invalid)?;
        self.configure(config);
        Ok(())
    }

    fn set_option(&mut self, args: &Args, _action: &mut Action) -> Result<(), String> {
        let (key, text) = (args[0].to_lowercase(), args[1].trim());
        let invalid = || format!("Could not parse field `{text}`");
        self.update_option(
            &key,
            |value| {
                *value = if value.is_string() {
                    text.into()
                } else {
                    text.parse().map_err(|_| invalid())?
                };
                Ok(())
            },
            |_| invalid(),
        )
    }

    fn toggle_option(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        let key = args[0].to_lowercase();
        let mut status = None;
        self.update_option(
            &key,
            |value| {
                *value = next_value(&key, value, args)?;
                status = Some(format!("'{key}' is now set to {value}"));
                Ok(())
            },
            |error| format!("Failed to parse config: {error}"),
        )?;
        action.message = status;
        Ok(())
    }

    fn get_option(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        let key = args[0].to_lowercase();
        let config = json!(self.config);
        let value = config
            .pointer(&format!("/{}", key.replace('.', "/")))
            .ok_or_else(|| format!("Unknown key `{key}`"))?;
        action.message = Some(value.to_string());
        Ok(())
    }

    fn sort(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        if self.selection.len() == 1 {
            return Err("Sorting requires multiple selections. Hint: split selection first".into());
        }
        let mut fragments: Vec<Tendril> = self
            .selection
            .slices(self.doc.slice(..))
            .map(|fragment| fragment.chunks().collect())
            .collect();
        // Both orders keep equal ranges in place.
        let insensitive = args.has_flag("insensitive");
        let reverse = args.has_flag("reverse");
        fragments.sort_by(|a, b| {
            let (a, b) = if reverse { (b, a) } else { (a, b) };
            if insensitive {
                a.to_lowercase().cmp(&b.to_lowercase())
            } else {
                a.cmp(b)
            }
        });
        let transaction = Transaction::change(
            &self.doc,
            self.selection
                .iter()
                .zip(fragments)
                .map(|(range, fragment)| (range.from(), range.to(), Some(fragment))),
        );
        action.changes = self.edit(transaction);
        Ok(())
    }

    fn reflow(&mut self, args: &Args, action: &mut Action) -> Result<(), String> {
        let width = match args.first() {
            Some(width) => width
                .parse()
                .map_err(|error: std::num::ParseIntError| error.to_string())?,
            None => self.config.text_width,
        };
        let text = self.doc.slice(..);
        let transaction = Transaction::change_by_selection(&self.doc, &self.selection, |range| {
            let reflowed = wrap::reflow_hard_wrap(&range.fragment(text), width);
            (range.from(), range.to(), Some(reflowed))
        });
        action.changes = self.edit(transaction);
        Ok(())
    }

    fn shell(&mut self, kind: PromptKind, args: &Args, action: &mut Action) -> Result<(), String> {
        action.effect = Some(self.run_shell(kind, args.join(" ")));
        Ok(())
    }
}

/// What `:toggle` changes an option to.
fn next_value(key: &str, value: &Value, args: &Args) -> Result<Value, String> {
    let kind = match value {
        Value::Bool(enabled) => {
            return if args.len() == 1 {
                Ok(Value::Bool(!enabled))
            } else {
                Err(format!(
                    "Bad arguments. For boolean configurations use: `:toggle {key}`"
                ))
            };
        }
        Value::Null => return Err(format!("Configuration {key} cannot be toggled")),
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    };
    if args.len() != 2 {
        return Err(format!(
            "Bad arguments. For {kind} configurations use: `:toggle {key} val1 val2 ...`"
        ));
    }
    let values: Vec<Value> = if value.is_string() {
        Tokenizer::new(&args[1], true)
            .map(|token| token.map(|token| token.content.into()))
            .collect::<Result<_, _>>()
            .map_err(|error| format!("failed to parse values: {error}"))?
    } else {
        serde_json::Deserializer::from_str(&args[1])
            .into_iter()
            .collect::<Result<_, _>>()
            .map_err(|error| format!("failed to parse value: {error}"))?
    };
    if let Some(other) = values
        .iter()
        .find(|other| std::mem::discriminant(*other) != std::mem::discriminant(value))
    {
        return Err(format!(
            "value '{other}' has a different type than '{value}'"
        ));
    }
    values
        .iter()
        .skip_while(|other| *other != value)
        .nth(1)
        .or(values.first())
        .cloned()
        .ok_or_else(|| "missing values".into())
}
