pub(super) fn vt_key_event_from_terminal_key(
    key: crate::input::TerminalKey,
) -> Option<crate::vt::KeyEvent> {
    let mut event = crate::vt::KeyEvent::new().ok()?;
    event.set_action(match key.kind {
        crossterm::event::KeyEventKind::Press => crate::vt::KeyAction::Press,
        crossterm::event::KeyEventKind::Release => crate::vt::KeyAction::Release,
        crossterm::event::KeyEventKind::Repeat => crate::vt::KeyAction::Repeat,
    });
    event.set_mods(vt_mods_from_key_modifiers(key.modifiers));
    event.set_key(vt_key_from_crossterm_key_code(
        key.code,
        key.shifted_codepoint,
    )?);

    if let Some(text) = vt_key_text(key) {
        event.set_utf8(&text);
    } else {
        event.set_utf8("");
    }

    if let Some(codepoint) = vt_unshifted_codepoint(key) {
        event.set_unshifted_codepoint(codepoint);
    }

    Some(event)
}

pub(super) fn vt_prefers_vibe_mux_text_encoding(key: crate::input::TerminalKey) -> bool {
    matches!(key.code, crossterm::event::KeyCode::Char(_))
}

pub(super) fn vt_mods_from_key_modifiers(modifiers: crossterm::event::KeyModifiers) -> u16 {
    let mut vt_mods = 0u16;
    if modifiers.contains(crossterm::event::KeyModifiers::SHIFT) {
        vt_mods |= crate::vt::MOD_SHIFT;
    }
    if modifiers.contains(crossterm::event::KeyModifiers::CONTROL) {
        vt_mods |= crate::vt::MOD_CTRL;
    }
    if modifiers.contains(crossterm::event::KeyModifiers::ALT) {
        vt_mods |= crate::vt::MOD_ALT;
    }
    if modifiers.contains(crossterm::event::KeyModifiers::SUPER) {
        vt_mods |= crate::vt::MOD_SUPER;
    }
    vt_mods
}

pub(super) fn vt_mouse_encoder_for_terminal(
    terminal: &crate::vt::Terminal,
) -> Option<crate::vt::MouseEncoder> {
    let mut encoder = crate::vt::MouseEncoder::new().ok()?;
    encoder.set_from_terminal(terminal);
    let cols = terminal.cols().ok()? as u32;
    let rows = terminal.rows().ok()? as u32;
    encoder.set_size(cols, rows, 1, 1);
    Some(encoder)
}

pub(super) fn vt_mouse_event_from_button_kind(
    kind: crossterm::event::MouseEventKind,
    column: u16,
    row: u16,
    modifiers: crossterm::event::KeyModifiers,
) -> Option<crate::vt::MouseEvent> {
    let mut event = crate::vt::MouseEvent::new().ok()?;
    let (action, button) = match kind {
        crossterm::event::MouseEventKind::Down(crossterm::event::MouseButton::Left) => (
            crate::vt::MOUSE_ACTION_PRESS,
            Some(crate::vt::MOUSE_BUTTON_LEFT),
        ),
        crossterm::event::MouseEventKind::Down(crossterm::event::MouseButton::Middle) => (
            crate::vt::MOUSE_ACTION_PRESS,
            Some(crate::vt::MOUSE_BUTTON_MIDDLE),
        ),
        crossterm::event::MouseEventKind::Down(crossterm::event::MouseButton::Right) => (
            crate::vt::MOUSE_ACTION_PRESS,
            Some(crate::vt::MOUSE_BUTTON_RIGHT),
        ),
        crossterm::event::MouseEventKind::Up(crossterm::event::MouseButton::Left) => (
            crate::vt::MOUSE_ACTION_RELEASE,
            Some(crate::vt::MOUSE_BUTTON_LEFT),
        ),
        crossterm::event::MouseEventKind::Up(crossterm::event::MouseButton::Middle) => (
            crate::vt::MOUSE_ACTION_RELEASE,
            Some(crate::vt::MOUSE_BUTTON_MIDDLE),
        ),
        crossterm::event::MouseEventKind::Up(crossterm::event::MouseButton::Right) => (
            crate::vt::MOUSE_ACTION_RELEASE,
            Some(crate::vt::MOUSE_BUTTON_RIGHT),
        ),
        crossterm::event::MouseEventKind::Drag(crossterm::event::MouseButton::Left) => (
            crate::vt::MOUSE_ACTION_MOTION,
            Some(crate::vt::MOUSE_BUTTON_LEFT),
        ),
        crossterm::event::MouseEventKind::Drag(crossterm::event::MouseButton::Middle) => (
            crate::vt::MOUSE_ACTION_MOTION,
            Some(crate::vt::MOUSE_BUTTON_MIDDLE),
        ),
        crossterm::event::MouseEventKind::Drag(crossterm::event::MouseButton::Right) => (
            crate::vt::MOUSE_ACTION_MOTION,
            Some(crate::vt::MOUSE_BUTTON_RIGHT),
        ),
        _ => return None,
    };
    event.set_action(action);
    if let Some(button) = button {
        event.set_button(button);
    } else {
        event.clear_button();
    }
    event.set_mods(vt_mods_from_key_modifiers(modifiers));
    event.set_position(column as f32, row as f32);
    Some(event)
}

pub(super) fn vt_mouse_event_from_wheel_kind(
    kind: crossterm::event::MouseEventKind,
    column: u16,
    row: u16,
    modifiers: crossterm::event::KeyModifiers,
) -> Option<crate::vt::MouseEvent> {
    let mut event = crate::vt::MouseEvent::new().ok()?;
    event.set_action(crate::vt::MOUSE_ACTION_PRESS);
    let button = match kind {
        crossterm::event::MouseEventKind::ScrollUp => crate::vt::MOUSE_BUTTON_WHEEL_UP,
        crossterm::event::MouseEventKind::ScrollDown => crate::vt::MOUSE_BUTTON_WHEEL_DOWN,
        crossterm::event::MouseEventKind::ScrollLeft => crate::vt::MOUSE_BUTTON_WHEEL_LEFT,
        crossterm::event::MouseEventKind::ScrollRight => crate::vt::MOUSE_BUTTON_WHEEL_RIGHT,
        _ => return None,
    };
    event.set_button(button);
    event.set_mods(vt_mods_from_key_modifiers(modifiers));
    event.set_position(column as f32, row as f32);
    Some(event)
}

fn vt_key_text(key: crate::input::TerminalKey) -> Option<String> {
    match key.code {
        crossterm::event::KeyCode::Char(c) => Some(
            key.shifted_codepoint
                .and_then(char::from_u32)
                .unwrap_or(c)
                .to_string(),
        ),
        _ => None,
    }
}

fn vt_unshifted_codepoint(key: crate::input::TerminalKey) -> Option<u32> {
    match key.code {
        crossterm::event::KeyCode::Char(c) => Some(c as u32),
        _ => None,
    }
}

fn vt_key_from_crossterm_key_code(
    code: crossterm::event::KeyCode,
    shifted_codepoint: Option<u32>,
) -> Option<u32> {
    use crate::vt;
    use crossterm::event::KeyCode;

    match code {
        KeyCode::Backspace => Some(vt::KEY_BACKSPACE),
        KeyCode::Enter => Some(vt::KEY_ENTER),
        KeyCode::Left => Some(vt::KEY_LEFT),
        KeyCode::Right => Some(vt::KEY_RIGHT),
        KeyCode::Up => Some(vt::KEY_UP),
        KeyCode::Down => Some(vt::KEY_DOWN),
        KeyCode::Home => Some(vt::KEY_HOME),
        KeyCode::End => Some(vt::KEY_END),
        KeyCode::PageUp => Some(vt::KEY_PAGE_UP),
        KeyCode::PageDown => Some(vt::KEY_PAGE_DOWN),
        KeyCode::Tab | KeyCode::BackTab => Some(vt::KEY_TAB),
        KeyCode::Delete => Some(vt::KEY_DELETE),
        KeyCode::Insert => Some(vt::KEY_INSERT),
        KeyCode::Esc => Some(vt::KEY_ESCAPE),
        KeyCode::F(n) => Some(match n {
            1 => vt::KEY_F1,
            2 => vt::KEY_F2,
            3 => vt::KEY_F3,
            4 => vt::KEY_F4,
            5 => vt::KEY_F5,
            6 => vt::KEY_F6,
            7 => vt::KEY_F7,
            8 => vt::KEY_F8,
            9 => vt::KEY_F9,
            10 => vt::KEY_F10,
            11 => vt::KEY_F11,
            12 => vt::KEY_F12,
            _ => return None,
        }),
        KeyCode::Char(c) => vt_key_from_char(c, shifted_codepoint),
        _ => None,
    }
}

fn vt_key_from_char(c: char, shifted_codepoint: Option<u32>) -> Option<u32> {
    use crate::vt;

    let base = if let Some(shifted) = shifted_codepoint.and_then(char::from_u32) {
        vt_unshifted_ascii_pair(shifted).unwrap_or(c)
    } else {
        c
    };

    match base.to_ascii_lowercase() {
        'a' => Some(vt::KEY_A),
        'b' => Some(vt::KEY_B),
        'c' => Some(vt::KEY_C),
        'd' => Some(vt::KEY_D),
        'e' => Some(vt::KEY_E),
        'f' => Some(vt::KEY_F),
        'g' => Some(vt::KEY_G),
        'h' => Some(vt::KEY_H),
        'i' => Some(vt::KEY_I),
        'j' => Some(vt::KEY_J),
        'k' => Some(vt::KEY_K),
        'l' => Some(vt::KEY_L),
        'm' => Some(vt::KEY_M),
        'n' => Some(vt::KEY_N),
        'o' => Some(vt::KEY_O),
        'p' => Some(vt::KEY_P),
        'q' => Some(vt::KEY_Q),
        'r' => Some(vt::KEY_R),
        's' => Some(vt::KEY_S),
        't' => Some(vt::KEY_T),
        'u' => Some(vt::KEY_U),
        'v' => Some(vt::KEY_V),
        'w' => Some(vt::KEY_W),
        'x' => Some(vt::KEY_X),
        'y' => Some(vt::KEY_Y),
        'z' => Some(vt::KEY_Z),
        '0' => Some(vt::KEY_DIGIT_0),
        '1' => Some(vt::KEY_DIGIT_1),
        '2' => Some(vt::KEY_DIGIT_2),
        '3' => Some(vt::KEY_DIGIT_3),
        '4' => Some(vt::KEY_DIGIT_4),
        '5' => Some(vt::KEY_DIGIT_5),
        '6' => Some(vt::KEY_DIGIT_6),
        '7' => Some(vt::KEY_DIGIT_7),
        '8' => Some(vt::KEY_DIGIT_8),
        '9' => Some(vt::KEY_DIGIT_9),
        '`' => Some(vt::KEY_BACKQUOTE),
        '\\' => Some(vt::KEY_BACKSLASH),
        '[' => Some(vt::KEY_BRACKET_LEFT),
        ']' => Some(vt::KEY_BRACKET_RIGHT),
        ',' => Some(vt::KEY_COMMA),
        '=' => Some(vt::KEY_EQUAL),
        '-' => Some(vt::KEY_MINUS),
        '.' => Some(vt::KEY_PERIOD),
        '\'' => Some(vt::KEY_QUOTE),
        ';' => Some(vt::KEY_SEMICOLON),
        '/' => Some(vt::KEY_SLASH),
        ' ' => Some(vt::KEY_SPACE),
        _ => None,
    }
}

fn vt_unshifted_ascii_pair(c: char) -> Option<char> {
    Some(match c {
        '!' => '1',
        '@' => '2',
        '#' => '3',
        '$' => '4',
        '%' => '5',
        '^' => '6',
        '&' => '7',
        '*' => '8',
        '(' => '9',
        ')' => '0',
        '_' => '-',
        '+' => '=',
        '{' => '[',
        '}' => ']',
        '|' => '\\',
        ':' => ';',
        '"' => '\'',
        '<' => ',',
        '>' => '.',
        '?' => '/',
        '~' => '`',
        _ => return None,
    })
}
