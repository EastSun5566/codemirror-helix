use helix_core::{
    Range, RopeSlice, Selection, line_ending::line_end_char_index, movement::Direction, search,
};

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
