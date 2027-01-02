// Adapted from helix-view's key names, KeyEvent parser and parse_macro (MPL-2.0).

/// The browser and Helix names of the keys that do not type themselves.
const NAMES: [(&str, &str); 20] = [
    ("Backspace", "backspace"),
    ("Enter", "ret"),
    ("\n", "ret"),
    ("ArrowLeft", "left"),
    ("ArrowRight", "right"),
    ("ArrowUp", "up"),
    ("ArrowDown", "down"),
    ("Home", "home"),
    ("End", "end"),
    ("PageUp", "pageup"),
    ("PageDown", "pagedown"),
    ("Tab", "tab"),
    ("Delete", "del"),
    ("Insert", "ins"),
    ("Escape", "esc"),
    ("Space", "space"),
    (" ", "space"),
    ("-", "minus"),
    ("<", "lt"),
    (">", "gt"),
];

/// Writes a key such as `Ctrl-Shift-ArrowUp` as in a Helix macro, `<S-C-up>`. Returns
/// nothing for keys that a terminal does not send, such as a lone modifier.
pub(crate) fn write_key(key: &str) -> Option<String> {
    let mut code = key;
    let mut held = [false; 4];
    for (held, modifier) in held.iter_mut().zip(["Ctrl-", "Alt-", "Meta-", "Shift-"]) {
        if let Some(rest) = code.strip_prefix(modifier) {
            *held = true;
            code = rest;
        }
    }
    let [ctrl, alt, meta, shift] = held;
    // Terminals report Shift along with an uppercase letter, so hx stores `<S-A>`.
    let mut chars = code.chars();
    let shift = shift || chars.next().is_some_and(char::is_uppercase) && chars.next().is_none();
    let is_function = code
        .strip_prefix('F')
        .is_some_and(|number| number.parse::<u8>().is_ok());
    let code = match NAMES.iter().find(|(browser, _)| *browser == code) {
        Some((_, name)) => name,
        None if is_function || code.chars().count() == 1 => code,
        None => return None,
    };
    let modifiers = [(meta, "Meta-"), (shift, "S-"), (alt, "A-"), (ctrl, "C-")];
    let mut written: String = modifiers
        .iter()
        .filter_map(|(held, name)| held.then_some(*name))
        .collect();
    written.push_str(code);
    if written.chars().count() > 1 {
        written = format!("<{written}>");
    }
    Some(written)
}

/// Reads the keys of a Helix macro such as `w<C-a>`, and returns their browser names.
pub(crate) fn parse_macro(text: &str) -> Result<Vec<String>, String> {
    let mut keys = Vec::new();
    let mut rest = text;
    while let Some(ch) = rest.chars().next() {
        let (key, length) = match ch {
            '>' => return Err("Unmatched '>'".into()),
            '<' => {
                let end = rest.find('>').ok_or("'>' expected")?;
                (&rest[1..end], end + 1)
            }
            '-' => ("minus", 1),
            _ => (&rest[..ch.len_utf8()], ch.len_utf8()),
        };
        keys.push(key);
        rest = &rest[length..];
    }
    keys.into_iter().map(parse_key).collect()
}

pub(crate) fn parse_key(key: &str) -> Result<String, String> {
    let mut tokens: Vec<_> = key.split('-').collect();
    let mut code = tokens.pop().unwrap_or_default().to_owned();
    if let Some((browser, _)) = NAMES.iter().find(|(_, name)| *name == code) {
        code = (*browser).into();
    } else if code == " " {
        code = "Space".into();
    } else if code.chars().count() != 1 {
        if let Some(number) = code.strip_prefix('F').filter(|number| !number.is_empty()) {
            let number: u8 = number.parse().map_err(|error| format!("{error}"))?;
            if !(1..25).contains(&number) {
                return Err(format!("Invalid function key '{number}'"));
            }
        } else if key == "-" {
            return Ok(key.into());
        } else if key.ends_with('-') && tokens.last().is_some_and(|token| token.is_empty()) {
            let key = key.trim_end_matches('-');
            return Err(format!(
                "Key '-' cannot be used with modifiers, use '{key}-minus' instead"
            ));
        } else {
            return Err(format!("Invalid key code '{code}'"));
        }
    }
    let [mut ctrl, mut alt, mut meta, mut shift] = [false; 4];
    for token in tokens {
        let held = match token {
            "S" => &mut shift,
            "A" => &mut alt,
            "C" => &mut ctrl,
            "Meta" | "Cmd" | "Win" => &mut meta,
            _ => return Err(format!("Invalid key modifier '{token}-'")),
        };
        if std::mem::replace(held, true) {
            return Err(format!("Repeated key modifier '{token}-'"));
        }
    }
    // As in hx, Shift is already part of the character.
    if code == "Space" || code.chars().count() == 1 {
        if shift && code != "Space" {
            code.make_ascii_uppercase();
        }
        shift = false;
    }
    let modifiers = [
        (ctrl, "Ctrl-"),
        (alt, "Alt-"),
        (meta, "Meta-"),
        (shift, "Shift-"),
    ];
    Ok(modifiers
        .iter()
        .filter_map(|(held, name)| held.then_some(*name))
        .chain([code.as_str()])
        .collect())
}
