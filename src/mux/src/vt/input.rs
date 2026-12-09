use super::types::{
    ActiveScreen, Error, FocusEvent, KeyAction, MouseAction, MouseButton, KEY_A, KEY_BACKQUOTE,
    KEY_BACKSLASH, KEY_BACKSPACE, KEY_BRACKET_LEFT, KEY_BRACKET_RIGHT, KEY_COMMA, KEY_DELETE,
    KEY_DIGIT_0, KEY_DIGIT_9, KEY_DOWN, KEY_END, KEY_ENTER, KEY_EQUAL, KEY_ESCAPE, KEY_F1, KEY_F10,
    KEY_F11, KEY_F12, KEY_F2, KEY_F3, KEY_F4, KEY_F5, KEY_F6, KEY_F7, KEY_F8, KEY_F9, KEY_HOME,
    KEY_INSERT, KEY_LEFT, KEY_MINUS, KEY_PAGE_DOWN, KEY_PAGE_UP, KEY_PERIOD, KEY_QUOTE, KEY_RIGHT,
    KEY_SEMICOLON, KEY_SLASH, KEY_SPACE, KEY_TAB, KEY_UNIDENTIFIED, KEY_UP, KEY_Z,
    MODE_APPLICATION_CURSOR_KEYS, MODE_MOUSE_ALTERNATE_SCROLL, MODE_MOUSE_ANY, MODE_MOUSE_BUTTON,
    MODE_MOUSE_NORMAL, MODE_MOUSE_SGR, MODE_MOUSE_UTF8, MODE_X10_MOUSE, MOD_ALT, MOD_CTRL,
    MOD_SHIFT, MOD_SUPER,
};

/// Encodes terminal focus gained/lost reports (`CSI I` / `CSI O`).
pub fn encode_focus(event: FocusEvent) -> Result<Vec<u8>, Error> {
    Ok(match event {
        FocusEvent::Gained => b"\x1b[I".to_vec(),
        FocusEvent::Lost => b"\x1b[O".to_vec(),
    })
}

// ─── Key Event & Encoder ────────────────────────────────────────────────────

/// Input key event fed to [`KeyEncoder`].
#[derive(Debug, Clone, Default)]
pub struct KeyEvent {
    action: KeyAction,
    key: u32,
    mods: u16,
    utf8: String,
    unshifted_codepoint: u32,
}

impl KeyEvent {
    pub fn new() -> Result<Self, Error> {
        Ok(Self::default())
    }

    pub fn set_action(&mut self, action: KeyAction) {
        self.action = action;
    }

    pub fn set_key(&mut self, key: u32) {
        self.key = key;
    }

    pub fn set_mods(&mut self, mods: u16) {
        self.mods = mods;
    }

    pub fn set_utf8(&mut self, text: &str) {
        self.utf8.clear();
        self.utf8.push_str(text);
    }

    pub fn set_unshifted_codepoint(&mut self, codepoint: u32) {
        self.unshifted_codepoint = codepoint;
    }
}

/// Stateful key encoder synchronized with a [`super::Terminal`]'s keyboard modes.
#[derive(Debug, Clone, Default)]
pub struct KeyEncoder {
    cursor_key_application: bool,
    kitty_flags: u8,
}

impl KeyEncoder {
    pub fn new() -> Result<Self, Error> {
        Ok(Self::default())
    }

    pub fn set_from_terminal(&mut self, terminal: &super::Terminal) {
        self.cursor_key_application = terminal
            .mode_get(MODE_APPLICATION_CURSOR_KEYS)
            .unwrap_or(false);
        self.kitty_flags = terminal.kitty_keyboard_flags().unwrap_or(0);
    }

    pub fn encode(&mut self, event: &KeyEvent) -> Result<Vec<u8>, Error> {
        let disambiguate = (self.kitty_flags & 1) != 0;
        let report_events = (self.kitty_flags & 2) != 0;
        let report_all = (self.kitty_flags & 8) != 0;

        if event.action == KeyAction::Release && !report_events {
            return Ok(Vec::new());
        }

        let kitty_mod = kitty_modifier_value(event.mods);
        let event_type_suffix = match event.action {
            KeyAction::Press => None,
            KeyAction::Repeat if report_events => Some(2u8),
            KeyAction::Release if report_events => Some(3u8),
            _ => None,
        };

        // Functional & navigation keys (CSI 1;mod X or CSI num;mod ~)
        if let Some(bytes) = encode_special_key(
            event.key,
            event.mods,
            kitty_mod,
            event_type_suffix,
            self.cursor_key_application,
            disambiguate,
            report_all,
        ) {
            return Ok(bytes);
        }

        // Character / printable keys
        let base_cp = if event.unshifted_codepoint != 0 {
            event.unshifted_codepoint
        } else if let Some(cp) = key_to_unshifted_codepoint(event.key) {
            cp
        } else if let Some(ch) = event.utf8.chars().next() {
            ch as u32
        } else {
            return Ok(Vec::new());
        };

        let has_non_shift_mod = (event.mods & (MOD_CTRL | MOD_ALT | MOD_SUPER)) != 0;
        if (disambiguate && has_non_shift_mod) || report_all || event_type_suffix.is_some() {
            return Ok(format_csi_u(base_cp, kitty_mod, event_type_suffix));
        }

        // Legacy encoding for ASCII / text keys
        if (event.mods & MOD_CTRL) != 0 {
            let mut out = Vec::new();
            if (event.mods & MOD_ALT) != 0 {
                out.push(0x1b);
            }
            if let Some(ctrl_byte) = legacy_ctrl_byte(base_cp) {
                out.push(ctrl_byte);
                return Ok(out);
            }
        }

        let mut out = Vec::new();
        if (event.mods & MOD_ALT) != 0 {
            out.push(0x1b);
        }
        if !event.utf8.is_empty() {
            out.extend_from_slice(event.utf8.as_bytes());
        } else if let Some(ch) = char::from_u32(base_cp) {
            let mut buf = [0u8; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
        }
        Ok(out)
    }
}

fn kitty_modifier_value(mods: u16) -> u8 {
    let mut bits = 0u8;
    if (mods & MOD_SHIFT) != 0 {
        bits |= 1;
    }
    if (mods & MOD_ALT) != 0 {
        bits |= 2;
    }
    if (mods & MOD_CTRL) != 0 {
        bits |= 4;
    }
    if (mods & MOD_SUPER) != 0 {
        bits |= 8;
    }
    bits + 1
}

fn format_csi_u(codepoint: u32, mod_val: u8, event_type: Option<u8>) -> Vec<u8> {
    match (mod_val, event_type) {
        (1, None) => format!("\x1b[{codepoint}u").into_bytes(),
        (m, None) => format!("\x1b[{codepoint};{m}u").into_bytes(),
        (m, Some(ev)) => format!("\x1b[{codepoint};{m}:{ev}u").into_bytes(),
    }
}

fn format_csi_letter(
    letter: char,
    mod_val: u8,
    event_type: Option<u8>,
    app_cursor: bool,
) -> Vec<u8> {
    match (mod_val, event_type) {
        (1, None) => {
            if app_cursor {
                format!("\x1bO{letter}").into_bytes()
            } else {
                format!("\x1b[{letter}").into_bytes()
            }
        }
        (m, None) => format!("\x1b[1;{m}{letter}").into_bytes(),
        (m, Some(ev)) => format!("\x1b[1;{m}:{ev}{letter}").into_bytes(),
    }
}

fn format_csi_tilde(code: u32, mod_val: u8, event_type: Option<u8>) -> Vec<u8> {
    match (mod_val, event_type) {
        (1, None) => format!("\x1b[{code}~").into_bytes(),
        (m, None) => format!("\x1b[{code};{m}~").into_bytes(),
        (m, Some(ev)) => format!("\x1b[{code};{m}:{ev}~").into_bytes(),
    }
}

fn encode_special_key(
    key: u32,
    mods: u16,
    kitty_mod: u8,
    event_type: Option<u8>,
    app_cursor: bool,
    disambiguate: bool,
    report_all: bool,
) -> Option<Vec<u8>> {
    let has_mods = mods != 0;
    let out = match key {
        KEY_UP => format_csi_letter('A', kitty_mod, event_type, app_cursor),
        KEY_DOWN => format_csi_letter('B', kitty_mod, event_type, app_cursor),
        KEY_RIGHT => format_csi_letter('C', kitty_mod, event_type, app_cursor),
        KEY_LEFT => format_csi_letter('D', kitty_mod, event_type, app_cursor),
        KEY_HOME => format_csi_letter('H', kitty_mod, event_type, app_cursor),
        KEY_END => format_csi_letter('F', kitty_mod, event_type, app_cursor),
        KEY_INSERT => format_csi_tilde(2, kitty_mod, event_type),
        KEY_DELETE => format_csi_tilde(3, kitty_mod, event_type),
        KEY_PAGE_UP => format_csi_tilde(5, kitty_mod, event_type),
        KEY_PAGE_DOWN => format_csi_tilde(6, kitty_mod, event_type),
        KEY_F1 => format_csi_letter('P', kitty_mod, event_type, true),
        KEY_F2 => format_csi_letter('Q', kitty_mod, event_type, true),
        KEY_F3 => {
            if disambiguate || report_all || event_type.is_some() {
                format_csi_tilde(13, kitty_mod, event_type)
            } else {
                format_csi_letter('R', kitty_mod, event_type, true)
            }
        }
        KEY_F4 => format_csi_letter('S', kitty_mod, event_type, true),
        KEY_F5 => format_csi_tilde(15, kitty_mod, event_type),
        KEY_F6 => format_csi_tilde(17, kitty_mod, event_type),
        KEY_F7 => format_csi_tilde(18, kitty_mod, event_type),
        KEY_F8 => format_csi_tilde(19, kitty_mod, event_type),
        KEY_F9 => format_csi_tilde(20, kitty_mod, event_type),
        KEY_F10 => format_csi_tilde(21, kitty_mod, event_type),
        KEY_F11 => format_csi_tilde(23, kitty_mod, event_type),
        KEY_F12 => format_csi_tilde(24, kitty_mod, event_type),
        KEY_ENTER => {
            if (disambiguate && has_mods) || report_all || event_type.is_some() {
                format_csi_u(13, kitty_mod, event_type)
            } else if (mods & MOD_ALT) != 0 {
                b"\x1b\r".to_vec()
            } else {
                b"\r".to_vec()
            }
        }
        KEY_TAB => {
            if (disambiguate && has_mods && mods != MOD_SHIFT) || report_all || event_type.is_some()
            {
                format_csi_u(9, kitty_mod, event_type)
            } else if mods == MOD_SHIFT {
                b"\x1b[Z".to_vec()
            } else if (mods & MOD_ALT) != 0 {
                b"\x1b\t".to_vec()
            } else {
                b"\t".to_vec()
            }
        }
        KEY_BACKSPACE => {
            if (disambiguate && has_mods) || report_all || event_type.is_some() {
                format_csi_u(127, kitty_mod, event_type)
            } else if (mods & MOD_CTRL) != 0 {
                if (mods & MOD_ALT) != 0 {
                    b"\x1b\x08".to_vec()
                } else {
                    b"\x08".to_vec()
                }
            } else if (mods & MOD_ALT) != 0 {
                b"\x1b\x7f".to_vec()
            } else {
                b"\x7f".to_vec()
            }
        }
        KEY_ESCAPE => {
            if disambiguate || report_all || event_type.is_some() {
                format_csi_u(27, kitty_mod, event_type)
            } else if (mods & MOD_ALT) != 0 {
                b"\x1b\x1b".to_vec()
            } else {
                b"\x1b".to_vec()
            }
        }
        _ => return None,
    };
    Some(out)
}

fn key_to_unshifted_codepoint(key: u32) -> Option<u32> {
    if (KEY_A..=KEY_Z).contains(&key) {
        return Some('a' as u32 + (key - KEY_A));
    }
    if (KEY_DIGIT_0..=KEY_DIGIT_9).contains(&key) {
        return Some('0' as u32 + (key - KEY_DIGIT_0));
    }
    Some(match key {
        KEY_BACKQUOTE => '`' as u32,
        KEY_BACKSLASH => '\\' as u32,
        KEY_BRACKET_LEFT => '[' as u32,
        KEY_BRACKET_RIGHT => ']' as u32,
        KEY_COMMA => ',' as u32,
        KEY_EQUAL => '=' as u32,
        KEY_MINUS => '-' as u32,
        KEY_PERIOD => '.' as u32,
        KEY_QUOTE => '\'' as u32,
        KEY_SEMICOLON => ';' as u32,
        KEY_SLASH => '/' as u32,
        KEY_SPACE => ' ' as u32,
        KEY_UNIDENTIFIED => return None,
        _ => return None,
    })
}

fn legacy_ctrl_byte(cp: u32) -> Option<u8> {
    match cp {
        0x61..=0x7A => Some((cp - 0x60) as u8),
        0x41..=0x5A => Some((cp - 0x40) as u8),
        0x20 | 0x32 => Some(0x00),
        0x5B | 0x33 => Some(0x1b),
        0x5C | 0x34 => Some(0x1c),
        0x5D | 0x35 => Some(0x1d),
        0x5E | 0x36 => Some(0x1e),
        0x5F | 0x2F | 0x37 => Some(0x1f),
        0x38 => Some(0x7f),
        _ => None,
    }
}

// ─── Mouse Event & Encoder ──────────────────────────────────────────────────

/// Input mouse event fed to [`MouseEncoder`].
#[derive(Debug, Clone, Default)]
pub struct MouseEvent {
    action: MouseAction,
    button: Option<MouseButton>,
    mods: u16,
    x: f32,
    y: f32,
}

impl MouseEvent {
    pub fn new() -> Result<Self, Error> {
        Ok(Self::default())
    }

    pub fn set_action(&mut self, action: MouseAction) {
        self.action = action;
    }

    pub fn set_button(&mut self, button: MouseButton) {
        self.button = Some(button);
    }

    pub fn clear_button(&mut self) {
        self.button = None;
    }

    pub fn set_mods(&mut self, mods: u16) {
        self.mods = mods;
    }

    pub fn set_position(&mut self, x: f32, y: f32) {
        self.x = x;
        self.y = y;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum MouseTrackMode {
    #[default]
    None,
    X10,
    Normal,
    Button,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum MouseFormat {
    #[default]
    X10,
    Utf8,
    Sgr,
}

/// Stateful mouse encoder synchronized with a [`super::Terminal`]'s mouse tracking modes.
#[derive(Debug, Clone)]
pub struct MouseEncoder {
    track_mode: MouseTrackMode,
    format: MouseFormat,
    alt_scroll: bool,
    alt_screen: bool,
    app_cursor: bool,
    screen_width: u32,
    screen_height: u32,
    cell_width: u32,
    cell_height: u32,
}

impl Default for MouseEncoder {
    fn default() -> Self {
        Self {
            track_mode: MouseTrackMode::None,
            format: MouseFormat::X10,
            alt_scroll: false,
            alt_screen: false,
            app_cursor: false,
            screen_width: 80,
            screen_height: 24,
            cell_width: 1,
            cell_height: 1,
        }
    }
}

impl MouseEncoder {
    pub fn new() -> Result<Self, Error> {
        Ok(Self::default())
    }

    pub fn set_from_terminal(&mut self, terminal: &super::Terminal) {
        self.track_mode = if terminal.mode_get(MODE_MOUSE_ANY).unwrap_or(false) {
            MouseTrackMode::Any
        } else if terminal.mode_get(MODE_MOUSE_BUTTON).unwrap_or(false) {
            MouseTrackMode::Button
        } else if terminal.mode_get(MODE_MOUSE_NORMAL).unwrap_or(false) {
            MouseTrackMode::Normal
        } else if terminal.mode_get(MODE_X10_MOUSE).unwrap_or(false) {
            MouseTrackMode::X10
        } else {
            MouseTrackMode::None
        };

        self.format = if terminal.mode_get(MODE_MOUSE_SGR).unwrap_or(false) {
            MouseFormat::Sgr
        } else if terminal.mode_get(MODE_MOUSE_UTF8).unwrap_or(false) {
            MouseFormat::Utf8
        } else {
            MouseFormat::X10
        };

        self.alt_scroll = terminal
            .mode_get(MODE_MOUSE_ALTERNATE_SCROLL)
            .unwrap_or(false);
        self.alt_screen = terminal.active_screen().ok() == Some(ActiveScreen::Alternate);
        self.app_cursor = terminal
            .mode_get(MODE_APPLICATION_CURSOR_KEYS)
            .unwrap_or(false);
    }

    pub fn set_size(
        &mut self,
        screen_width: u32,
        screen_height: u32,
        cell_width: u32,
        cell_height: u32,
    ) {
        self.screen_width = screen_width.max(1);
        self.screen_height = screen_height.max(1);
        self.cell_width = cell_width.max(1);
        self.cell_height = cell_height.max(1);
    }

    pub fn encode(&mut self, event: &MouseEvent) -> Result<Vec<u8>, Error> {
        // Alternate scroll mode (DECSET 1007): convert wheel into Up/Down arrow keys on alt screen
        // when mouse tracking itself is disabled.
        if self.track_mode == MouseTrackMode::None {
            if self.alt_scroll && self.alt_screen && event.action == MouseAction::Press {
                match event.button {
                    Some(MouseButton::WheelUp) => {
                        return Ok(if self.app_cursor {
                            b"\x1bOA".to_vec()
                        } else {
                            b"\x1b[A".to_vec()
                        });
                    }
                    Some(MouseButton::WheelDown) => {
                        return Ok(if self.app_cursor {
                            b"\x1bOB".to_vec()
                        } else {
                            b"\x1b[B".to_vec()
                        });
                    }
                    _ => {}
                }
            }
            return Ok(Vec::new());
        }

        // Filter events according to active tracking mode.
        match self.track_mode {
            MouseTrackMode::None => return Ok(Vec::new()),
            MouseTrackMode::X10 => {
                if event.action != MouseAction::Press {
                    return Ok(Vec::new());
                }
            }
            MouseTrackMode::Normal => {
                if event.action == MouseAction::Motion {
                    return Ok(Vec::new());
                }
            }
            MouseTrackMode::Button => {
                if event.action == MouseAction::Motion && event.button.is_none() {
                    return Ok(Vec::new());
                }
            }
            MouseTrackMode::Any => {}
        }

        let max_col = (self.screen_width / self.cell_width).saturating_sub(1);
        let max_row = (self.screen_height / self.cell_height).saturating_sub(1);
        let col = ((event.x.max(0.0) as u32) / self.cell_width).min(max_col);
        let row = ((event.y.max(0.0) as u32) / self.cell_height).min(max_row);

        let mut cb: u32 = match (self.format, event.action, event.button) {
            (MouseFormat::X10 | MouseFormat::Utf8, MouseAction::Release, _) => 3,
            (_, _, Some(MouseButton::Left)) => 0,
            (_, _, Some(MouseButton::Middle)) => 1,
            (_, _, Some(MouseButton::Right)) => 2,
            (_, _, Some(MouseButton::WheelUp)) => 64,
            (_, _, Some(MouseButton::WheelDown)) => 65,
            (_, _, Some(MouseButton::WheelLeft)) => 66,
            (_, _, Some(MouseButton::WheelRight)) => 67,
            (_, _, None) => 3,
        };

        if event.action == MouseAction::Motion {
            cb += 32;
        }
        if self.track_mode != MouseTrackMode::X10 {
            if (event.mods & MOD_SHIFT) != 0 {
                cb += 4;
            }
            if (event.mods & MOD_ALT) != 0 {
                cb += 8;
            }
            if (event.mods & MOD_CTRL) != 0 {
                cb += 16;
            }
        }

        let col_1 = col + 1;
        let row_1 = row + 1;

        match self.format {
            MouseFormat::Sgr => {
                let suffix = if event.action == MouseAction::Release {
                    'm'
                } else {
                    'M'
                };
                Ok(format!("\x1b[<{cb};{col_1};{row_1}{suffix}").into_bytes())
            }
            MouseFormat::Utf8 => {
                let mut out = vec![0x1b, b'[', b'M'];
                encode_utf8_mouse_val(&mut out, cb + 32);
                encode_utf8_mouse_val(&mut out, col_1 + 32);
                encode_utf8_mouse_val(&mut out, row_1 + 32);
                Ok(out)
            }
            MouseFormat::X10 => {
                if col_1 > 223 || row_1 > 223 {
                    return Ok(Vec::new());
                }
                Ok(vec![
                    0x1b,
                    b'[',
                    b'M',
                    (cb + 32).min(255) as u8,
                    (col_1 + 32) as u8,
                    (row_1 + 32) as u8,
                ])
            }
        }
    }
}

fn encode_utf8_mouse_val(out: &mut Vec<u8>, value: u32) {
    if let Some(ch) = char::from_u32(value.min(2047)) {
        let mut buf = [0u8; 4];
        out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
    }
}
