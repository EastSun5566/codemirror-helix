use helix_core::{
    Range, RopeSlice, Selection, VisualOffsetError, char_idx_at_visual_offset,
    doc_formatter::TextFormat,
    movement::{self, Direction, Movement},
    visual_offset_from_anchor,
};

/// The rows that the host shows, counted in visual lines as in a Helix view.
pub(crate) struct View<'a> {
    pub text: RopeSlice<'a>,
    pub format: &'a TextFormat,
    pub height: usize,
    pub scrolloff: usize,
}

impl View<'_> {
    /// The first character of the visual line `rows` away from the one holding `from`.
    pub fn row_start(&self, from: usize, rows: isize) -> usize {
        char_idx_at_visual_offset(self.text, from, rows, 0, self.format, &Default::default()).0
    }

    // Adapted from helix-view's offset_coords_to_in_view_center (MPL-2.0).
    /// Move `top` as little as needed to keep `cursor` clear of the scroll margins.
    pub fn keep_visible(&self, top: usize, cursor: usize) -> usize {
        let margin_top = self.scrolloff.min(self.height.saturating_sub(1) / 2);
        let margin_bottom = self.scrolloff.min(self.height / 2);
        let above_cursor = match visual_offset_from_anchor(
            self.text,
            top,
            cursor,
            self.format,
            &Default::default(),
            self.height,
        ) {
            Ok((position, _)) if position.row < margin_top => margin_top,
            Ok((position, _)) if position.row + margin_bottom < self.height => return top,
            Err(VisualOffsetError::PosBeforeAnchorRow) => margin_top,
            Ok(_) | Err(VisualOffsetError::PosAfterMaxRow) => {
                (self.height - margin_bottom).saturating_sub(1)
            }
        };
        self.row_start(cursor, -(above_cursor as isize))
    }

    // Adapted from helix-term's scroll (MPL-2.0).
    /// Scroll by `rows` and return the new top. The cursor either travels with the
    /// view or is only pushed back inside its margins.
    pub fn scroll(
        &self,
        top: usize,
        selection: &mut Selection,
        direction: Direction,
        rows: usize,
        cursor_follows: bool,
        extend: bool,
    ) -> usize {
        let forward = direction == Direction::Forward;
        let distance = isize::try_from(rows).unwrap_or(isize::MAX / 2);
        let top = self.row_start(top, if forward { distance } else { -distance });
        if cursor_follows {
            let behavior = if extend {
                Movement::Extend
            } else {
                Movement::Move
            };
            *selection = selection.clone().transform(|range| {
                movement::move_vertically_visual(
                    self.text,
                    range,
                    direction,
                    rows,
                    behavior,
                    self.format,
                    &mut Default::default(),
                )
            });
            return top;
        }

        let margin = self.scrolloff.min(self.height.saturating_sub(1) / 2);
        let edge = if forward {
            margin
        } else {
            self.height - margin - 1
        };
        let head = self.row_start(top, edge as isize);
        let primary = selection.primary();
        let cursor = primary.cursor(self.text);
        if if forward {
            head > cursor
        } else {
            head < cursor
        } {
            let anchor = if extend { primary.anchor } else { head };
            *selection = selection
                .clone()
                .replace(selection.primary_index(), Range::new(anchor, head));
        }
        top
    }
}
