use helix_core::{
    Position, Range, Rope, RopeSlice, Selection, SmallVec, Tendril, Transaction,
    chars::char_is_word,
    increment,
    movement::{self, Direction},
};

// Adapted from helix-term's copy_selection_on_line (MPL-2.0).
// Native C measures columns on logical lines, including tabs and wide characters.
#[allow(deprecated)]
pub(crate) fn copy_selection_on_line(
    text: RopeSlice,
    selection: &Selection,
    direction: Direction,
    count: usize,
    tab_width: usize,
) -> Selection {
    use helix_core::{pos_at_visual_coords, visual_coords_at_pos};

    let mut ranges = SmallVec::from_slice(selection.ranges());
    let mut primary = 0;
    for (index, range) in selection.iter().enumerate() {
        let is_primary = index == selection.primary_index();
        let (head, anchor) = if range.anchor < range.head {
            (range.head - 1, range.anchor)
        } else {
            (range.head, range.anchor.saturating_sub(1))
        };
        let head = visual_coords_at_pos(text, head, tab_width);
        let anchor = visual_coords_at_pos(text, anchor, tab_width);
        let height = head.row.abs_diff(anchor.row) + 1;
        if is_primary {
            primary = ranges.len();
        }
        ranges.push(*range);

        let mut copied = 0;
        for offset in (height..).step_by(height) {
            let shift = |row: usize| match direction {
                Direction::Forward => row + offset,
                Direction::Backward => row.saturating_sub(offset),
            };
            let anchor_row = shift(anchor.row);
            let head_row = shift(head.row);
            if anchor_row >= text.len_lines() || head_row >= text.len_lines() {
                break;
            }
            let anchor_at =
                pos_at_visual_coords(text, Position::new(anchor_row, anchor.col), tab_width);
            let head_at = pos_at_visual_coords(text, Position::new(head_row, head.col), tab_width);
            if visual_coords_at_pos(text, anchor_at, tab_width).col == anchor.col
                && visual_coords_at_pos(text, head_at, tab_width).col == head.col
            {
                if is_primary {
                    primary = ranges.len();
                }
                ranges.push(Range::point(anchor_at).put_cursor(text, head_at, true));
                copied += 1;
            }
            if copied == count || (anchor_row == 0 && head_row == 0) {
                break;
            }
        }
    }
    Selection::new(ranges, primary)
}

// Adapted from helix-term's trim_selections (MPL-2.0).
pub(crate) fn trim_selections(text: RopeSlice, selection: &Selection) -> Selection {
    let ranges: SmallVec<[Range; 1]> = selection
        .iter()
        .filter_map(|range| {
            if range.slice(text).chars().all(char::is_whitespace) {
                return None;
            }
            let start = movement::skip_while(text, range.from(), char::is_whitespace)
                .unwrap_or(range.from());
            let end = movement::backwards_skip_while(text, range.to(), char::is_whitespace)
                .unwrap_or(range.to());
            Some(Range::new(start, end).with_direction(range.direction()))
        })
        .collect();
    if ranges.is_empty() {
        let range = selection.clone().cursors(text).primary();
        return Selection::single(range.anchor, range.head);
    }
    let primary = ranges
        .iter()
        .position(|range| range.overlaps(&selection.primary()))
        .unwrap_or(ranges.len() - 1);
    Selection::new(ranges, primary)
}

// Adapted from helix-term's align_selections (MPL-2.0).
#[allow(deprecated)]
pub(crate) fn align_selections(
    doc: &Rope,
    selection: &Selection,
    tab_width: usize,
) -> Result<Transaction, &'static str> {
    use helix_core::visual_coords_at_pos;

    let text = doc.slice(..);
    // The nth selection of every line belongs to the nth column.
    let mut columns: Vec<Vec<(usize, usize)>> = Vec::new();
    let mut last_row = None;
    let mut column = 0;
    for range in selection {
        let head = visual_coords_at_pos(text, range.head, tab_width);
        if head.row != visual_coords_at_pos(text, range.anchor, tab_width).row {
            return Err("align cannot work with multi line selections");
        }
        column = if last_row == Some(head.row) {
            column + 1
        } else {
            0
        };
        if column == columns.len() {
            columns.push(Vec::new());
        }
        columns[column].push((range.from(), head.col));
        last_row = Some(head.row);
    }

    // As in hx, spaces already added are tracked by position within the column.
    let mut added = vec![0; columns[0].len()];
    let mut changes = Vec::with_capacity(selection.len());
    for column in columns {
        let target = column
            .iter()
            .zip(&added)
            .map(|((_, col), added)| col + added)
            .max()
            .unwrap_or(0);
        for ((at, col), added) in column.into_iter().zip(&mut added) {
            let spaces = target - (col + *added);
            if spaces > 0 {
                *added += spaces;
                changes.push((at, at, Some(Tendril::from(" ".repeat(spaces)))));
            }
        }
    }
    changes.sort_unstable_by_key(|(at, _, _)| *at);
    Ok(Transaction::change(doc, changes.into_iter()))
}

#[derive(Clone, Copy)]
pub(crate) enum ContentOrder {
    RotateForward,
    RotateBackward,
    Reverse,
}

// Adapted from helix-term's reorder_selection_contents (MPL-2.0).
// A count splits the selections into groups that change independently.
pub(crate) fn reorder_selection_contents(
    doc: &Rope,
    selection: &Selection,
    order: ContentOrder,
    count: Option<usize>,
) -> Transaction {
    let mut fragments: Vec<Tendril> = selection
        .slices(doc.slice(..))
        .map(|fragment| fragment.chunks().collect())
        .collect();
    let group = count.unwrap_or(fragments.len()).min(fragments.len());
    for chunk in fragments.chunks_mut(group) {
        match order {
            ContentOrder::RotateForward => chunk.rotate_right(1),
            ContentOrder::RotateBackward => chunk.rotate_left(1),
            ContentOrder::Reverse => chunk.reverse(),
        }
    }
    Transaction::change(
        doc,
        selection
            .iter()
            .zip(fragments)
            .map(|(range, fragment)| (range.from(), range.to(), Some(fragment))),
    )
}

// Adapted from helix-term's search_selection_impl (MPL-2.0).
pub(crate) fn search_pattern(text: RopeSlice, selection: &Selection, word_bounds: bool) -> String {
    let is_word = |at: usize| text.get_char(at).is_some_and(char_is_word);
    let mut patterns: Vec<String> = Vec::new();
    for range in selection {
        let (from, to) = (range.from(), range.to());
        let starts_word = is_word(from) && (from == 0 || !is_word(from - 1));
        let ends_word = to > 0 && to < text.len_chars() && is_word(to - 1) && !is_word(to);
        let bound = |at_edge: bool| if word_bounds && at_edge { "\\b" } else { "" };
        let pattern = format!(
            "{}{}{}",
            bound(starts_word),
            helix_core::regex::escape(&range.fragment(text)),
            bound(ends_word)
        );
        // hx joins the alternatives in random order; keep document order here.
        if !patterns.contains(&pattern) {
            patterns.push(pattern);
        }
    }
    patterns.join("|")
}

// Adapted from helix-term's increment_impl (MPL-2.0).
pub(crate) fn increment_selections(
    doc: &Rope,
    selection: &Selection,
    mut amount: i64,
    step: i64,
) -> Option<Transaction> {
    let text = doc.slice(..);
    let mut ranges = SmallVec::with_capacity(selection.len());
    let mut changes = Vec::new();
    let mut offset = 0isize;
    for range in selection {
        let selected = range.fragment(text);
        let from = (range.from() as isize + offset) as usize;
        let replacement = increment::integer(&selected, amount)
            .or_else(|| increment::date_time(&selected, amount));
        amount = amount.saturating_add(step);
        let width = range.to() - range.from();
        let new_width = replacement
            .as_ref()
            .map_or(width, |value| value.chars().count());
        ranges.push(Range::new(from, from + new_width));
        offset += new_width as isize - width as isize;
        if let Some(value) = replacement {
            changes.push((range.from(), range.to(), Some(Tendril::from(value))));
        }
    }
    (!changes.is_empty()).then(|| {
        Transaction::change(doc, changes.into_iter())
            .with_selection(Selection::new(ranges, selection.primary_index()))
    })
}
