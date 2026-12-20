use std::sync::LazyLock;

use helix_core::{
    ChangeSet, Range, Rope, RopeSlice, Selection, Syntax,
    indent::{self, IndentStyle},
    object,
    syntax::{Loader, config::IndentationHeuristic},
    textobject::{self, TextObject},
};

static LOADER: LazyLock<Loader> = LazyLock::new(|| {
    let config = toml::from_str(
        r#"
[[language]]
name = "json"
scope = "source.json"
injection-regex = "json"
file-types = ["json"]

[[language]]
name = "javascript"
scope = "source.js"
injection-regex = "(js|javascript)"
file-types = ["js", "mjs", "cjs"]

[[language]]
name = "typescript"
scope = "source.ts"
injection-regex = "(ts|typescript)"
file-types = ["ts", "mts", "cts"]

[[language]]
name = "tsx"
scope = "source.tsx"
injection-regex = "(tsx)"
file-types = ["tsx"]
"#,
    )
    .expect("the bundled language config is valid");
    Loader::new(config).expect("the bundled languages have valid file types")
});

pub struct SyntaxSession {
    syntax: Syntax,
    selections: Vec<Selection>,
}

impl SyntaxSession {
    pub fn new(language: Option<&str>, doc: &Rope) -> Option<Self> {
        let language = LOADER.language_for_name(language?)?;
        Some(Self {
            syntax: Syntax::new(doc.slice(..), language, &LOADER).ok()?,
            selections: Vec::new(),
        })
    }

    pub fn update(&mut self, before: &Rope, after: &Rope, changes: &ChangeSet) -> bool {
        self.syntax
            .update(before.slice(..), after.slice(..), changes, &LOADER)
            .is_ok()
    }

    pub fn tree(&self) -> &Syntax {
        &self.syntax
    }

    pub fn indent_for_open_line(
        &self,
        text: RopeSlice,
        style: &IndentStyle,
        tab_width: usize,
        preceding_line: usize,
        insert_at: usize,
        current_line: usize,
    ) -> String {
        indent::indent_for_newline(
            &LOADER,
            Some(&self.syntax),
            &IndentationHeuristic::default(),
            style,
            tab_width,
            text,
            preceding_line,
            insert_at,
            current_line,
        )
    }

    pub fn text_object(
        &self,
        text: RopeSlice,
        range: Range,
        kind: TextObject,
        name: &str,
        count: usize,
    ) -> Range {
        textobject::textobject_treesitter(text, range, kind, name, &self.syntax, &LOADER, count)
    }

    // Adapted from helix-term's syntax selection commands (MPL-2.0).
    pub fn select(&mut self, text: RopeSlice, selection: Selection, key: &str) -> Selection {
        match key {
            "Alt-o" => {
                let expanded = object::expand_selection(&self.syntax, text, selection.clone());
                if expanded != selection {
                    self.selections.push(selection);
                }
                expanded
            }
            "Alt-i" => {
                if let Some(previous) = self.selections.pop() {
                    if selection.contains(&previous) {
                        return previous;
                    }
                    self.selections.clear();
                }
                object::shrink_selection(&self.syntax, text, selection)
            }
            "Alt-n" => object::select_next_sibling(&self.syntax, text, selection),
            "Alt-p" => object::select_prev_sibling(&self.syntax, text, selection),
            _ => selection,
        }
    }
}
