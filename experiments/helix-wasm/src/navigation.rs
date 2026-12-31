use helix_core::{
    Range, RopeSlice, Selection,
    chars::char_is_word,
    graphemes,
    line_ending::line_end_char_index,
    movement::{self, Direction, Movement},
    search,
};
use helix_stdx::rope::RopeSliceExt;

pub(crate) const JUMP_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz";

#[derive(Clone, Copy)]
pub(crate) enum RepeatableMotion {
    Find(CharacterMotion, char),
    Paragraph {
        direction: Direction,
        count: usize,
    },
    Syntax {
        object: &'static str,
        direction: Direction,
        count: usize,
    },
    SyntaxSelection(SyntaxSelectionMotion),
    /// A motion to something that only the host knows.
    Host {
        name: &'static str,
        count: usize,
    },
}

#[derive(Clone, Copy)]
#[cfg_attr(not(target_os = "wasi"), allow(dead_code))]
pub(crate) enum SyntaxSelectionMotion {
    Expand,
    Shrink,
    Sibling(Direction),
    AllSiblings,
    AllChildren,
    ParentBoundary {
        direction: Direction,
        movement: Movement,
    },
}

impl SyntaxSelectionMotion {
    pub(crate) fn from_key(key: &str, extend: bool) -> Option<Self> {
        Some(match key {
            "Alt-o" | "Alt-ArrowUp" => Self::Expand,
            "Alt-i" | "Alt-ArrowDown" => Self::Shrink,
            "Alt-n" | "Alt-ArrowRight" => Self::Sibling(Direction::Forward),
            "Alt-p" | "Alt-ArrowLeft" => Self::Sibling(Direction::Backward),
            "Alt-a" => Self::AllSiblings,
            "Alt-I" | "Alt-Shift-ArrowDown" => Self::AllChildren,
            "Alt-b" | "Alt-e" => Self::ParentBoundary {
                direction: if key == "Alt-b" {
                    Direction::Backward
                } else {
                    Direction::Forward
                },
                movement: if extend {
                    Movement::Extend
                } else {
                    Movement::Move
                },
            },
            _ => return None,
        })
    }
}

impl RepeatableMotion {
    pub(crate) fn apply(
        self,
        text: RopeSlice,
        selection: &mut Selection,
        extend: bool,
        #[cfg(target_os = "wasi")] syntax: Option<&mut crate::syntax::SyntaxSession>,
    ) -> Result<bool, &'static str> {
        let next = match self {
            Self::Host { .. } => return Ok(false),
            Self::Find(motion, ch) => motion.search_char(text, selection, ch),
            Self::Paragraph { direction, count } => {
                // Adapted from helix-term's goto_para_impl (MPL-2.0).
                let motion = match direction {
                    Direction::Forward => movement::move_next_paragraph,
                    Direction::Backward => movement::move_prev_paragraph,
                };
                let behavior = if extend {
                    Movement::Extend
                } else {
                    Movement::Move
                };
                selection
                    .clone()
                    .transform(|range| motion(text, range, count, behavior))
                    .ensure_invariants(text)
            }
            Self::Syntax {
                object,
                direction,
                count,
            } => {
                #[cfg(target_os = "wasi")]
                {
                    syntax
                        .ok_or("Syntax-tree is not available in current buffer")?
                        .goto_object(text, selection, object, direction, count, extend)
                }
                #[cfg(not(target_os = "wasi"))]
                {
                    let _ = (object, direction, count);
                    return Err("Syntax-tree is not available in current buffer");
                }
            }
            Self::SyntaxSelection(motion) => {
                #[cfg(target_os = "wasi")]
                if let Some(syntax) = syntax {
                    return Ok(syntax.select(text, selection, motion));
                }
                #[cfg(not(target_os = "wasi"))]
                let _ = motion;
                return Err("Syntax selection requires a Helix Tree-sitter grammar");
            }
        };
        let changed = next != *selection;
        *selection = next;
        Ok(changed)
    }
}

// Adapted from helix-term's jump_to_word (MPL-2.0).
pub(crate) fn jump_words(
    text: RopeSlice,
    primary: Range,
    first: usize,
    height: usize,
) -> Vec<Range> {
    let first_line = text.char_to_line(first);
    let start = text.line_to_char(first_line);
    let end = text.line_to_char(first_line.saturating_add(height).min(text.len_lines()));
    let limit = JUMP_ALPHABET.len().pow(2);
    let cursor = primary.cursor(text);
    let mut forward = Range::point(cursor);
    let mut backward = forward;
    if text.get_char(cursor).is_some_and(|ch| !ch.is_whitespace()) {
        let next = movement::move_next_word_end(text, forward, 1);
        if next.anchor == cursor {
            forward = next;
        }
        let prev = movement::move_prev_word_start(text, backward, 1);
        if prev.anchor == graphemes::next_grapheme_boundary(text, cursor) {
            backward = prev;
        }
    }

    let mut words = Vec::new();
    while words.len() < limit {
        let previous_len = words.len();
        while forward.head < end {
            forward = movement::move_next_word_end(text, forward, 1);
            if text
                .slice(..forward.head)
                .graphemes_rev()
                .take(2)
                .filter(|g| g.chars().all(char_is_word))
                .count()
                == 2
            {
                forward.anchor += text
                    .chars_at(forward.anchor)
                    .take_while(|&ch| !char_is_word(ch))
                    .count();
                words.push(forward);
                break;
            }
        }
        if words.len() == limit {
            break;
        }
        while backward.head > start {
            backward = movement::move_prev_word_start(text, backward, 1);
            if text
                .slice(backward.head..)
                .graphemes()
                .take(2)
                .filter(|g| g.chars().all(char_is_word))
                .count()
                == 2
            {
                backward.anchor -= text
                    .chars_at(backward.anchor)
                    .reversed()
                    .take_while(|&ch| !char_is_word(ch))
                    .count();
                words.push(backward);
                break;
            }
        }
        if words.len() == previous_len {
            break;
        }
    }
    words
}

// Adapted from helix-term's jump_to_label (MPL-2.0).
pub(crate) fn jump_selection(target: Range, primary: Range, extend: bool) -> Selection {
    let range = if !extend {
        target.with_direction(Direction::Forward)
    } else if target.anchor < target.head {
        Range::new(target.anchor.min(primary.from()), target.head)
    } else {
        Range::new(target.anchor.max(primary.to()), target.head)
    };
    range.into()
}

#[derive(Clone, Copy)]
pub(crate) struct CharacterMotion {
    direction: Direction,
    inclusive: bool,
    extend: bool,
    count: usize,
}

impl CharacterMotion {
    pub(crate) fn new(key: &str, extend: bool, count: usize) -> Self {
        Self {
            direction: if matches!(key, "f" | "t") {
                Direction::Forward
            } else {
                Direction::Backward
            },
            inclusive: matches!(key, "f" | "F"),
            extend,
            count,
        }
    }

    // Adapted from helix-term's find_char and find_char_impl (MPL-2.0).
    pub(crate) fn search_char(self, text: RopeSlice, selection: &Selection, ch: char) -> Selection {
        selection
            .clone()
            .transform(|range| {
                // Native character search starts at the cursor's character edge, even for a cluster.
                let cursor = range.head - usize::from(range.head > range.anchor);
                let pos = match self.direction {
                    Direction::Forward => {
                        let start = (cursor + 1).min(text.len_chars());
                        let skip = !self.inclusive && text.get_char(start) == Some(ch);
                        search::find_nth_next(
                            text,
                            ch,
                            start,
                            self.count.saturating_add(usize::from(skip)),
                        )
                        .map(|pos| pos.saturating_sub(usize::from(!self.inclusive)))
                    }
                    Direction::Backward => {
                        let skip =
                            !self.inclusive && text.get_char(cursor.saturating_sub(1)) == Some(ch);
                        search::find_nth_prev(
                            text,
                            ch,
                            cursor,
                            self.count.saturating_add(usize::from(skip)),
                        )
                        .map(|pos| (pos + usize::from(!self.inclusive)).min(text.len_chars()))
                    }
                };
                pos.map_or(range, |pos| self.select_to(text, range, pos))
            })
            .ensure_invariants(text)
    }

    // Adapted from helix-term's find_char_line_ending (MPL-2.0).
    pub(crate) fn search_line_ending(self, text: RopeSlice, selection: &Selection) -> Selection {
        selection
            .clone()
            .transform(|range| {
                let cursor = range.cursor(text);
                let line = range.cursor_line(text);
                let pos = match self.direction {
                    Direction::Forward => {
                        let at_end = cursor == line_end_char_index(&text, line);
                        let target = line
                            .saturating_add(self.count - 1)
                            .saturating_add(usize::from(at_end));
                        if target >= text.len_lines() - 1 {
                            return range;
                        }
                        line_end_char_index(&text, target)
                            .saturating_sub(usize::from(!self.inclusive))
                    }
                    Direction::Backward => {
                        let at_start = !self.inclusive && cursor == text.line_to_char(line);
                        let target = line
                            .saturating_sub((self.count - 1).saturating_add(usize::from(at_start)));
                        if target == 0 {
                            return range;
                        }
                        if self.inclusive {
                            line_end_char_index(&text, target - 1)
                        } else {
                            text.line_to_char(target)
                        }
                    }
                };
                self.select_to(text, range, pos)
            })
            .ensure_invariants(text)
    }

    fn select_to(self, text: RopeSlice, range: Range, pos: usize) -> Range {
        let origin = if self.extend {
            range
        } else {
            Range::point(range.cursor(text))
        };
        origin.put_cursor(text, pos, true)
    }
}
