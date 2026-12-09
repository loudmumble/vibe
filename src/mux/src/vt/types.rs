use std::fmt;

/// Error returned by in-house VT terminal emulator operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidValue,
    OutOfBounds,
    OutOfSpace,
    NoValue,
    Unsupported,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let msg = match self {
            Self::InvalidValue => "invalid value",
            Self::OutOfBounds => "coordinate out of bounds",
            Self::OutOfSpace => "buffer out of space",
            Self::NoValue => "no value",
            Self::Unsupported => "unsupported operation",
        };
        write!(f, "vt error: {msg}")
    }
}

impl std::error::Error for Error {}

/// Dirty state reported by [`super::RenderState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dirty {
    Clean,
    Partial,
    Full,
}

/// Terminal focus notification event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusEvent {
    Gained,
    Lost,
}

/// Which screen buffer is currently active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveScreen {
    Primary,
    Alternate,
}

/// Visual shape of the terminal cursor (DECSCUSR).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorVisualStyle {
    Bar,
    Block,
    Underline,
    BlockHollow,
}

/// Scrollbar geometry for the active screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalScrollbar {
    pub total: usize,
    pub offset: usize,
    pub len: usize,
}

/// Cursor position in viewport coordinates (0-based).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CursorViewport {
    pub x: u16,
    pub y: u16,
    pub wide_tail: bool,
}

/// 24-bit RGB color.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RgbColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

/// Cell foreground/background/underline color specification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellColor {
    Palette(u8),
    Rgb(RgbColor),
}

/// SGR text style attributes attached to a cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CellStyle {
    pub fg_color: Option<CellColor>,
    pub bg_color: Option<CellColor>,
    pub underline_color: Option<CellColor>,
    pub bold: bool,
    pub italic: bool,
    pub faint: bool,
    pub blink: bool,
    pub inverse: bool,
    pub invisible: bool,
    pub strikethrough: bool,
    pub overline: bool,
    pub underlined: bool,
}

impl CellStyle {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// Effective terminal colors exposed by [`super::RenderState::colors`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RenderColors {
    pub background: RgbColor,
    pub foreground: RgbColor,
    pub cursor: Option<RgbColor>,
    pub palette: [RgbColor; 256],
}

/// Width role of a cell in the terminal grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CellWide {
    #[default]
    Narrow,
    Wide,
    SpacerTail,
    SpacerHead,
}

/// Pixel encoding format for a Kitty graphics image.
#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq)]
pub enum KittyImageFormat {
    Rgb,
    Rgba,
    Png,
}

/// Kitty image placement ready for host terminal passthrough/rendering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KittyImagePlacement {
    pub image_id: u32,
    pub placement_id: u32,
    pub z: i32,
    pub x_offset: u32,
    pub y_offset: u32,
    pub image_width: u32,
    pub image_height: u32,
    pub format: KittyImageFormat,
    pub data_len: usize,
    pub data_fingerprint: u64,
    pub data: Vec<u8>,
    pub render: KittyPlacementRenderInfo,
}

/// Lightweight metadata descriptor used to filter whether image pixel bytes are needed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KittyImageDescriptor {
    pub image_id: u32,
    pub placement_id: u32,
    pub image_width: u32,
    pub image_height: u32,
    pub format: KittyImageFormat,
    pub data_len: usize,
    pub data_fingerprint: u64,
}

/// Viewport projection geometry for a Kitty image placement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KittyPlacementRenderInfo {
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub grid_cols: u32,
    pub grid_rows: u32,
    pub viewport_col: i32,
    pub viewport_row: i32,
    pub source_x: u32,
    pub source_y: u32,
    pub source_width: u32,
    pub source_height: u32,
}

// ─── Modifier Flags ─────────────────────────────────────────────────────────

pub const MOD_SHIFT: u16 = 1 << 0;
pub const MOD_CTRL: u16 = 1 << 1;
pub const MOD_ALT: u16 = 1 << 2;
pub const MOD_SUPER: u16 = 1 << 3;

// ─── Key & Mouse Constants ──────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KeyAction {
    Release,
    #[default]
    Press,
    Repeat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MouseAction {
    #[default]
    Press,
    Release,
    Motion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
    WheelUp,
    WheelDown,
    WheelLeft,
    WheelRight,
}

pub const MOUSE_ACTION_PRESS: MouseAction = MouseAction::Press;
pub const MOUSE_ACTION_RELEASE: MouseAction = MouseAction::Release;
pub const MOUSE_ACTION_MOTION: MouseAction = MouseAction::Motion;

pub const MOUSE_BUTTON_LEFT: MouseButton = MouseButton::Left;
pub const MOUSE_BUTTON_RIGHT: MouseButton = MouseButton::Right;
pub const MOUSE_BUTTON_MIDDLE: MouseButton = MouseButton::Middle;
pub const MOUSE_BUTTON_WHEEL_UP: MouseButton = MouseButton::WheelUp;
pub const MOUSE_BUTTON_WHEEL_DOWN: MouseButton = MouseButton::WheelDown;
pub const MOUSE_BUTTON_WHEEL_LEFT: MouseButton = MouseButton::WheelLeft;
pub const MOUSE_BUTTON_WHEEL_RIGHT: MouseButton = MouseButton::WheelRight;

/// Physical/logical key identifiers used by [`super::KeyEvent`] and [`super::KeyEncoder`].
pub const KEY_UNIDENTIFIED: u32 = 0;
pub const KEY_A: u32 = 1;
pub const KEY_B: u32 = 2;
pub const KEY_C: u32 = 3;
pub const KEY_D: u32 = 4;
pub const KEY_E: u32 = 5;
pub const KEY_F: u32 = 6;
pub const KEY_G: u32 = 7;
pub const KEY_H: u32 = 8;
pub const KEY_I: u32 = 9;
pub const KEY_J: u32 = 10;
pub const KEY_K: u32 = 11;
pub const KEY_L: u32 = 12;
pub const KEY_M: u32 = 13;
pub const KEY_N: u32 = 14;
pub const KEY_O: u32 = 15;
pub const KEY_P: u32 = 16;
pub const KEY_Q: u32 = 17;
pub const KEY_R: u32 = 18;
pub const KEY_S: u32 = 19;
pub const KEY_T: u32 = 20;
pub const KEY_U: u32 = 21;
pub const KEY_V: u32 = 22;
pub const KEY_W: u32 = 23;
pub const KEY_X: u32 = 24;
pub const KEY_Y: u32 = 25;
pub const KEY_Z: u32 = 26;
pub const KEY_DIGIT_0: u32 = 27;
pub const KEY_DIGIT_1: u32 = 28;
pub const KEY_DIGIT_2: u32 = 29;
pub const KEY_DIGIT_3: u32 = 30;
pub const KEY_DIGIT_4: u32 = 31;
pub const KEY_DIGIT_5: u32 = 32;
pub const KEY_DIGIT_6: u32 = 33;
pub const KEY_DIGIT_7: u32 = 34;
pub const KEY_DIGIT_8: u32 = 35;
pub const KEY_DIGIT_9: u32 = 36;
pub const KEY_BACKQUOTE: u32 = 37;
pub const KEY_BACKSLASH: u32 = 38;
pub const KEY_BRACKET_LEFT: u32 = 39;
pub const KEY_BRACKET_RIGHT: u32 = 40;
pub const KEY_COMMA: u32 = 41;
pub const KEY_EQUAL: u32 = 42;
pub const KEY_MINUS: u32 = 43;
pub const KEY_PERIOD: u32 = 44;
pub const KEY_QUOTE: u32 = 45;
pub const KEY_SEMICOLON: u32 = 46;
pub const KEY_SLASH: u32 = 47;
pub const KEY_SPACE: u32 = 48;
pub const KEY_ENTER: u32 = 49;
pub const KEY_TAB: u32 = 50;
pub const KEY_BACKSPACE: u32 = 51;
pub const KEY_ESCAPE: u32 = 52;
pub const KEY_INSERT: u32 = 53;
pub const KEY_DELETE: u32 = 54;
pub const KEY_UP: u32 = 55;
pub const KEY_DOWN: u32 = 56;
pub const KEY_LEFT: u32 = 57;
pub const KEY_RIGHT: u32 = 58;
pub const KEY_HOME: u32 = 59;
pub const KEY_END: u32 = 60;
pub const KEY_PAGE_UP: u32 = 61;
pub const KEY_PAGE_DOWN: u32 = 62;
pub const KEY_F1: u32 = 63;
pub const KEY_F2: u32 = 64;
pub const KEY_F3: u32 = 65;
pub const KEY_F4: u32 = 66;
pub const KEY_F5: u32 = 67;
pub const KEY_F6: u32 = 68;
pub const KEY_F7: u32 = 69;
pub const KEY_F8: u32 = 70;
pub const KEY_F9: u32 = 71;
pub const KEY_F10: u32 = 72;
pub const KEY_F11: u32 = 73;
pub const KEY_F12: u32 = 74;

// ─── DEC Private Mode Numbers ───────────────────────────────────────────────

pub const MODE_APPLICATION_CURSOR_KEYS: u16 = 1;
pub const MODE_ORIGIN: u16 = 6;
pub const MODE_WRAPAROUND: u16 = 7;
pub const MODE_X10_MOUSE: u16 = 9;
pub const MODE_CURSOR_BLINK: u16 = 12;
pub const MODE_CURSOR_VISIBLE: u16 = 25;
pub const MODE_ALT_SCREEN_47: u16 = 47;
pub const MODE_MOUSE_NORMAL: u16 = 1000;
pub const MODE_MOUSE_BUTTON: u16 = 1002;
pub const MODE_MOUSE_ANY: u16 = 1003;
pub const MODE_FOCUS_EVENT: u16 = 1004;
pub const MODE_MOUSE_UTF8: u16 = 1005;
pub const MODE_MOUSE_SGR: u16 = 1006;
pub const MODE_MOUSE_ALTERNATE_SCROLL: u16 = 1007;
pub const MODE_ALT_SCREEN_1047: u16 = 1047;
pub const MODE_SAVE_CURSOR_1048: u16 = 1048;
pub const MODE_ALT_SCREEN_1049: u16 = 1049;
pub const MODE_BRACKETED_PASTE: u16 = 2004;
pub const MODE_SYNCHRONIZED_OUTPUT: u16 = 2026;

// ─── Default Palette & Colors ───────────────────────────────────────────────

pub const DEFAULT_FOREGROUND: RgbColor = RgbColor {
    r: 0xff,
    g: 0xff,
    b: 0xff,
};

pub const DEFAULT_BACKGROUND: RgbColor = RgbColor {
    r: 0x00,
    g: 0x00,
    b: 0x00,
};

/// Generates the standard xterm 256-color palette (16 ANSI + 6x6x6 cube + 24 grayscale).
pub fn default_xterm_palette() -> [RgbColor; 256] {
    let mut palette = [RgbColor { r: 0, g: 0, b: 0 }; 256];
    const ANSI_16: [(u8, u8, u8); 16] = [
        (0x00, 0x00, 0x00),
        (0xcd, 0x00, 0x00),
        (0x00, 0xcd, 0x00),
        (0xcd, 0xcd, 0x00),
        (0x00, 0x00, 0xee),
        (0xcd, 0x00, 0xcd),
        (0x00, 0xcd, 0xcd),
        (0xe5, 0xe5, 0xe5),
        (0x7f, 0x7f, 0x7f),
        (0xff, 0x00, 0x00),
        (0x00, 0xff, 0x00),
        (0xff, 0xff, 0x00),
        (0x5c, 0x5c, 0xff),
        (0xff, 0x00, 0xff),
        (0x00, 0xff, 0xff),
        (0xff, 0xff, 0xff),
    ];
    for (idx, (r, g, b)) in ANSI_16.into_iter().enumerate() {
        palette[idx] = RgbColor { r, g, b };
    }
    const CUBE_LEVELS: [u8; 6] = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];
    for (r, &rv) in CUBE_LEVELS.iter().enumerate() {
        for (g, &gv) in CUBE_LEVELS.iter().enumerate() {
            for (b, &bv) in CUBE_LEVELS.iter().enumerate() {
                let idx = 16 + r * 36 + g * 6 + b;
                palette[idx] = RgbColor {
                    r: rv,
                    g: gv,
                    b: bv,
                };
            }
        }
    }
    for i in 0..24 {
        let level = (8 + i * 10) as u8;
        palette[232 + i] = RgbColor {
            r: level,
            g: level,
            b: level,
        };
    }
    palette
}

/// Parses an X11/xterm OSC color specification such as `rgb:rr/gg/bb`,
/// `rgb:rrrr/gggg/bbbb`, `#rrggbb`, or `#rrrrggggbbbb`.
pub fn parse_osc_color(spec: &str) -> Option<RgbColor> {
    let spec = spec.trim();
    if let Some(rest) = spec.strip_prefix("rgb:") {
        let mut parts = rest.split('/');
        let r = parse_scaled_hex_channel(parts.next()?)?;
        let g = parse_scaled_hex_channel(parts.next()?)?;
        let b = parse_scaled_hex_channel(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        return Some(RgbColor { r, g, b });
    }
    if let Some(hex) = spec.strip_prefix('#') {
        match hex.len() {
            6 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                return Some(RgbColor { r, g, b });
            }
            12 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[4..6], 16).ok()?;
                let b = u8::from_str_radix(&hex[8..10], 16).ok()?;
                return Some(RgbColor { r, g, b });
            }
            _ => return None,
        }
    }
    None
}

fn parse_scaled_hex_channel(part: &str) -> Option<u8> {
    if part.is_empty() || part.len() > 4 {
        return None;
    }
    let val = u32::from_str_radix(part, 16).ok()?;
    let scaled = match part.len() {
        1 => val * 0x11,
        2 => val,
        3 => val >> 4,
        4 => val >> 8,
        _ => return None,
    };
    Some(scaled as u8)
}

/// Returns whether a codepoint is a zero-width combining/formatting character that
/// attaches to the preceding cell's grapheme cluster.
pub fn is_zero_width_combining(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x0300..=0x036F   // Combining Diacritical Marks
        | 0x0483..=0x0489 // Cyrillic combining marks
        | 0x0591..=0x05BD
        | 0x05BF
        | 0x05C1..=0x05C2
        | 0x05C4..=0x05C5
        | 0x05C7
        | 0x0610..=0x061A
        | 0x064B..=0x065F
        | 0x0670
        | 0x06D6..=0x06DC
        | 0x06DF..=0x06E4
        | 0x06E7..=0x06E8
        | 0x06EA..=0x06ED
        | 0x1AB0..=0x1AFF // Combining Diacritical Marks Extended
        | 0x1DC0..=0x1DFF // Combining Diacritical Marks Supplement
        | 0x200B..=0x200F // ZWSP, ZWNJ, ZWJ, LRM, RLM
        | 0x202A..=0x202E
        | 0x2060..=0x206F
        | 0x20D0..=0x20FF // Combining Diacritical Marks for Symbols
        | 0xFE00..=0xFE0F // Variation Selectors (including VS16 U+FE0F)
        | 0xFE20..=0xFE2F // Combining Half Marks
        | 0xFEFF          // BOM / ZWNBSP
        | 0x1F3FB..=0x1F3FF // Emoji Fitzpatrick skin-tone modifiers
        | 0xE0100..=0xE01EF // Variation Selectors Supplement
    )
}

/// Computes terminal cell display width (0, 1, or 2) for a Unicode scalar value.
pub fn char_display_width(ch: char) -> usize {
    let cp = ch as u32;
    if cp < 0x20 || (0x7F..0xA0).contains(&cp) {
        return 0;
    }
    if is_zero_width_combining(ch) {
        return 0;
    }
    if is_wide_codepoint(cp) {
        2
    } else {
        1
    }
}

fn is_wide_codepoint(cp: u32) -> bool {
    matches!(
        cp,
        0x1100..=0x115F   // Hangul Jamo init. consonants
        | 0x231A..=0x231B // Watch / Hourglass
        | 0x2329..=0x232A // Angle brackets
        | 0x23E9..=0x23EC
        | 0x23F0
        | 0x23F3
        | 0x25FD..=0x25FE
        | 0x2614..=0x2615
        | 0x2648..=0x2653
        | 0x267F
        | 0x2693
        | 0x26A1          // High Voltage ⚡
        | 0x26AA..=0x26AB
        | 0x26BD..=0x26BE
        | 0x26C4..=0x26C5
        | 0x26CE
        | 0x26D4
        | 0x26EA
        | 0x26F2..=0x26F3
        | 0x26F5
        | 0x26FA
        | 0x26FD
        | 0x2705
        | 0x270A..=0x270B
        | 0x2728
        | 0x274C
        | 0x274E
        | 0x2753..=0x2755
        | 0x2757
        | 0x2795..=0x2797
        | 0x27B0
        | 0x27BF
        | 0x2B1B..=0x2B1C
        | 0x2B50
        | 0x2B55
        | 0x2E80..=0x303E // CJK Radicals .. Ideographic Symbols
        | 0x3041..=0x33FF // Hiragana, Katakana, Bopomofo, Hangul Compat, Kanbun, CJK Compat
        | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
        | 0x4E00..=0xA4CF // CJK Unified Ideographs & Yi
        | 0xA960..=0xA97C // Hangul Jamo Extended-A
        | 0xAC00..=0xD7A3 // Hangul Syllables
        | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        | 0xFE10..=0xFE19 // Vertical forms
        | 0xFE30..=0xFE6F // CJK Compatibility Forms
        | 0xFF01..=0xFF60 // Fullwidth ASCII variants
        | 0xFFE0..=0xFFE6 // Fullwidth symbols
        | 0x1F004
        | 0x1F0CF
        | 0x1F18E
        | 0x1F191..=0x1F19A
        | 0x1F1E6..=0x1F1FF // Regional Indicator Symbols
        | 0x1F200..=0x1F251 // Enclosed Ideographic Supplement
        | 0x1F300..=0x1F64F // Misc Symbols & Pictographs, Emoticons
        | 0x1F680..=0x1F6FF // Transport & Map Symbols
        | 0x1F7E0..=0x1F7EB
        | 0x1F900..=0x1F9FF // Supplemental Symbols & Pictographs
        | 0x1FA70..=0x1FAFF // Symbols & Pictographs Extended-A
        | 0x20000..=0x2FFFD // CJK Unified Ideographs Extension B..F
        | 0x30000..=0x3FFFD // CJK Unified Ideographs Extension G..
    )
}
