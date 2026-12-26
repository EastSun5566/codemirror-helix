use std::collections::VecDeque;

use helix_core::{ChangeSet, RopeSlice, Selection};

const CAPACITY: usize = 30;

// Adapted from helix-view's JumpList for a single document (MPL-2.0).
/// The selections that Ctrl-o and Ctrl-i visit, oldest first.
#[derive(Default)]
pub(crate) struct JumpList {
    jumps: VecDeque<Selection>,
    /// The entry shown now, or the length of the list after a new jump.
    current: usize,
}

impl JumpList {
    /// Drops the entries after the current one and returns how many old ones no longer fit.
    pub fn push(&mut self, jump: Selection) -> usize {
        let mut dropped = 0;
        self.jumps.truncate(self.current);
        if self.jumps.back() != Some(&jump) {
            while self.jumps.len() >= CAPACITY {
                self.jumps.pop_front();
                dropped += 1;
            }
            self.jumps.push_back(jump);
            self.current = self.jumps.len();
        }
        dropped
    }

    pub fn forward(&mut self, count: usize) -> Option<&Selection> {
        let next = self.current.checked_add(count)?;
        let jump = self.jumps.get(next)?;
        self.current = next;
        Some(jump)
    }

    /// The first step back also saves `selection`, so that `forward` can return to it.
    pub fn backward(&mut self, selection: &Selection, count: usize) -> Option<&Selection> {
        let mut current = self.current.checked_sub(count)?;
        if self.current == self.jumps.len() {
            current = current.saturating_sub(self.push(selection.clone()));
        }
        self.current = current;
        // Skip an entry that is already selected.
        if self.jumps.get(current)? == selection {
            self.current = current.checked_sub(1)?;
        }
        self.jumps.get(self.current)
    }

    /// Moves every entry along with an edit that led to `text`.
    pub fn map(&mut self, changes: &ChangeSet, text: RopeSlice) {
        for jump in &mut self.jumps {
            *jump = jump.clone().map(changes).ensure_invariants(text);
        }
    }
}
