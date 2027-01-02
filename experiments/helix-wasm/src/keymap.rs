// The dispatch is adapted from helix-term's Keymaps and KeyTrie, and the tables from its
// default keymap and static_commands (MPL-2.0).

use std::{collections::BTreeMap, rc::Rc};

use serde_json::{Map, Value};

use crate::macros::{parse_key, parse_macro};
use crate::session::Mode;

/// What a key runs, in the notation of an hx config.
#[derive(Clone)]
pub(crate) enum Command {
    Static(&'static str),
    /// A command line, without its `:`.
    Typed(String),
    /// The keys of a macro, without its `@`.
    Macro(Vec<String>),
}

impl Command {
    fn parse(text: &str) -> Result<Self, String> {
        if let Some(line) = text.strip_prefix(':') {
            let name = line.split_whitespace().next().unwrap_or_default();
            // Only the command line itself reads a number as a line to go to.
            if name.is_empty() || name.parse::<usize>().is_ok() {
                return Err(format!("No TypableCommand named '{text}'"));
            }
            return Ok(Self::Typed(line.into()));
        }
        if let Some(keys) = text.strip_prefix('@') {
            return parse_macro(keys).map(Self::Macro);
        }
        find_static(text)
            .map(Self::Static)
            .ok_or_else(|| format!("No command named '{text}'"))
    }
}

pub(crate) fn find_static(name: &str) -> Option<&'static str> {
    STATIC_COMMANDS.iter().copied().find(|known| *known == name)
}

enum Trie {
    Commands(Rc<[Command]>),
    Node(Node),
}

#[derive(Default)]
struct Node {
    keys: BTreeMap<String, Trie>,
    /// Stays in use after a command, until Escape.
    sticky: bool,
}

impl Node {
    fn defaults(mut self, table: &[(&str, &'static str)]) -> Self {
        for (path, command) in table {
            let mut node = &mut self;
            let mut keys = path.split(' ').peekable();
            while let Some(key) = keys.next() {
                if keys.peek().is_none() {
                    let command = Trie::Commands(Rc::new([Command::Static(command)]));
                    node.keys.insert(key.into(), command);
                    break;
                }
                let child = node
                    .keys
                    .entry(key.into())
                    .or_insert_with(|| Trie::Node(Self::default()));
                let Trie::Node(child) = child else {
                    unreachable!("no default key is also a prefix");
                };
                node = child;
            }
        }
        for path in STICKY {
            let keys: Vec<_> = path.split(' ').map(String::from).collect();
            if let Some(node) = self.find_mut(&keys) {
                node.sticky = true;
            }
        }
        self
    }

    fn find(&self, path: &[String]) -> Option<&Self> {
        path.iter()
            .try_fold(self, |node, key| match node.keys.get(key)? {
                Trie::Node(node) => Some(node),
                Trie::Commands(_) => None,
            })
    }

    fn find_mut(&mut self, path: &[String]) -> Option<&mut Self> {
        path.iter()
            .try_fold(self, |node, key| match node.keys.get_mut(key)? {
                Trie::Node(node) => Some(node),
                Trie::Commands(_) => None,
            })
    }

    /// Adds the keys of a config. Only the keys that it names change.
    fn merge(&mut self, keys: &Map<String, Value>) -> Result<(), String> {
        for (name, value) in keys {
            let key = parse_key(name)?;
            let commands: Vec<_> = match value {
                Value::Object(keys) => {
                    if let Some(Trie::Node(node)) = self.keys.get_mut(&key) {
                        node.merge(keys)?;
                    } else {
                        let mut node = Self::default();
                        node.merge(keys)?;
                        self.keys.insert(key, Trie::Node(node));
                    }
                    continue;
                }
                Value::String(command) => vec![Command::parse(command)?],
                Value::Array(commands) => commands
                    .iter()
                    .map(|command| Command::parse(command.as_str().ok_or_else(|| invalid(name))?))
                    .collect::<Result<_, _>>()?,
                _ => return Err(invalid(name)),
            };
            if value.is_array()
                && commands
                    .iter()
                    .any(|command| matches!(command, Command::Macro(_)))
            {
                return Err("macro keybindings may not be used in command sequences".into());
            }
            self.keys.insert(key, Trie::Commands(commands.into()));
        }
        Ok(())
    }
}

fn invalid(key: &str) -> String {
    format!("The key '{key}' needs a command, list of commands, or sub-keymap")
}

pub(crate) enum Match {
    Commands(Rc<[Command]>),
    Pending,
    /// The keys so far lead nowhere.
    Cancelled(Vec<String>),
    NotFound,
}

pub(crate) struct Keymap {
    normal: Node,
    select: Node,
    insert: Node,
    /// The keys so far of a longer one, after those of the sticky keys.
    pending: Vec<String>,
    /// The mode and keys that opened the keys that stay in use.
    sticky: Option<(Mode, Vec<String>)>,
}

impl Keymap {
    pub(crate) fn new(config: Option<&Value>) -> Result<Self, String> {
        let mut keymap = Self {
            normal: Node::default().defaults(NORMAL),
            select: Node::default().defaults(NORMAL).defaults(SELECT),
            insert: Node::default().defaults(INSERT),
            pending: Vec::new(),
            sticky: None,
        };
        let modes = match config {
            None | Some(Value::Null) => return Ok(keymap),
            Some(Value::Object(modes)) => modes,
            Some(_) => return Err("The keys need a keymap for each mode".into()),
        };
        for (mode, keys) in modes {
            let node = match mode.as_str() {
                "normal" => &mut keymap.normal,
                "select" => &mut keymap.select,
                "insert" => &mut keymap.insert,
                _ => return Err(format!("Invalid mode '{mode}'")),
            };
            let keys = keys
                .as_object()
                .ok_or_else(|| format!("The keys of '{mode}' mode need to be a keymap"))?;
            node.merge(keys)?;
        }
        Ok(keymap)
    }

    fn mode(&self, mode: Mode) -> &Node {
        match mode {
            Mode::Normal => &self.normal,
            Mode::Select => &self.select,
            Mode::Insert => &self.insert,
        }
    }

    fn root(&self, mode: Mode) -> &Node {
        self.sticky
            .as_ref()
            .and_then(|(mode, path)| self.mode(*mode).find(path))
            .unwrap_or_else(|| self.mode(mode))
    }

    pub(crate) fn is_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub(crate) fn is_sticky(&self) -> bool {
        self.sticky.is_some()
    }

    pub(crate) fn clear(&mut self) {
        self.pending.clear();
        self.sticky = None;
    }

    /// Whether the key would do something next.
    pub(crate) fn is_bound(&self, mode: Mode, key: &str) -> bool {
        self.root(mode)
            .find(&self.pending)
            .is_some_and(|node| node.keys.contains_key(key))
    }

    /// Whether a digit has a meaning of its own. As in hx, this ignores sticky keys.
    pub(crate) fn binds_digit(&self, mode: Mode, key: &str) -> bool {
        self.mode(mode)
            .find(&self.pending)
            .is_some_and(|node| node.keys.contains_key(key))
    }

    /// Which of the default menus is open, or "target" for any other keys.
    pub(crate) fn menu(&self) -> Option<&'static str> {
        let (mode, sticky) = match &self.sticky {
            Some((mode, path)) => (Some(*mode), path.as_slice()),
            None => (None, Default::default()),
        };
        let path: Vec<_> = sticky
            .iter()
            .chain(&self.pending)
            .map(String::as_str)
            .collect();
        Some(match path.as_slice() {
            [] => return None,
            _ if mode == Some(Mode::Insert) => "target",
            ["g"] => "goto",
            ["z" | "Z"] => "view",
            ["Ctrl-w"] | ["Ctrl-w", "n"] | ["Space", "w"] | ["Space", "w", "n"] => "window",
            ["Space"] | ["Space", "G"] | ["Space", "G", "s"] => "space",
            _ => "target",
        })
    }

    /// Takes the next key. Escape cancels the keys so far, or else the sticky keys.
    pub(crate) fn press(&mut self, mode: Mode, key: &str) -> Match {
        if key == "Escape" {
            if self.is_pending() {
                // hx does not count Escape among the cancelled keys.
                return Match::Cancelled(std::mem::take(&mut self.pending));
            }
            self.sticky = None;
        }
        let was_pending = self.is_pending();
        let found = self
            .root(mode)
            .find(&self.pending)
            .and_then(|node| node.keys.get(key));
        match found {
            Some(Trie::Commands(commands)) => {
                let commands = Rc::clone(commands);
                self.pending.clear();
                Match::Commands(commands)
            }
            Some(Trie::Node(node)) => {
                let sticky = node.sticky;
                self.pending.push(key.into());
                if sticky {
                    let (mode, mut path) = self.sticky.take().unwrap_or((mode, Vec::new()));
                    path.append(&mut self.pending);
                    self.sticky = Some((mode, path));
                }
                Match::Pending
            }
            None if was_pending => {
                let mut keys = std::mem::take(&mut self.pending);
                keys.push(key.into());
                Match::Cancelled(keys)
            }
            None => Match::NotFound,
        }
    }
}

const STICKY: [&str; 2] = ["Z", "Space G"];

const NORMAL: &[(&str, &str)] = &[
    ("h", "move_char_left"),
    ("ArrowLeft", "move_char_left"),
    ("j", "move_visual_line_down"),
    ("ArrowDown", "move_visual_line_down"),
    ("k", "move_visual_line_up"),
    ("ArrowUp", "move_visual_line_up"),
    ("l", "move_char_right"),
    ("ArrowRight", "move_char_right"),
    ("t", "find_till_char"),
    ("f", "find_next_char"),
    ("T", "till_prev_char"),
    ("F", "find_prev_char"),
    ("r", "replace"),
    ("R", "replace_with_yanked"),
    ("Alt-.", "repeat_last_motion"),
    ("~", "switch_case"),
    ("`", "switch_to_lowercase"),
    ("Alt-`", "switch_to_uppercase"),
    ("Home", "goto_line_start"),
    ("End", "goto_line_end"),
    ("w", "move_next_word_start"),
    ("b", "move_prev_word_start"),
    ("e", "move_next_word_end"),
    ("W", "move_next_long_word_start"),
    ("B", "move_prev_long_word_start"),
    ("E", "move_next_long_word_end"),
    ("v", "select_mode"),
    ("G", "goto_line"),
    ("g g", "goto_file_start"),
    ("g |", "goto_column"),
    ("g e", "goto_last_line"),
    ("g f", "goto_file"),
    ("g h", "goto_line_start"),
    ("g l", "goto_line_end"),
    ("g s", "goto_first_nonwhitespace"),
    ("g d", "goto_definition"),
    ("g D", "goto_declaration"),
    ("g y", "goto_type_definition"),
    ("g r", "goto_reference"),
    ("g i", "goto_implementation"),
    ("g t", "goto_window_top"),
    ("g c", "goto_window_center"),
    ("g b", "goto_window_bottom"),
    ("g a", "goto_last_accessed_file"),
    ("g m", "goto_last_modified_file"),
    ("g n", "goto_next_buffer"),
    ("g p", "goto_previous_buffer"),
    ("g k", "move_line_up"),
    ("g j", "move_line_down"),
    ("g .", "goto_last_modification"),
    ("g w", "goto_word"),
    (":", "command_mode"),
    ("i", "insert_mode"),
    ("I", "insert_at_line_start"),
    ("a", "append_mode"),
    ("A", "insert_at_line_end"),
    ("o", "open_below"),
    ("O", "open_above"),
    ("d", "delete_selection"),
    ("Alt-d", "delete_selection_noyank"),
    ("c", "change_selection"),
    ("Alt-c", "change_selection_noyank"),
    ("C", "copy_selection_on_next_line"),
    ("Alt-C", "copy_selection_on_prev_line"),
    ("s", "select_regex"),
    ("Alt-s", "split_selection_on_newline"),
    ("Alt--", "merge_selections"),
    ("Alt-_", "merge_consecutive_selections"),
    ("S", "split_selection"),
    (";", "collapse_selection"),
    ("Alt-;", "flip_selections"),
    ("Alt-o", "expand_selection"),
    ("Alt-ArrowUp", "expand_selection"),
    ("Alt-i", "shrink_selection"),
    ("Alt-ArrowDown", "shrink_selection"),
    ("Alt-I", "select_all_children"),
    ("Alt-Shift-ArrowDown", "select_all_children"),
    ("Alt-p", "select_prev_sibling"),
    ("Alt-ArrowLeft", "select_prev_sibling"),
    ("Alt-n", "select_next_sibling"),
    ("Alt-ArrowRight", "select_next_sibling"),
    ("Alt-e", "move_parent_node_end"),
    ("Alt-b", "move_parent_node_start"),
    ("Alt-a", "select_all_siblings"),
    ("%", "select_all"),
    ("x", "extend_line_below"),
    ("X", "extend_to_line_bounds"),
    ("Alt-x", "shrink_to_line_bounds"),
    ("m m", "match_brackets"),
    ("m s", "surround_add"),
    ("m r", "surround_replace"),
    ("m d", "surround_delete"),
    ("m a", "select_textobject_around"),
    ("m i", "select_textobject_inner"),
    ("[ d", "goto_prev_diag"),
    ("[ D", "goto_first_diag"),
    ("[ g", "goto_prev_change"),
    ("[ G", "goto_first_change"),
    ("[ f", "goto_prev_function"),
    ("[ t", "goto_prev_class"),
    ("[ a", "goto_prev_parameter"),
    ("[ c", "goto_prev_comment"),
    ("[ e", "goto_prev_entry"),
    ("[ T", "goto_prev_test"),
    ("[ p", "goto_prev_paragraph"),
    ("[ Space", "add_newline_above"),
    ("] d", "goto_next_diag"),
    ("] D", "goto_last_diag"),
    ("] g", "goto_next_change"),
    ("] G", "goto_last_change"),
    ("] f", "goto_next_function"),
    ("] t", "goto_next_class"),
    ("] a", "goto_next_parameter"),
    ("] c", "goto_next_comment"),
    ("] e", "goto_next_entry"),
    ("] T", "goto_next_test"),
    ("] p", "goto_next_paragraph"),
    ("] Space", "add_newline_below"),
    ("/", "search"),
    ("?", "rsearch"),
    ("n", "search_next"),
    ("N", "search_prev"),
    ("*", "search_selection_detect_word_boundaries"),
    ("Alt-*", "search_selection"),
    ("u", "undo"),
    ("U", "redo"),
    ("Alt-u", "earlier"),
    ("Alt-U", "later"),
    ("y", "yank"),
    ("p", "paste_after"),
    ("P", "paste_before"),
    ("Q", "record_macro"),
    ("q", "replay_macro"),
    (">", "indent"),
    ("<", "unindent"),
    ("=", "format_selections"),
    ("J", "join_selections"),
    ("Alt-J", "join_selections_space"),
    ("K", "keep_selections"),
    ("Alt-K", "remove_selections"),
    (",", "keep_primary_selection"),
    ("Alt-,", "remove_primary_selection"),
    ("&", "align_selections"),
    ("_", "trim_selections"),
    ("(", "rotate_selections_backward"),
    (")", "rotate_selections_forward"),
    ("Alt-(", "rotate_selection_contents_backward"),
    ("Alt-)", "rotate_selection_contents_forward"),
    ("Alt-:", "ensure_selections_forward"),
    ("Escape", "normal_mode"),
    ("Ctrl-b", "page_up"),
    ("PageUp", "page_up"),
    ("Ctrl-f", "page_down"),
    ("PageDown", "page_down"),
    ("Ctrl-u", "page_cursor_half_up"),
    ("Ctrl-d", "page_cursor_half_down"),
    ("Ctrl-w Ctrl-w", "rotate_view"),
    ("Ctrl-w w", "rotate_view"),
    ("Ctrl-w Ctrl-s", "hsplit"),
    ("Ctrl-w s", "hsplit"),
    ("Ctrl-w Ctrl-v", "vsplit"),
    ("Ctrl-w v", "vsplit"),
    ("Ctrl-w Ctrl-t", "transpose_view"),
    ("Ctrl-w t", "transpose_view"),
    ("Ctrl-w f", "goto_file_hsplit"),
    ("Ctrl-w F", "goto_file_vsplit"),
    ("Ctrl-w Ctrl-q", "wclose"),
    ("Ctrl-w q", "wclose"),
    ("Ctrl-w Ctrl-o", "wonly"),
    ("Ctrl-w o", "wonly"),
    ("Ctrl-w Ctrl-h", "jump_view_left"),
    ("Ctrl-w h", "jump_view_left"),
    ("Ctrl-w ArrowLeft", "jump_view_left"),
    ("Ctrl-w Ctrl-j", "jump_view_down"),
    ("Ctrl-w j", "jump_view_down"),
    ("Ctrl-w ArrowDown", "jump_view_down"),
    ("Ctrl-w Ctrl-k", "jump_view_up"),
    ("Ctrl-w k", "jump_view_up"),
    ("Ctrl-w ArrowUp", "jump_view_up"),
    ("Ctrl-w Ctrl-l", "jump_view_right"),
    ("Ctrl-w l", "jump_view_right"),
    ("Ctrl-w ArrowRight", "jump_view_right"),
    ("Ctrl-w L", "swap_view_right"),
    ("Ctrl-w K", "swap_view_up"),
    ("Ctrl-w H", "swap_view_left"),
    ("Ctrl-w J", "swap_view_down"),
    ("Ctrl-w n Ctrl-s", "hsplit_new"),
    ("Ctrl-w n s", "hsplit_new"),
    ("Ctrl-w n Ctrl-v", "vsplit_new"),
    ("Ctrl-w n v", "vsplit_new"),
    ("Ctrl-c", "toggle_comments"),
    ("Ctrl-i", "jump_forward"),
    ("Tab", "jump_forward"),
    ("Ctrl-o", "jump_backward"),
    ("Ctrl-s", "save_selection"),
    ("Space f", "file_picker"),
    ("Space F", "file_picker_in_current_directory"),
    ("Space e", "file_explorer"),
    ("Space E", "file_explorer_in_current_buffer_directory"),
    ("Space b", "buffer_picker"),
    ("Space j", "jumplist_picker"),
    ("Space s", "symbol_picker"),
    ("Space S", "workspace_symbol_picker"),
    ("Space d", "diagnostics_picker"),
    ("Space D", "workspace_diagnostics_picker"),
    ("Space g", "changed_file_picker"),
    ("Space a", "code_action"),
    ("Space '", "last_picker"),
    ("Space G l", "dap_launch"),
    ("Space G r", "dap_restart"),
    ("Space G b", "dap_toggle_breakpoint"),
    ("Space G c", "dap_continue"),
    ("Space G h", "dap_pause"),
    ("Space G i", "dap_step_in"),
    ("Space G o", "dap_step_out"),
    ("Space G n", "dap_next"),
    ("Space G v", "dap_variables"),
    ("Space G t", "dap_terminate"),
    ("Space G Ctrl-c", "dap_edit_condition"),
    ("Space G Ctrl-l", "dap_edit_log"),
    ("Space G s t", "dap_switch_thread"),
    ("Space G s f", "dap_switch_stack_frame"),
    ("Space G e", "dap_enable_exceptions"),
    ("Space G E", "dap_disable_exceptions"),
    ("Space w Ctrl-w", "rotate_view"),
    ("Space w w", "rotate_view"),
    ("Space w Ctrl-s", "hsplit"),
    ("Space w s", "hsplit"),
    ("Space w Ctrl-v", "vsplit"),
    ("Space w v", "vsplit"),
    ("Space w Ctrl-t", "transpose_view"),
    ("Space w t", "transpose_view"),
    ("Space w f", "goto_file_hsplit"),
    ("Space w F", "goto_file_vsplit"),
    ("Space w Ctrl-q", "wclose"),
    ("Space w q", "wclose"),
    ("Space w Ctrl-o", "wonly"),
    ("Space w o", "wonly"),
    ("Space w Ctrl-h", "jump_view_left"),
    ("Space w h", "jump_view_left"),
    ("Space w ArrowLeft", "jump_view_left"),
    ("Space w Ctrl-j", "jump_view_down"),
    ("Space w j", "jump_view_down"),
    ("Space w ArrowDown", "jump_view_down"),
    ("Space w Ctrl-k", "jump_view_up"),
    ("Space w k", "jump_view_up"),
    ("Space w ArrowUp", "jump_view_up"),
    ("Space w Ctrl-l", "jump_view_right"),
    ("Space w l", "jump_view_right"),
    ("Space w ArrowRight", "jump_view_right"),
    ("Space w H", "swap_view_left"),
    ("Space w J", "swap_view_down"),
    ("Space w K", "swap_view_up"),
    ("Space w L", "swap_view_right"),
    ("Space w n Ctrl-s", "hsplit_new"),
    ("Space w n s", "hsplit_new"),
    ("Space w n Ctrl-v", "vsplit_new"),
    ("Space w n v", "vsplit_new"),
    ("Space y", "yank_to_clipboard"),
    ("Space Y", "yank_main_selection_to_clipboard"),
    ("Space p", "paste_clipboard_after"),
    ("Space P", "paste_clipboard_before"),
    ("Space R", "replace_selections_with_clipboard"),
    ("Space /", "global_search"),
    ("Space k", "hover"),
    ("Space r", "rename_symbol"),
    ("Space h", "select_references_to_symbol_under_cursor"),
    ("Space c", "toggle_comments"),
    ("Space C", "toggle_block_comments"),
    ("Space Alt-c", "toggle_line_comments"),
    ("Space ?", "command_palette"),
    ("z z", "align_view_center"),
    ("z c", "align_view_center"),
    ("z t", "align_view_top"),
    ("z b", "align_view_bottom"),
    ("z m", "align_view_middle"),
    ("z k", "scroll_up"),
    ("z ArrowUp", "scroll_up"),
    ("z j", "scroll_down"),
    ("z ArrowDown", "scroll_down"),
    ("z Ctrl-b", "page_up"),
    ("z PageUp", "page_up"),
    ("z Ctrl-f", "page_down"),
    ("z PageDown", "page_down"),
    ("z Ctrl-u", "page_cursor_half_up"),
    ("z Backspace", "page_cursor_half_up"),
    ("z Ctrl-d", "page_cursor_half_down"),
    ("z Space", "page_cursor_half_down"),
    ("z /", "search"),
    ("z ?", "rsearch"),
    ("z n", "search_next"),
    ("z N", "search_prev"),
    ("Z z", "align_view_center"),
    ("Z c", "align_view_center"),
    ("Z t", "align_view_top"),
    ("Z b", "align_view_bottom"),
    ("Z m", "align_view_middle"),
    ("Z k", "scroll_up"),
    ("Z ArrowUp", "scroll_up"),
    ("Z j", "scroll_down"),
    ("Z ArrowDown", "scroll_down"),
    ("Z Ctrl-b", "page_up"),
    ("Z PageUp", "page_up"),
    ("Z Ctrl-f", "page_down"),
    ("Z PageDown", "page_down"),
    ("Z Ctrl-u", "page_cursor_half_up"),
    ("Z Backspace", "page_cursor_half_up"),
    ("Z Ctrl-d", "page_cursor_half_down"),
    ("Z Space", "page_cursor_half_down"),
    ("Z /", "search"),
    ("Z ?", "rsearch"),
    ("Z n", "search_next"),
    ("Z N", "search_prev"),
    ("\"", "select_register"),
    ("|", "shell_pipe"),
    ("Alt-|", "shell_pipe_to"),
    ("!", "shell_insert_output"),
    ("Alt-!", "shell_append_output"),
    ("$", "shell_keep_pipe"),
    ("Ctrl-z", "suspend"),
    ("Ctrl-a", "increment"),
    ("Ctrl-x", "decrement"),
];

/// What Select mode changes about the keys of Normal mode.
const SELECT: &[(&str, &str)] = &[
    ("h", "extend_char_left"),
    ("ArrowLeft", "extend_char_left"),
    ("j", "extend_visual_line_down"),
    ("ArrowDown", "extend_visual_line_down"),
    ("k", "extend_visual_line_up"),
    ("ArrowUp", "extend_visual_line_up"),
    ("l", "extend_char_right"),
    ("ArrowRight", "extend_char_right"),
    ("w", "extend_next_word_start"),
    ("b", "extend_prev_word_start"),
    ("e", "extend_next_word_end"),
    ("W", "extend_next_long_word_start"),
    ("B", "extend_prev_long_word_start"),
    ("E", "extend_next_long_word_end"),
    ("Alt-e", "extend_parent_node_end"),
    ("Alt-b", "extend_parent_node_start"),
    ("n", "extend_search_next"),
    ("N", "extend_search_prev"),
    ("t", "extend_till_char"),
    ("f", "extend_next_char"),
    ("T", "extend_till_prev_char"),
    ("F", "extend_prev_char"),
    ("Home", "extend_to_line_start"),
    ("End", "extend_to_line_end"),
    ("Escape", "exit_select_mode"),
    ("v", "normal_mode"),
    ("g g", "extend_to_file_start"),
    ("g |", "extend_to_column"),
    ("g e", "extend_to_last_line"),
    ("g k", "extend_line_up"),
    ("g j", "extend_line_down"),
    ("g w", "extend_to_word"),
];

const INSERT: &[(&str, &str)] = &[
    ("Escape", "normal_mode"),
    ("Ctrl-s", "commit_undo_checkpoint"),
    ("Ctrl-x", "completion"),
    ("Ctrl-r", "insert_register"),
    ("Ctrl-w", "delete_word_backward"),
    ("Alt-Backspace", "delete_word_backward"),
    ("Alt-d", "delete_word_forward"),
    ("Alt-Delete", "delete_word_forward"),
    ("Ctrl-u", "kill_to_line_start"),
    ("Ctrl-k", "kill_to_line_end"),
    ("Ctrl-h", "delete_char_backward"),
    ("Backspace", "delete_char_backward"),
    ("Shift-Backspace", "delete_char_backward"),
    ("Ctrl-d", "delete_char_forward"),
    ("Delete", "delete_char_forward"),
    ("Ctrl-j", "insert_newline"),
    ("Enter", "insert_newline"),
    ("Tab", "smart_tab"),
    ("Shift-Tab", "insert_tab"),
    ("ArrowUp", "move_visual_line_up"),
    ("ArrowDown", "move_visual_line_down"),
    ("ArrowLeft", "move_char_left"),
    ("ArrowRight", "move_char_right"),
    ("PageUp", "page_up"),
    ("PageDown", "page_down"),
    ("Home", "goto_line_start"),
    ("End", "goto_line_end_newline"),
];

/// Every command that hx can bind to a key. The host runs those that the engine lacks.
const STATIC_COMMANDS: [&str; 305] = [
    "no_op",
    "move_char_left",
    "move_char_right",
    "move_line_up",
    "move_line_down",
    "move_visual_line_up",
    "move_visual_line_down",
    "extend_char_left",
    "extend_char_right",
    "extend_line_up",
    "extend_line_down",
    "extend_visual_line_up",
    "extend_visual_line_down",
    "copy_selection_on_next_line",
    "copy_selection_on_prev_line",
    "move_next_word_start",
    "move_prev_word_start",
    "move_next_word_end",
    "move_prev_word_end",
    "move_next_long_word_start",
    "move_prev_long_word_start",
    "move_next_long_word_end",
    "move_prev_long_word_end",
    "move_next_sub_word_start",
    "move_prev_sub_word_start",
    "move_next_sub_word_end",
    "move_prev_sub_word_end",
    "move_parent_node_end",
    "move_parent_node_start",
    "extend_next_word_start",
    "extend_prev_word_start",
    "extend_next_word_end",
    "extend_prev_word_end",
    "extend_next_long_word_start",
    "extend_prev_long_word_start",
    "extend_next_long_word_end",
    "extend_prev_long_word_end",
    "extend_next_sub_word_start",
    "extend_prev_sub_word_start",
    "extend_next_sub_word_end",
    "extend_prev_sub_word_end",
    "extend_parent_node_end",
    "extend_parent_node_start",
    "find_till_char",
    "find_next_char",
    "extend_till_char",
    "extend_next_char",
    "till_prev_char",
    "find_prev_char",
    "extend_till_prev_char",
    "extend_prev_char",
    "repeat_last_motion",
    "replace",
    "switch_case",
    "switch_to_uppercase",
    "switch_to_lowercase",
    "page_up",
    "page_down",
    "half_page_up",
    "half_page_down",
    "page_cursor_up",
    "page_cursor_down",
    "page_cursor_half_up",
    "page_cursor_half_down",
    "select_all",
    "select_regex",
    "split_selection",
    "split_selection_on_newline",
    "merge_selections",
    "merge_consecutive_selections",
    "search",
    "rsearch",
    "search_next",
    "search_prev",
    "extend_search_next",
    "extend_search_prev",
    "search_selection",
    "search_selection_detect_word_boundaries",
    "make_search_word_bounded",
    "global_search",
    "extend_line",
    "extend_line_below",
    "extend_line_above",
    "select_line_above",
    "select_line_below",
    "extend_to_line_bounds",
    "shrink_to_line_bounds",
    "delete_selection",
    "delete_selection_noyank",
    "change_selection",
    "change_selection_noyank",
    "collapse_selection",
    "flip_selections",
    "ensure_selections_forward",
    "insert_mode",
    "append_mode",
    "command_mode",
    "file_picker",
    "file_picker_in_current_buffer_directory",
    "file_picker_in_current_directory",
    "file_explorer",
    "file_explorer_in_current_buffer_directory",
    "file_explorer_in_current_directory",
    "code_action",
    "buffer_picker",
    "jumplist_picker",
    "symbol_picker",
    "changed_file_picker",
    "select_references_to_symbol_under_cursor",
    "workspace_symbol_picker",
    "diagnostics_picker",
    "workspace_diagnostics_picker",
    "last_picker",
    "insert_at_line_start",
    "insert_at_line_end",
    "open_below",
    "open_above",
    "normal_mode",
    "select_mode",
    "exit_select_mode",
    "goto_definition",
    "goto_declaration",
    "add_newline_above",
    "add_newline_below",
    "goto_type_definition",
    "goto_implementation",
    "goto_file_start",
    "goto_file_end",
    "extend_to_file_start",
    "extend_to_file_end",
    "goto_file",
    "goto_file_hsplit",
    "goto_file_vsplit",
    "goto_reference",
    "goto_window_top",
    "goto_window_center",
    "goto_window_bottom",
    "goto_last_accessed_file",
    "goto_last_modified_file",
    "goto_last_modification",
    "goto_line",
    "goto_last_line",
    "extend_to_last_line",
    "goto_first_diag",
    "goto_last_diag",
    "goto_next_diag",
    "goto_prev_diag",
    "goto_next_change",
    "goto_prev_change",
    "goto_first_change",
    "goto_last_change",
    "goto_line_start",
    "goto_line_end",
    "goto_column",
    "extend_to_column",
    "goto_next_buffer",
    "goto_previous_buffer",
    "goto_line_end_newline",
    "goto_first_nonwhitespace",
    "trim_selections",
    "extend_to_line_start",
    "extend_to_first_nonwhitespace",
    "extend_to_line_end",
    "extend_to_line_end_newline",
    "signature_help",
    "smart_tab",
    "insert_tab",
    "insert_newline",
    "delete_char_backward",
    "delete_char_forward",
    "delete_word_backward",
    "delete_word_forward",
    "kill_to_line_start",
    "kill_to_line_end",
    "undo",
    "redo",
    "earlier",
    "later",
    "commit_undo_checkpoint",
    "yank",
    "yank_to_clipboard",
    "yank_to_primary_clipboard",
    "yank_joined",
    "yank_joined_to_clipboard",
    "yank_main_selection_to_clipboard",
    "yank_joined_to_primary_clipboard",
    "yank_main_selection_to_primary_clipboard",
    "replace_with_yanked",
    "replace_selections_with_clipboard",
    "replace_selections_with_primary_clipboard",
    "paste_after",
    "paste_before",
    "paste_clipboard_after",
    "paste_clipboard_before",
    "paste_primary_clipboard_after",
    "paste_primary_clipboard_before",
    "indent",
    "unindent",
    "format_selections",
    "join_selections",
    "join_selections_space",
    "keep_selections",
    "remove_selections",
    "align_selections",
    "keep_primary_selection",
    "remove_primary_selection",
    "completion",
    "hover",
    "toggle_comments",
    "toggle_line_comments",
    "toggle_block_comments",
    "rotate_selections_forward",
    "rotate_selections_backward",
    "rotate_selection_contents_forward",
    "rotate_selection_contents_backward",
    "reverse_selection_contents",
    "expand_selection",
    "shrink_selection",
    "select_next_sibling",
    "select_prev_sibling",
    "select_all_siblings",
    "select_all_children",
    "jump_forward",
    "jump_backward",
    "save_selection",
    "jump_view_right",
    "jump_view_left",
    "jump_view_up",
    "jump_view_down",
    "swap_view_right",
    "swap_view_left",
    "swap_view_up",
    "swap_view_down",
    "transpose_view",
    "rotate_view",
    "rotate_view_reverse",
    "hsplit",
    "hsplit_new",
    "vsplit",
    "vsplit_new",
    "wclose",
    "wonly",
    "select_register",
    "insert_register",
    "copy_between_registers",
    "align_view_middle",
    "align_view_top",
    "align_view_center",
    "align_view_bottom",
    "scroll_up",
    "scroll_down",
    "match_brackets",
    "surround_add",
    "surround_replace",
    "surround_delete",
    "select_textobject_around",
    "select_textobject_inner",
    "goto_next_function",
    "goto_prev_function",
    "goto_next_class",
    "goto_prev_class",
    "goto_next_parameter",
    "goto_prev_parameter",
    "goto_next_comment",
    "goto_prev_comment",
    "goto_next_test",
    "goto_prev_test",
    "goto_next_entry",
    "goto_prev_entry",
    "goto_next_paragraph",
    "goto_prev_paragraph",
    "dap_launch",
    "dap_restart",
    "dap_toggle_breakpoint",
    "dap_continue",
    "dap_pause",
    "dap_step_in",
    "dap_step_out",
    "dap_next",
    "dap_variables",
    "dap_terminate",
    "dap_edit_condition",
    "dap_edit_log",
    "dap_switch_thread",
    "dap_switch_stack_frame",
    "dap_enable_exceptions",
    "dap_disable_exceptions",
    "shell_pipe",
    "shell_pipe_to",
    "shell_insert_output",
    "shell_append_output",
    "shell_keep_pipe",
    "suspend",
    "rename_symbol",
    "increment",
    "decrement",
    "record_macro",
    "replay_macro",
    "command_palette",
    "goto_word",
    "extend_to_word",
    "goto_next_tabstop",
    "goto_prev_tabstop",
    "rotate_selections_first",
    "rotate_selections_last",
];
