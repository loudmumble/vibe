//! In-house pure-Rust VT100/xterm/Kitty terminal emulator engine for `vibe-mux`.
//!
//! Replaces the external `libghostty-vt` C/Zig dependency with a self-contained
//! implementation covering VT500 parsing, primary/alternate screen buffers,
//! bounded scrollback & soft-wrap reflow, SGR truecolor/palette attributes,
//! OSC 8 hyperlinks, OSC 4/10/11/12 color themes & queries, Kitty keyboard
//! protocol encoding, X10/UTF-8/SGR mouse encoding, and Kitty graphics passthrough.

mod grid;
mod input;
mod kitty;
mod parser;
mod types;

use std::collections::HashSet;

pub use grid::{RenderState, RowCellIter, RowCells, RowIter, RowIterator};
pub use input::{encode_focus, KeyEncoder, KeyEvent, MouseEncoder, MouseEvent};
pub use types::{
    ActiveScreen, CellColor, CellStyle, CellWide, CursorViewport, CursorVisualStyle, Dirty, Error,
    FocusEvent, KeyAction, KittyImageDescriptor, KittyImageFormat, KittyImagePlacement,
    KittyPlacementRenderInfo, MouseAction, MouseButton, RenderColors, RgbColor, TerminalScrollbar,
    KEY_A, KEY_B, KEY_BACKQUOTE, KEY_BACKSLASH, KEY_BACKSPACE, KEY_BRACKET_LEFT, KEY_BRACKET_RIGHT,
    KEY_C, KEY_COMMA, KEY_D, KEY_DELETE, KEY_DIGIT_0, KEY_DIGIT_1, KEY_DIGIT_2, KEY_DIGIT_3,
    KEY_DIGIT_4, KEY_DIGIT_5, KEY_DIGIT_6, KEY_DIGIT_7, KEY_DIGIT_8, KEY_DIGIT_9, KEY_DOWN, KEY_E,
    KEY_END, KEY_ENTER, KEY_EQUAL, KEY_ESCAPE, KEY_F, KEY_F1, KEY_F10, KEY_F11, KEY_F12, KEY_F2,
    KEY_F3, KEY_F4, KEY_F5, KEY_F6, KEY_F7, KEY_F8, KEY_F9, KEY_G, KEY_H, KEY_HOME, KEY_I,
    KEY_INSERT, KEY_J, KEY_K, KEY_L, KEY_LEFT, KEY_M, KEY_MINUS, KEY_N, KEY_O, KEY_P,
    KEY_PAGE_DOWN, KEY_PAGE_UP, KEY_PERIOD, KEY_Q, KEY_QUOTE, KEY_R, KEY_RIGHT, KEY_S,
    KEY_SEMICOLON, KEY_SLASH, KEY_SPACE, KEY_T, KEY_TAB, KEY_U, KEY_UNIDENTIFIED, KEY_UP, KEY_V,
    KEY_W, KEY_X, KEY_Y, KEY_Z, MODE_APPLICATION_CURSOR_KEYS, MODE_BRACKETED_PASTE,
    MODE_FOCUS_EVENT, MODE_MOUSE_ALTERNATE_SCROLL, MODE_MOUSE_SGR, MODE_MOUSE_UTF8,
    MODE_SYNCHRONIZED_OUTPUT, MOD_ALT, MOD_CTRL, MOD_SHIFT, MOD_SUPER, MOUSE_ACTION_MOTION,
    MOUSE_ACTION_PRESS, MOUSE_ACTION_RELEASE, MOUSE_BUTTON_LEFT, MOUSE_BUTTON_MIDDLE,
    MOUSE_BUTTON_RIGHT, MOUSE_BUTTON_WHEEL_DOWN, MOUSE_BUTTON_WHEEL_LEFT, MOUSE_BUTTON_WHEEL_RIGHT,
    MOUSE_BUTTON_WHEEL_UP,
};

use grid::{HyperlinkTable, ScreenBuffer};
use kitty::{KittyGraphicsStore, KITTY_GRAPHICS_DEFAULT_STORAGE_LIMIT};
use parser::{CsiParam, VtHandler, VtParser};
use types::{
    default_xterm_palette, parse_osc_color, DEFAULT_BACKGROUND, DEFAULT_FOREGROUND,
    MODE_ALT_SCREEN_1047, MODE_ALT_SCREEN_1049, MODE_ALT_SCREEN_47, MODE_CURSOR_BLINK,
    MODE_CURSOR_VISIBLE, MODE_MOUSE_ANY, MODE_MOUSE_BUTTON, MODE_MOUSE_NORMAL, MODE_ORIGIN,
    MODE_SAVE_CURSOR_1048, MODE_WRAPAROUND, MODE_X10_MOUSE,
};

type WritePtyCallback = Box<dyn FnMut(&[u8]) + Send + 'static>;

const KITTY_KEYBOARD_MAX_STACK: usize = 16;

/// Complete in-house VT terminal emulator instance.
pub struct Terminal {
    parser: VtParser,
    state: TerminalState,
}

struct TerminalState {
    primary: ScreenBuffer,
    alternate: ScreenBuffer,
    active_screen: ActiveScreen,
    hyperlinks: HyperlinkTable,
    kitty_primary: KittyGraphicsStore,
    kitty_alternate: KittyGraphicsStore,
    dec_modes: HashSet<u16>,
    cursor_style: CursorVisualStyle,
    cursor_blinking: bool,
    kitty_kb_primary: Vec<u8>,
    kitty_kb_alternate: Vec<u8>,
    default_fg: RgbColor,
    default_bg: RgbColor,
    cursor_color: Option<RgbColor>,
    palette: [RgbColor; 256],
    cell_width_px: u32,
    cell_height_px: u32,
    title: String,
    cwd: String,
    g0_line_drawing: bool,
    last_printed_char: Option<char>,
    write_pty: Option<WritePtyCallback>,
}

impl Terminal {
    pub fn new(cols: u16, rows: u16, max_scrollback: usize) -> Result<Self, Error> {
        if cols == 0 || rows == 0 {
            return Err(Error::InvalidValue);
        }
        let mut dec_modes = HashSet::new();
        dec_modes.insert(MODE_WRAPAROUND);
        dec_modes.insert(MODE_CURSOR_VISIBLE);

        Ok(Self {
            parser: VtParser::default(),
            state: TerminalState {
                primary: ScreenBuffer::new(cols, rows, max_scrollback),
                alternate: ScreenBuffer::new(cols, rows, 0),
                active_screen: ActiveScreen::Primary,
                hyperlinks: HyperlinkTable::default(),
                kitty_primary: KittyGraphicsStore::default(),
                kitty_alternate: KittyGraphicsStore::default(),
                dec_modes,
                cursor_style: CursorVisualStyle::Block,
                cursor_blinking: false,
                kitty_kb_primary: Vec::new(),
                kitty_kb_alternate: Vec::new(),
                default_fg: DEFAULT_FOREGROUND,
                default_bg: DEFAULT_BACKGROUND,
                cursor_color: None,
                palette: default_xterm_palette(),
                cell_width_px: 8,
                cell_height_px: 16,
                title: String::new(),
                cwd: String::new(),
                g0_line_drawing: false,
                last_printed_char: None,
                write_pty: None,
            },
        })
    }

    pub fn write(&mut self, bytes: &[u8]) {
        self.parser.advance(bytes, &mut self.state);
    }

    pub fn resize(
        &mut self,
        cols: u16,
        rows: u16,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> Result<(), Error> {
        if cols == 0 || rows == 0 {
            return Err(Error::InvalidValue);
        }
        if cell_width_px > 0 {
            self.state.cell_width_px = cell_width_px;
        }
        if cell_height_px > 0 {
            self.state.cell_height_px = cell_height_px;
        }
        self.state.primary.resize(cols, rows, true);
        self.state.alternate.resize(cols, rows, false);
        Ok(())
    }

    pub fn enable_kitty_graphics(&mut self) -> Result<(), Error> {
        self.state
            .kitty_primary
            .enable(KITTY_GRAPHICS_DEFAULT_STORAGE_LIMIT);
        self.state
            .kitty_alternate
            .enable(KITTY_GRAPHICS_DEFAULT_STORAGE_LIMIT);
        Ok(())
    }

    pub fn set_write_pty_callback<F>(&mut self, callback: F) -> Result<(), Error>
    where
        F: FnMut(&[u8]) + Send + 'static,
    {
        self.state.write_pty = Some(Box::new(callback));
        Ok(())
    }

    pub fn mode_get(&self, mode: u16) -> Result<bool, Error> {
        Ok(self.state.mode_get(mode))
    }

    pub fn mode_set(&mut self, mode: u16, value: bool) -> Result<(), Error> {
        self.state.set_dec_mode(mode, value);
        Ok(())
    }

    pub fn kitty_keyboard_flags(&self) -> Result<u8, Error> {
        let stack = match self.state.active_screen {
            ActiveScreen::Primary => &self.state.kitty_kb_primary,
            ActiveScreen::Alternate => &self.state.kitty_kb_alternate,
        };
        Ok(stack.last().copied().unwrap_or(0))
    }

    pub fn mouse_tracking_enabled(&self) -> Result<bool, Error> {
        Ok(self.state.mode_get(MODE_X10_MOUSE)
            || self.state.mode_get(MODE_MOUSE_NORMAL)
            || self.state.mode_get(MODE_MOUSE_BUTTON)
            || self.state.mode_get(MODE_MOUSE_ANY))
    }

    pub fn active_screen(&self) -> Result<ActiveScreen, Error> {
        Ok(self.state.active_screen)
    }

    pub fn total_rows(&self) -> Result<usize, Error> {
        Ok(self.active_buffer().total_rows())
    }

    pub fn scrollback_rows(&self) -> Result<usize, Error> {
        Ok(self.active_buffer().scrollback_rows())
    }

    pub fn scrollbar(&self) -> Result<TerminalScrollbar, Error> {
        Ok(self.active_buffer().scrollbar())
    }

    pub fn screen_graphemes(&self, x: u16, y: u32) -> Result<Vec<u32>, Error> {
        let row = self
            .active_buffer()
            .screen_row(y as usize)
            .ok_or(Error::OutOfBounds)?;
        let cell = row.cells.get(x as usize).ok_or(Error::OutOfBounds)?;
        Ok(cell.graphemes())
    }

    pub fn viewport_hyperlink_uri(&self, x: u16, y: u32) -> Result<Option<String>, Error> {
        let row = self
            .active_buffer()
            .viewport_row(y as usize)
            .ok_or(Error::OutOfBounds)?;
        let cell = row.cells.get(x as usize).ok_or(Error::OutOfBounds)?;
        Ok(self
            .state
            .hyperlinks
            .get(cell.hyperlink_id)
            .map(ToString::to_string))
    }

    pub fn read_text_viewport(
        &self,
        start: (u16, u32),
        end: (u16, u32),
        rectangle: bool,
    ) -> Result<String, Error> {
        self.active_buffer()
            .format_selection(start, end, true, rectangle, false, true)
    }

    pub fn read_ansi_viewport(
        &self,
        start: (u16, u32),
        end: (u16, u32),
        rectangle: bool,
    ) -> Result<String, Error> {
        self.active_buffer()
            .format_selection(start, end, true, rectangle, true, false)
    }

    pub fn read_text_screen(
        &self,
        start: (u16, u32),
        end: (u16, u32),
        rectangle: bool,
    ) -> Result<String, Error> {
        self.active_buffer()
            .format_selection(start, end, false, rectangle, false, true)
    }

    pub fn read_ansi_screen(
        &self,
        start: (u16, u32),
        end: (u16, u32),
        rectangle: bool,
        unwrap: bool,
    ) -> Result<String, Error> {
        self.active_buffer()
            .format_selection(start, end, false, rectangle, true, unwrap)
    }

    pub fn scroll_viewport_bottom(&mut self) {
        self.active_buffer_mut().scroll_viewport_bottom();
    }

    pub fn scroll_viewport_delta(&mut self, delta: isize) {
        self.active_buffer_mut().scroll_viewport_delta(delta);
    }

    pub fn cols(&self) -> Result<u16, Error> {
        Ok(self.active_buffer().cols)
    }

    pub fn rows(&self) -> Result<u16, Error> {
        Ok(self.active_buffer().rows)
    }

    pub fn kitty_image_placements(&self) -> Result<Vec<KittyImagePlacement>, Error> {
        self.kitty_image_placements_with_data_filter(|_| true)
    }

    pub fn kitty_image_placements_with_data_filter<F>(
        &self,
        needs_data: F,
    ) -> Result<Vec<KittyImagePlacement>, Error>
    where
        F: FnMut(KittyImageDescriptor) -> bool,
    {
        let (buf, kitty) = match self.state.active_screen {
            ActiveScreen::Primary => (&self.state.primary, &self.state.kitty_primary),
            ActiveScreen::Alternate => (&self.state.alternate, &self.state.kitty_alternate),
        };
        if !kitty.is_enabled() {
            return Ok(Vec::new());
        }
        Ok(kitty.visible_placements(
            buf.viewport_top_abs_line(),
            buf.cols,
            buf.rows,
            self.state.cell_width_px,
            self.state.cell_height_px,
            needs_data,
        ))
    }

    // ─── Internal Accessors for RenderState ─────────────────────────────────

    pub(crate) fn active_buffer(&self) -> &ScreenBuffer {
        match self.state.active_screen {
            ActiveScreen::Primary => &self.state.primary,
            ActiveScreen::Alternate => &self.state.alternate,
        }
    }

    fn active_buffer_mut(&mut self) -> &mut ScreenBuffer {
        match self.state.active_screen {
            ActiveScreen::Primary => &mut self.state.primary,
            ActiveScreen::Alternate => &mut self.state.alternate,
        }
    }

    pub(crate) fn is_alternate_screen(&self) -> bool {
        self.state.active_screen == ActiveScreen::Alternate
    }

    pub(crate) fn cursor_visible(&self) -> bool {
        self.state.mode_get(MODE_CURSOR_VISIBLE)
    }

    pub(crate) fn cursor_blinking(&self) -> bool {
        self.state.cursor_blinking
    }

    pub(crate) fn cursor_visual_style(&self) -> CursorVisualStyle {
        self.state.cursor_style
    }

    pub(crate) fn render_colors(&self) -> RenderColors {
        RenderColors {
            background: self.state.default_bg,
            foreground: self.state.default_fg,
            cursor: self.state.cursor_color,
            palette: self.state.palette,
        }
    }
}

impl TerminalState {
    fn buf(&self) -> &ScreenBuffer {
        match self.active_screen {
            ActiveScreen::Primary => &self.primary,
            ActiveScreen::Alternate => &self.alternate,
        }
    }

    fn buf_mut(&mut self) -> &mut ScreenBuffer {
        match self.active_screen {
            ActiveScreen::Primary => &mut self.primary,
            ActiveScreen::Alternate => &mut self.alternate,
        }
    }

    fn kitty_kb_mut(&mut self) -> &mut Vec<u8> {
        match self.active_screen {
            ActiveScreen::Primary => &mut self.kitty_kb_primary,
            ActiveScreen::Alternate => &mut self.kitty_kb_alternate,
        }
    }

    fn send_pty(&mut self, bytes: &[u8]) {
        if let Some(cb) = self.write_pty.as_mut() {
            cb(bytes);
        }
    }

    fn mode_get(&self, mode: u16) -> bool {
        match mode {
            MODE_ALT_SCREEN_47 | MODE_ALT_SCREEN_1047 | MODE_ALT_SCREEN_1049 => {
                self.active_screen == ActiveScreen::Alternate
            }
            MODE_CURSOR_BLINK => self.cursor_blinking,
            _ => self.dec_modes.contains(&mode),
        }
    }

    fn set_dec_mode(&mut self, mode: u16, enabled: bool) {
        match mode {
            MODE_ORIGIN => {
                if enabled {
                    self.dec_modes.insert(MODE_ORIGIN);
                } else {
                    self.dec_modes.remove(&MODE_ORIGIN);
                }
                let origin = enabled;
                self.buf_mut().set_cursor_pos(1, 1, origin);
            }
            MODE_CURSOR_BLINK => {
                self.cursor_blinking = enabled;
                if enabled {
                    self.dec_modes.insert(MODE_CURSOR_BLINK);
                } else {
                    self.dec_modes.remove(&MODE_CURSOR_BLINK);
                }
                self.buf_mut().mark_dirty();
            }
            MODE_X10_MOUSE | MODE_MOUSE_NORMAL | MODE_MOUSE_BUTTON | MODE_MOUSE_ANY => {
                if enabled {
                    self.dec_modes.remove(&MODE_X10_MOUSE);
                    self.dec_modes.remove(&MODE_MOUSE_NORMAL);
                    self.dec_modes.remove(&MODE_MOUSE_BUTTON);
                    self.dec_modes.remove(&MODE_MOUSE_ANY);
                    self.dec_modes.insert(mode);
                } else {
                    self.dec_modes.remove(&mode);
                }
            }
            MODE_SAVE_CURSOR_1048 => {
                let origin = self.mode_get(MODE_ORIGIN);
                if enabled {
                    self.buf_mut().save_cursor(origin);
                } else if let Some(restored_origin) = self.buf_mut().restore_cursor() {
                    if restored_origin {
                        self.dec_modes.insert(MODE_ORIGIN);
                    } else {
                        self.dec_modes.remove(&MODE_ORIGIN);
                    }
                }
            }
            MODE_ALT_SCREEN_47 | MODE_ALT_SCREEN_1047 => {
                if enabled {
                    if self.active_screen != ActiveScreen::Alternate {
                        self.alternate.clear_all();
                        self.active_screen = ActiveScreen::Alternate;
                        self.alternate.mark_full_dirty();
                    }
                } else if self.active_screen != ActiveScreen::Primary {
                    if mode == MODE_ALT_SCREEN_1047 {
                        self.alternate.clear_all();
                        self.kitty_alternate.clear();
                    }
                    self.active_screen = ActiveScreen::Primary;
                    self.primary.mark_full_dirty();
                }
            }
            MODE_ALT_SCREEN_1049 => {
                if enabled {
                    let origin = self.mode_get(MODE_ORIGIN);
                    self.primary.save_cursor(origin);
                    self.alternate.clear_all();
                    self.kitty_alternate.clear();
                    self.active_screen = ActiveScreen::Alternate;
                    self.alternate.mark_full_dirty();
                } else if self.active_screen != ActiveScreen::Primary {
                    self.alternate.clear_all();
                    self.kitty_alternate.clear();
                    self.active_screen = ActiveScreen::Primary;
                    if let Some(restored_origin) = self.primary.restore_cursor() {
                        if restored_origin {
                            self.dec_modes.insert(MODE_ORIGIN);
                        } else {
                            self.dec_modes.remove(&MODE_ORIGIN);
                        }
                    }
                    self.primary.mark_full_dirty();
                }
            }
            _ => {
                if enabled {
                    self.dec_modes.insert(mode);
                } else {
                    self.dec_modes.remove(&mode);
                }
                self.buf_mut().mark_dirty();
            }
        }
    }

    fn full_reset(&mut self) {
        self.primary.clear_all();
        self.alternate.clear_all();
        self.active_screen = ActiveScreen::Primary;
        self.hyperlinks.clear();
        self.kitty_primary.clear();
        self.kitty_alternate.clear();
        self.dec_modes.clear();
        self.dec_modes.insert(MODE_WRAPAROUND);
        self.dec_modes.insert(MODE_CURSOR_VISIBLE);
        self.cursor_style = CursorVisualStyle::Block;
        self.cursor_blinking = false;
        self.kitty_kb_primary.clear();
        self.kitty_kb_alternate.clear();
        self.default_fg = DEFAULT_FOREGROUND;
        self.default_bg = DEFAULT_BACKGROUND;
        self.cursor_color = None;
        self.palette = default_xterm_palette();
        self.g0_line_drawing = false;
        self.last_printed_char = None;
    }

    fn apply_sgr(&mut self, params: &[CsiParam]) {
        if params.is_empty() {
            self.buf_mut().style = CellStyle::default();
            return;
        }
        let mut i = 0;
        while i < params.len() {
            let p = &params[i];
            let code = p.val_or(0);
            match code {
                0 => self.buf_mut().style = CellStyle::default(),
                1 => self.buf_mut().style.bold = true,
                2 => self.buf_mut().style.faint = true,
                3 => self.buf_mut().style.italic = true,
                4 => {
                    let sub = p.subparams.first().copied().flatten().unwrap_or(1);
                    self.buf_mut().style.underlined = sub != 0;
                }
                5 | 6 => self.buf_mut().style.blink = true,
                7 => self.buf_mut().style.inverse = true,
                8 => self.buf_mut().style.invisible = true,
                9 => self.buf_mut().style.strikethrough = true,
                21 => self.buf_mut().style.underlined = true,
                22 => {
                    let s = &mut self.buf_mut().style;
                    s.bold = false;
                    s.faint = false;
                }
                23 => self.buf_mut().style.italic = false,
                24 => self.buf_mut().style.underlined = false,
                25 => self.buf_mut().style.blink = false,
                27 => self.buf_mut().style.inverse = false,
                28 => self.buf_mut().style.invisible = false,
                29 => self.buf_mut().style.strikethrough = false,
                30..=37 => {
                    self.buf_mut().style.fg_color = Some(CellColor::Palette((code - 30) as u8));
                }
                38 => {
                    if let Some((color, consumed)) = parse_extended_sgr_color(params, i) {
                        self.buf_mut().style.fg_color = Some(color);
                        i += consumed;
                    }
                }
                39 => self.buf_mut().style.fg_color = None,
                40..=47 => {
                    self.buf_mut().style.bg_color = Some(CellColor::Palette((code - 40) as u8));
                }
                48 => {
                    if let Some((color, consumed)) = parse_extended_sgr_color(params, i) {
                        self.buf_mut().style.bg_color = Some(color);
                        i += consumed;
                    }
                }
                49 => self.buf_mut().style.bg_color = None,
                53 => self.buf_mut().style.overline = true,
                55 => self.buf_mut().style.overline = false,
                58 => {
                    if let Some((color, consumed)) = parse_extended_sgr_color(params, i) {
                        self.buf_mut().style.underline_color = Some(color);
                        i += consumed;
                    }
                }
                59 => self.buf_mut().style.underline_color = None,
                90..=97 => {
                    self.buf_mut().style.fg_color = Some(CellColor::Palette((code - 90 + 8) as u8));
                }
                100..=107 => {
                    self.buf_mut().style.bg_color =
                        Some(CellColor::Palette((code - 100 + 8) as u8));
                }
                _ => {}
            }
            i += 1;
        }
    }
}

fn parse_extended_sgr_color(params: &[CsiParam], idx: usize) -> Option<(CellColor, usize)> {
    let p = &params[idx];
    // Colon subparameter syntax: `38:5:idx`, `38:2:cs:r:g:b`, or `38:2:r:g:b`.
    if !p.subparams.is_empty() {
        let mode = p.subparams[0].unwrap_or(0);
        match mode {
            5 => {
                let pal = p.subparams.get(1)?.unwrap_or(0).min(255) as u8;
                return Some((CellColor::Palette(pal), 0));
            }
            2 => {
                let (r, g, b) = if p.subparams.len() >= 5 {
                    (
                        p.subparams[2].unwrap_or(0).min(255) as u8,
                        p.subparams[3].unwrap_or(0).min(255) as u8,
                        p.subparams[4].unwrap_or(0).min(255) as u8,
                    )
                } else if p.subparams.len() >= 4 {
                    (
                        p.subparams[1].unwrap_or(0).min(255) as u8,
                        p.subparams[2].unwrap_or(0).min(255) as u8,
                        p.subparams[3].unwrap_or(0).min(255) as u8,
                    )
                } else {
                    return None;
                };
                return Some((CellColor::Rgb(RgbColor { r, g, b }), 0));
            }
            _ => return None,
        }
    }

    // Semicolon parameter syntax: `38;5;idx` or `38;2;r;g;b`.
    let mode = params.get(idx + 1)?.val_or(0);
    match mode {
        5 => {
            let pal = params.get(idx + 2)?.val_or(0).min(255) as u8;
            Some((CellColor::Palette(pal), 2))
        }
        2 => {
            let r = params.get(idx + 2)?.val_or(0).min(255) as u8;
            let g = params.get(idx + 3)?.val_or(0).min(255) as u8;
            let b = params.get(idx + 4)?.val_or(0).min(255) as u8;
            Some((CellColor::Rgb(RgbColor { r, g, b }), 4))
        }
        _ => None,
    }
}

fn map_dec_line_drawing(ch: char) -> char {
    match ch {
        '`' => '◆',
        'a' => '▒',
        'f' => '°',
        'g' => '±',
        'j' => '┘',
        'k' => '┐',
        'l' => '┌',
        'm' => '└',
        'n' => '┼',
        'o' => '⎺',
        'p' => '⎻',
        'q' => '─',
        'r' => '⎼',
        's' => '⎽',
        't' => '├',
        'u' => '┤',
        'v' => '┴',
        'w' => '┬',
        'x' => '│',
        'y' => '≤',
        'z' => '≥',
        '{' => 'π',
        '|' => '≠',
        '}' => '£',
        '~' => '·',
        _ => ch,
    }
}

impl VtHandler for TerminalState {
    fn print(&mut self, ch: char) {
        let ch = if self.g0_line_drawing {
            map_dec_line_drawing(ch)
        } else {
            ch
        };
        let wrap = self.mode_get(MODE_WRAPAROUND);
        self.buf_mut().put_char(ch, wrap);
        self.last_printed_char = Some(ch);
        let oldest = self.primary.oldest_abs_line();
        self.kitty_primary.prune_before_line(oldest);
    }

    fn execute(&mut self, byte: u8) {
        match byte {
            0x08 => self.buf_mut().backspace(),
            0x09 => self.buf_mut().tab(),
            0x0A | 0x0B | 0x0C => {
                self.buf_mut().line_feed();
                let oldest = self.primary.oldest_abs_line();
                self.kitty_primary.prune_before_line(oldest);
            }
            0x0D => self.buf_mut().carriage_return(),
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, intermediate: Option<u8>, final_byte: u8) {
        match (intermediate, final_byte) {
            (None, b'7') => {
                let origin = self.mode_get(MODE_ORIGIN);
                self.buf_mut().save_cursor(origin);
            }
            (None, b'8') => {
                if let Some(origin) = self.buf_mut().restore_cursor() {
                    if origin {
                        self.dec_modes.insert(MODE_ORIGIN);
                    } else {
                        self.dec_modes.remove(&MODE_ORIGIN);
                    }
                }
            }
            (None, b'D') => self.buf_mut().line_feed(),
            (None, b'E') => {
                self.buf_mut().carriage_return();
                self.buf_mut().line_feed();
            }
            (None, b'M') => self.buf_mut().reverse_index(),
            (None, b'c') => self.full_reset(),
            (Some(b'('), b'0') => self.g0_line_drawing = true,
            (Some(b'('), b'B') => self.g0_line_drawing = false,
            _ => {}
        }
    }

    fn csi_dispatch(
        &mut self,
        private_prefix: Option<u8>,
        params: &[CsiParam],
        intermediate: Option<u8>,
        final_byte: u8,
    ) {
        let p0 = |default: u32| params.first().map_or(default, |p| p.val_or(default));
        let p0_nz = |default: u32| {
            params
                .first()
                .map_or(default, |p| p.val_nonzero_or(default))
        };
        let p1_nz = |default: u32| params.get(1).map_or(default, |p| p.val_nonzero_or(default));

        // Kitty keyboard protocol sequences (`CSI > / < / ? / = ... u`)
        if final_byte == b'u' && intermediate.is_none() {
            match private_prefix {
                Some(b'>') => {
                    let flags = p0(0).min(u8::MAX as u32) as u8;
                    let stack = self.kitty_kb_mut();
                    if stack.len() >= KITTY_KEYBOARD_MAX_STACK {
                        stack.remove(0);
                    }
                    stack.push(flags);
                    return;
                }
                Some(b'<') => {
                    let count = p0_nz(1) as usize;
                    let stack = self.kitty_kb_mut();
                    let new_len = stack.len().saturating_sub(count);
                    stack.truncate(new_len);
                    return;
                }
                Some(b'?') => {
                    let stack = match self.active_screen {
                        ActiveScreen::Primary => &self.kitty_kb_primary,
                        ActiveScreen::Alternate => &self.kitty_kb_alternate,
                    };
                    let flags = stack.last().copied().unwrap_or(0);
                    let resp = format!("\x1b[?{flags}u");
                    self.send_pty(resp.as_bytes());
                    return;
                }
                Some(b'=') => {
                    let flags = p0(0).min(u8::MAX as u32) as u8;
                    let mode = params.get(1).map_or(1, |p| p.val_nonzero_or(1));
                    let stack = self.kitty_kb_mut();
                    if stack.is_empty() {
                        stack.push(0);
                    }
                    if let Some(top) = stack.last_mut() {
                        match mode {
                            1 => *top = flags,
                            2 => *top |= flags,
                            3 => *top &= !flags,
                            _ => {}
                        }
                    }
                    return;
                }
                None => {
                    // SCORC restore cursor
                    if let Some(origin) = self.buf_mut().restore_cursor() {
                        if origin {
                            self.dec_modes.insert(MODE_ORIGIN);
                        } else {
                            self.dec_modes.remove(&MODE_ORIGIN);
                        }
                    }
                    return;
                }
                _ => return,
            }
        }

        // DECSCUSR cursor shape (`CSI Ps SP q`)
        if intermediate == Some(b' ') && final_byte == b'q' && private_prefix.is_none() {
            match p0(0) {
                0 | 1 => {
                    self.cursor_style = CursorVisualStyle::Block;
                    self.cursor_blinking = true;
                }
                2 => {
                    self.cursor_style = CursorVisualStyle::Block;
                    self.cursor_blinking = false;
                }
                3 => {
                    self.cursor_style = CursorVisualStyle::Underline;
                    self.cursor_blinking = true;
                }
                4 => {
                    self.cursor_style = CursorVisualStyle::Underline;
                    self.cursor_blinking = false;
                }
                5 => {
                    self.cursor_style = CursorVisualStyle::Bar;
                    self.cursor_blinking = true;
                }
                6 => {
                    self.cursor_style = CursorVisualStyle::Bar;
                    self.cursor_blinking = false;
                }
                _ => {}
            }
            self.buf_mut().mark_dirty();
            return;
        }

        // DECRQM private mode report (`CSI ? Ps $ p`)
        if private_prefix == Some(b'?') && intermediate == Some(b'$') && final_byte == b'p' {
            let mode = p0(0) as u16;
            let status = if self.mode_get(mode) { 1 } else { 2 };
            let resp = format!("\x1b[?{mode};{status}$y");
            self.send_pty(resp.as_bytes());
            return;
        }

        // DEC private modes (`CSI ? ... h / l`)
        if private_prefix == Some(b'?') && intermediate.is_none() {
            match final_byte {
                b'h' => {
                    for p in params {
                        if let Some(m) = p.value {
                            self.set_dec_mode(m as u16, true);
                        }
                    }
                }
                b'l' => {
                    for p in params {
                        if let Some(m) = p.value {
                            self.set_dec_mode(m as u16, false);
                        }
                    }
                }
                b'J' => {
                    // Selective erase display (treat like ED)
                    self.buf_mut().erase_in_display(p0(0) as u16);
                }
                b'K' => {
                    self.buf_mut().erase_in_line(p0(0) as u16);
                }
                _ => {}
            }
            return;
        }

        // Secondary DA (`CSI > c`) and XTVERSION (`CSI > q`)
        if private_prefix == Some(b'>') && intermediate.is_none() {
            match final_byte {
                b'c' => self.send_pty(b"\x1b[>1;10;0c"),
                b'q' => self.send_pty(b"\x1bP>|vibe-vt 0.1.0\x1b\\"),
                _ => {}
            }
            return;
        }

        if private_prefix.is_some() || intermediate.is_some() {
            return;
        }

        let origin = self.mode_get(MODE_ORIGIN);
        match final_byte {
            b'A' => {
                let n = p0_nz(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                let top = if buf.cursor_y >= buf.scroll_top {
                    buf.scroll_top
                } else {
                    0
                };
                buf.cursor_y = buf.cursor_y.saturating_sub(n).max(top);
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'B' | b'e' => {
                let n = p0_nz(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                let bottom = if buf.cursor_y <= buf.scroll_bottom {
                    buf.scroll_bottom
                } else {
                    buf.rows.saturating_sub(1)
                };
                buf.cursor_y = buf.cursor_y.saturating_add(n).min(bottom);
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'C' | b'a' => {
                let n = p0_nz(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                buf.cursor_x = buf
                    .cursor_x
                    .saturating_add(n)
                    .min(buf.cols.saturating_sub(1));
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'D' => {
                let n = p0_nz(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                buf.cursor_x = buf.cursor_x.saturating_sub(n);
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'E' => {
                let n = p0_nz(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                buf.cursor_y = buf
                    .cursor_y
                    .saturating_add(n)
                    .min(buf.rows.saturating_sub(1));
                buf.cursor_x = 0;
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'F' => {
                let n = p0_nz(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                buf.cursor_y = buf.cursor_y.saturating_sub(n);
                buf.cursor_x = 0;
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'G' | b'`' => {
                let col = p0_nz(1).saturating_sub(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                buf.cursor_x = col.min(buf.cols.saturating_sub(1));
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'd' => {
                let row = p0_nz(1).saturating_sub(1).min(u16::MAX as u32) as u16;
                let buf = self.buf_mut();
                buf.cursor_y = row.min(buf.rows.saturating_sub(1));
                buf.pending_wrap = false;
                buf.mark_dirty();
            }
            b'H' | b'f' => {
                let row = p0_nz(1).min(u16::MAX as u32) as u16;
                let col = p1_nz(1).min(u16::MAX as u32) as u16;
                self.buf_mut().set_cursor_pos(row, col, origin);
            }
            b'J' => {
                self.buf_mut().erase_in_display(p0(0) as u16);
            }
            b'K' => {
                self.buf_mut().erase_in_line(p0(0) as u16);
            }
            b'X' => {
                self.buf_mut().erase_chars(p0_nz(1) as usize);
            }
            b'@' => {
                self.buf_mut().insert_chars(p0_nz(1) as usize);
            }
            b'P' => {
                self.buf_mut().delete_chars(p0_nz(1) as usize);
            }
            b'L' => {
                self.buf_mut().insert_lines(p0_nz(1) as usize);
            }
            b'M' => {
                self.buf_mut().delete_lines(p0_nz(1) as usize);
            }
            b'S' => {
                self.buf_mut().scroll_up_region(p0_nz(1) as usize);
                let oldest = self.primary.oldest_abs_line();
                self.kitty_primary.prune_before_line(oldest);
            }
            b'T' => {
                self.buf_mut().scroll_down_region(p0_nz(1) as usize);
            }
            b'r' => {
                let top = p0(1).min(u16::MAX as u32) as u16;
                let bottom = params
                    .get(1)
                    .map_or(0, |p| p.val_or(0))
                    .min(u16::MAX as u32) as u16;
                self.buf_mut().set_scroll_region(top, bottom, origin);
            }
            b'm' => {
                self.apply_sgr(params);
            }
            b's' => {
                self.buf_mut().save_cursor(origin);
            }
            b'b' => {
                if let Some(ch) = self.last_printed_char {
                    let count = p0_nz(1).min(4096);
                    let wrap = self.mode_get(MODE_WRAPAROUND);
                    for _ in 0..count {
                        self.buf_mut().put_char(ch, wrap);
                    }
                }
            }
            b'n' => match p0(0) {
                5 => self.send_pty(b"\x1b[0n"),
                6 => {
                    let buf = self.buf();
                    let row = buf.cursor_y + 1;
                    let col = buf.cursor_x + 1;
                    let resp = format!("\x1b[{row};{col}R");
                    self.send_pty(resp.as_bytes());
                }
                _ => {}
            },
            b'c' => {
                if p0(0) == 0 {
                    self.send_pty(b"\x1b[?62;22c");
                }
            }
            _ => {}
        }
    }

    fn osc_dispatch(&mut self, body: &[u8]) {
        let Ok(text) = std::str::from_utf8(body) else {
            return;
        };
        let (cmd, rest) = match text.split_once(';') {
            Some((c, r)) => (c, r),
            None => (text, ""),
        };

        match cmd {
            "0" | "1" | "2" => {
                self.title.clear();
                self.title.push_str(rest);
            }
            "7" => {
                self.cwd.clear();
                self.cwd.push_str(rest);
            }
            "8" => {
                // OSC 8 ; params ; uri
                let uri = match rest.split_once(';') {
                    Some((_params, u)) => u,
                    None => "",
                };
                let id = self.hyperlinks.intern(uri);
                self.buf_mut().current_hyperlink_id = id;
            }
            "4" => {
                let mut parts = rest.split(';');
                while let (Some(idx_str), Some(spec)) = (parts.next(), parts.next()) {
                    let Ok(idx) = idx_str.parse::<usize>() else {
                        continue;
                    };
                    if idx >= 256 {
                        continue;
                    }
                    if spec == "?" {
                        let c = self.palette[idx];
                        let resp = format!(
                            "\x1b]4;{idx};rgb:{:02x}{:02x}/{:02x}{:02x}/{:02x}{:02x}\x1b\\",
                            c.r, c.r, c.g, c.g, c.b, c.b
                        );
                        self.send_pty(resp.as_bytes());
                    } else if let Some(rgb) = parse_osc_color(spec) {
                        self.palette[idx] = rgb;
                        self.buf_mut().mark_full_dirty();
                    }
                }
            }
            "104" => {
                let defaults = default_xterm_palette();
                if rest.is_empty() {
                    self.palette = defaults;
                } else {
                    for part in rest.split(';') {
                        if let Ok(idx) = part.parse::<usize>() {
                            if idx < 256 {
                                self.palette[idx] = defaults[idx];
                            }
                        }
                    }
                }
                self.buf_mut().mark_full_dirty();
            }
            "10" => {
                if rest == "?" {
                    let c = self.default_fg;
                    let resp = format!(
                        "\x1b]10;rgb:{:02x}{:02x}/{:02x}{:02x}/{:02x}{:02x}\x1b\\",
                        c.r, c.r, c.g, c.g, c.b, c.b
                    );
                    self.send_pty(resp.as_bytes());
                } else if let Some(rgb) = parse_osc_color(rest) {
                    self.default_fg = rgb;
                    self.buf_mut().mark_full_dirty();
                }
            }
            "11" => {
                if rest == "?" {
                    let c = self.default_bg;
                    let resp = format!(
                        "\x1b]11;rgb:{:02x}{:02x}/{:02x}{:02x}/{:02x}{:02x}\x1b\\",
                        c.r, c.r, c.g, c.g, c.b, c.b
                    );
                    self.send_pty(resp.as_bytes());
                } else if let Some(rgb) = parse_osc_color(rest) {
                    self.default_bg = rgb;
                    self.buf_mut().mark_full_dirty();
                }
            }
            "12" => {
                if rest == "?" {
                    let c = self.cursor_color.unwrap_or(self.default_fg);
                    let resp = format!(
                        "\x1b]12;rgb:{:02x}{:02x}/{:02x}{:02x}/{:02x}{:02x}\x1b\\",
                        c.r, c.r, c.g, c.g, c.b, c.b
                    );
                    self.send_pty(resp.as_bytes());
                } else if let Some(rgb) = parse_osc_color(rest) {
                    self.cursor_color = Some(rgb);
                    self.buf_mut().mark_dirty();
                }
            }
            "110" => {
                self.default_fg = DEFAULT_FOREGROUND;
                self.buf_mut().mark_full_dirty();
            }
            "111" => {
                self.default_bg = DEFAULT_BACKGROUND;
                self.buf_mut().mark_full_dirty();
            }
            "112" => {
                self.cursor_color = None;
                self.buf_mut().mark_dirty();
            }
            _ => {}
        }
    }

    fn apc_dispatch(&mut self, body: &[u8]) {
        let Some(kitty_body) = body.strip_prefix(b"G") else {
            return;
        };
        let cell_w = self.cell_width_px;
        let cell_h = self.cell_height_px;
        let (cursor_col, cursor_abs_line) = {
            let buf = self.buf();
            (buf.cursor_x, buf.cursor_abs_line())
        };
        let outcome = match self.active_screen {
            ActiveScreen::Primary => self.kitty_primary.handle_apc(
                kitty_body,
                cursor_col,
                cursor_abs_line,
                cell_w,
                cell_h,
            ),
            ActiveScreen::Alternate => self.kitty_alternate.handle_apc(
                kitty_body,
                cursor_col,
                cursor_abs_line,
                cell_w,
                cell_h,
            ),
        };
        if let Some(resp) = outcome.response {
            self.send_pty(&resp);
        }
        if let Some((dx, dy)) = outcome.advance_cursor {
            let buf = self.buf_mut();
            for _ in 0..dy {
                buf.line_feed();
            }
            buf.cursor_x = buf
                .cursor_x
                .saturating_add(dx)
                .min(buf.cols.saturating_sub(1));
            buf.pending_wrap = false;
            buf.mark_dirty();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kitty::{kitty_image_fingerprint, KITTY_FINGERPRINT_SAMPLE_BYTES};

    fn write_numbered_lines(terminal: &mut Terminal, count: usize) {
        for i in 0..count {
            terminal.write(format!("{i:06}\r\n").as_bytes());
        }
    }

    fn write_padded_lines(terminal: &mut Terminal, count: usize, width: usize) {
        let line = format!("{}\r\n", "x".repeat(width));
        for _ in 0..count {
            terminal.write(line.as_bytes());
        }
    }

    #[test]
    fn kitty_image_fingerprint_samples_large_payloads() {
        let mut data = vec![1u8; KITTY_FINGERPRINT_SAMPLE_BYTES * 4];
        let original = kitty_image_fingerprint(&data, 100, 50, KittyImageFormat::Png);

        data[KITTY_FINGERPRINT_SAMPLE_BYTES / 2] = 2;
        let changed_prefix = kitty_image_fingerprint(&data, 100, 50, KittyImageFormat::Png);
        assert_ne!(original, changed_prefix);

        data[KITTY_FINGERPRINT_SAMPLE_BYTES / 2] = 1;
        let middle = data.len() / 2;
        data[middle] = 3;
        let changed_middle = kitty_image_fingerprint(&data, 100, 50, KittyImageFormat::Png);
        assert_ne!(original, changed_middle);

        data[middle] = 1;
        let last = data.len() - 1;
        data[last] = 4;
        let changed_suffix = kitty_image_fingerprint(&data, 100, 50, KittyImageFormat::Png);
        assert_ne!(original, changed_suffix);
    }

    #[test]
    fn kitty_graphics_direct_rgba_placement_is_queryable() {
        let mut terminal = Terminal::new(10, 5, 0).unwrap();
        terminal.enable_kitty_graphics().unwrap();
        terminal.resize(10, 5, 8, 16).unwrap();
        terminal.write(b"\x1b_Ga=T,f=32,t=d,i=7,p=3,s=1,v=1,c=10,r=5,q=2;/wAA/w==\x1b\\");

        let placements = terminal.kitty_image_placements().unwrap();
        assert_eq!(placements.len(), 1);
        assert_eq!(placements[0].image_id, 7);
        assert_eq!(placements[0].placement_id, 3);
        assert_eq!(placements[0].image_width, 1);
        assert_eq!(placements[0].image_height, 1);
        assert_eq!(placements[0].format, KittyImageFormat::Rgba);
        assert_eq!(placements[0].data, [255, 0, 0, 255]);
        assert_eq!(placements[0].render.grid_cols, 10);
        assert_eq!(placements[0].render.grid_rows, 5);
    }

    #[test]
    fn kitty_graphics_chunked_and_delete_roundtrip() {
        let mut terminal = Terminal::new(10, 5, 0).unwrap();
        terminal.enable_kitty_graphics().unwrap();
        terminal.write(b"\x1b_Ga=T,f=32,t=d,i=9,p=1,s=1,v=1,c=2,r=2,m=1,q=2;/wAA\x1b\\");
        assert!(terminal.kitty_image_placements().unwrap().is_empty());

        terminal.write(b"\x1b_Gm=0,q=2;/w==\x1b\\");
        let placements = terminal.kitty_image_placements().unwrap();
        assert_eq!(placements.len(), 1);
        assert_eq!(placements[0].data, [255, 0, 0, 255]);

        terminal.write(b"\x1b_Ga=d,d=I,i=9,q=2;\x1b\\");
        assert!(terminal.kitty_image_placements().unwrap().is_empty());
    }

    #[test]
    fn focus_encoding_matches_expected_sequences() {
        assert_eq!(encode_focus(FocusEvent::Gained).unwrap(), b"\x1b[I");
        assert_eq!(encode_focus(FocusEvent::Lost).unwrap(), b"\x1b[O");
    }

    #[test]
    fn write_pty_callback_receives_terminal_query_responses() {
        let mut terminal = Terminal::new(8, 3, 100).unwrap();
        let responses = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
        let sink = responses.clone();
        terminal
            .set_write_pty_callback(move |bytes| sink.lock().unwrap().extend_from_slice(bytes))
            .unwrap();

        terminal.write(b"\x1b[6n");

        let output = responses.lock().unwrap().clone();
        assert_eq!(output, b"\x1b[1;1R");
    }

    #[test]
    fn key_and_mouse_encoders_follow_terminal_state() {
        let mut terminal = Terminal::new(80, 24, 0).unwrap();
        terminal.mode_set(1, true).unwrap();
        terminal.write(b"\x1b[>1u\x1b[?1000h\x1b[?1006h");

        assert!(terminal.mode_get(1).unwrap());
        assert_eq!(terminal.kitty_keyboard_flags().unwrap(), 1);
        assert!(terminal.mouse_tracking_enabled().unwrap());

        let mut key_encoder = KeyEncoder::new().unwrap();
        key_encoder.set_from_terminal(&terminal);
        let mut key_event = KeyEvent::new().unwrap();
        key_event.set_action(KeyAction::Press);
        key_event.set_key(KEY_A);
        key_event.set_mods(MOD_CTRL | MOD_SHIFT);
        key_event.set_utf8("A");
        key_event.set_unshifted_codepoint('a' as u32);
        let encoded_key = key_encoder.encode(&key_event).unwrap();
        assert_eq!(encoded_key, b"\x1b[97;6u");

        let mut mouse_encoder = MouseEncoder::new().unwrap();
        mouse_encoder.set_from_terminal(&terminal);
        mouse_encoder.set_size(80, 24, 1, 1);
        let mut mouse_event = MouseEvent::new().unwrap();
        mouse_event.set_action(MOUSE_ACTION_PRESS);
        mouse_event.set_button(MOUSE_BUTTON_LEFT);
        mouse_event.set_position(0.0, 0.0);
        let encoded_mouse = mouse_encoder.encode(&mouse_event).unwrap();
        assert_eq!(encoded_mouse, b"\x1b[<0;1;1M");
    }

    #[test]
    fn mouse_drag_and_release_encode_sgr_correctly() {
        let mut terminal = Terminal::new(80, 24, 0).unwrap();
        terminal.write(b"\x1b[?1002h\x1b[?1006h");

        let mut encoder = MouseEncoder::new().unwrap();
        encoder.set_from_terminal(&terminal);
        encoder.set_size(80, 24, 1, 1);

        let mut drag = MouseEvent::new().unwrap();
        drag.set_action(MOUSE_ACTION_MOTION);
        drag.set_button(MOUSE_BUTTON_LEFT);
        drag.set_mods(MOD_SHIFT);
        drag.set_position(4.0, 6.0);
        assert_eq!(encoder.encode(&drag).unwrap(), b"\x1b[<36;5;7M");

        let mut release = MouseEvent::new().unwrap();
        release.set_action(MOUSE_ACTION_RELEASE);
        release.set_button(MOUSE_BUTTON_LEFT);
        release.set_position(11.0, 9.0);
        assert_eq!(encoder.encode(&release).unwrap(), b"\x1b[<0;12;10m");
    }

    #[test]
    fn terminal_read_text_viewport_unwraps_soft_wrapped_selection() {
        let mut terminal = Terminal::new(5, 3, 0).unwrap();
        terminal.write("1ABCD2EFGH3IJKL".as_bytes());

        let text = terminal.read_text_viewport((0, 1), (2, 2), false).unwrap();
        assert_eq!(text, "2EFGH3IJ");
    }

    #[test]
    fn terminal_extracts_viewport_hyperlink_uri() {
        let mut terminal = Terminal::new(20, 3, 0).unwrap();
        terminal.write(b"\x1b]8;;https://example.com\x1b\\Link\x1b]8;;\x1b\\");

        assert_eq!(
            terminal.viewport_hyperlink_uri(0, 0).unwrap().as_deref(),
            Some("https://example.com")
        );
        assert_eq!(terminal.viewport_hyperlink_uri(4, 0).unwrap(), None);
    }

    #[test]
    fn terminal_read_text_viewport_handles_wide_chars() {
        let mut terminal = Terminal::new(5, 3, 0).unwrap();
        terminal.write("1A⚡".as_bytes());

        let full = terminal.read_text_viewport((0, 0), (3, 0), false).unwrap();
        assert_eq!(full, "1A⚡");

        let through_wide_head = terminal.read_text_viewport((0, 0), (2, 0), false).unwrap();
        assert_eq!(through_wide_head, "1A⚡");

        let wide_only = terminal.read_text_viewport((3, 0), (3, 0), false).unwrap();
        assert_eq!(wide_only, "⚡");
    }

    #[test]
    fn zero_max_scrollback_disables_history() {
        let mut terminal = Terminal::new(80, 3, 0).unwrap();
        write_numbered_lines(&mut terminal, 3000);
        assert_eq!(terminal.scrollback_rows().unwrap(), 0);
    }

    #[test]
    fn max_scrollback_limit_bytes_retains_more_history_for_larger_limits() {
        let mut small = Terminal::new(80, 3, 1_000_000).unwrap();
        let mut large = Terminal::new(80, 3, 10_000_000).unwrap();

        write_padded_lines(&mut small, 20_000, 70);
        write_padded_lines(&mut large, 20_000, 70);

        let small_scrollback = small.scrollback_rows().unwrap();
        let large_scrollback = large.scrollback_rows().unwrap();

        assert!(
            large_scrollback > small_scrollback,
            "expected larger byte limit to retain more history, got small={small_scrollback}, large={large_scrollback}"
        );
    }

    #[test]
    fn small_nonzero_scrollback_retains_initial_lines_page_floor() {
        let mut terminal = Terminal::new(80, 3, 100).unwrap();
        write_numbered_lines(&mut terminal, 1000);
        terminal.scroll_viewport_bottom();
        terminal.scroll_viewport_delta(-10_000);
        let top_text = terminal.read_text_viewport((0, 0), (79, 2), false).unwrap();
        assert!(top_text.contains("000000"));
    }

    #[test]
    fn large_negative_scroll_delta_reaches_top_of_scrollback() {
        let mut terminal = Terminal::new(80, 3, 1_000_000).unwrap();
        write_numbered_lines(&mut terminal, 1000);

        let before = terminal.scrollbar().unwrap();
        assert!(before.total > before.len);

        terminal.scroll_viewport_bottom();
        terminal.scroll_viewport_delta(-10_000);

        let after = terminal.scrollbar().unwrap();
        assert_eq!(after.offset, 0);
        assert_eq!(after.len, before.len);
    }

    #[test]
    fn active_screen_and_cursor_visibility_contract() {
        let mut terminal = Terminal::new(12, 3, 0).unwrap();
        let mut render_state = RenderState::new().unwrap();

        terminal.write(b"primary");
        assert_eq!(terminal.active_screen().unwrap(), ActiveScreen::Primary);
        assert_eq!(
            terminal.read_text_viewport((0, 0), (6, 0), false).unwrap(),
            "primary"
        );

        render_state.update(&terminal).unwrap();
        assert!(render_state.cursor_visible().unwrap());
        terminal.write(b"\x1b[?25l");
        render_state.update(&terminal).unwrap();
        assert!(!render_state.cursor_visible().unwrap());

        terminal.write(b"\x1b[?1049h\x1b[HALT");
        assert_eq!(terminal.active_screen().unwrap(), ActiveScreen::Alternate);
        assert_eq!(
            terminal.read_text_viewport((0, 0), (2, 0), false).unwrap(),
            "ALT"
        );

        terminal.write(b"\x1b[?1049l");
        assert_eq!(terminal.active_screen().unwrap(), ActiveScreen::Primary);
        assert_eq!(
            terminal.read_text_viewport((0, 0), (6, 0), false).unwrap(),
            "primary"
        );
    }

    #[test]
    fn sgr_palette_rgb_bce_and_osc_default_colors() {
        let mut terminal = Terminal::new(20, 5, 0).unwrap();
        terminal.write(b"\x1b]10;rgb:44/55/66\x1b\\\x1b]11;rgb:11/22/33\x1b\\");
        terminal.write(b"\x1b[31mR\x1b[0m \x1b[38;5;171mI\x1b[0m \x1b[48;5;4mB\x1b[0m \x1b[38;2;1;2;3mT\x1b[48;2;17;34;51m\x1b[K");

        let mut render_state = RenderState::new().unwrap();
        render_state.update(&terminal).unwrap();
        let colors = render_state.colors().unwrap();
        assert_eq!(
            colors.foreground,
            RgbColor {
                r: 0x44,
                g: 0x55,
                b: 0x66
            }
        );
        assert_eq!(
            colors.background,
            RgbColor {
                r: 0x11,
                g: 0x22,
                b: 0x33
            }
        );

        let mut row_iter_state = RowIterator::new().unwrap();
        let mut rows = render_state
            .populate_row_iterator(&mut row_iter_state)
            .unwrap();
        assert!(rows.next());
        let mut cells_state = RowCells::new().unwrap();
        let mut cells = rows.populate_cells(&mut cells_state).unwrap();

        cells.select(0).unwrap();
        assert_eq!(cells.style().unwrap().fg_color, Some(CellColor::Palette(1)));
        cells.select(2).unwrap();
        assert_eq!(
            cells.style().unwrap().fg_color,
            Some(CellColor::Palette(171))
        );
        cells.select(4).unwrap();
        assert_eq!(
            cells.content_bg_color().unwrap(),
            Some(CellColor::Palette(4))
        );
        cells.select(6).unwrap();
        assert_eq!(
            cells.style().unwrap().fg_color,
            Some(CellColor::Rgb(RgbColor { r: 1, g: 2, b: 3 }))
        );
        cells.select(10).unwrap();
        assert_eq!(
            cells.content_bg_color().unwrap(),
            Some(CellColor::Rgb(RgbColor {
                r: 17,
                g: 34,
                b: 51
            }))
        );
    }

    #[test]
    fn resize_reflow_preserves_content_and_clamps_viewport() {
        let mut terminal = Terminal::new(12, 4, 10_000).unwrap();
        for i in 0..40 {
            terminal.write(format!("WRAP-{i:03}-abcdefghijklmnopqrstuvwxyz\r\n").as_bytes());
        }
        terminal.write(b"END");
        terminal.scroll_viewport_delta(-20);

        for (rows, cols) in [(4, 10), (4, 7), (6, 18), (3, 9), (5, 12)] {
            terminal.resize(cols, rows, 0, 0).unwrap();
            let sb = terminal.scrollbar().unwrap();
            assert_eq!(sb.len, rows as usize);
            assert!(sb.offset + sb.len <= sb.total);
            assert!(sb.total > sb.len);
            let total = terminal.total_rows().unwrap();
            let bottom = terminal
                .read_text_screen(
                    (0, total.saturating_sub(rows as usize) as u32),
                    (cols - 1, (total - 1) as u32),
                    false,
                )
                .unwrap();
            assert!(bottom.contains("END"), "bottom missing END: {bottom:?}");
        }
    }

    #[test]
    fn terminal_and_render_state_smoke_test() {
        let mut terminal = Terminal::new(8, 3, 100).unwrap();
        assert_eq!(terminal.cols().unwrap(), 8);
        assert_eq!(terminal.rows().unwrap(), 3);

        terminal.write(b"hello\r\nworld");

        let mut render_state = RenderState::new().unwrap();
        render_state.update(&terminal).unwrap();
        assert_eq!(render_state.cols().unwrap(), 8);
        assert_eq!(render_state.rows().unwrap(), 3);
        assert_ne!(render_state.dirty().unwrap(), Dirty::Clean);

        let mut row_iterator = RowIterator::new().unwrap();
        let mut row_iter = render_state
            .populate_row_iterator(&mut row_iterator)
            .unwrap();
        let mut row_cells = RowCells::new().unwrap();

        let mut found_hello = false;
        let mut found_world = false;
        let mut row_index = 0usize;
        while row_iter.next() {
            let _ = row_iter.dirty().unwrap();
            let mut cells = row_iter.populate_cells(&mut row_cells).unwrap();
            let mut line = String::new();
            while cells.next() {
                let graphemes = cells.graphemes().unwrap();
                if let Some(codepoint) = graphemes.first().copied() {
                    if let Some(ch) = char::from_u32(codepoint) {
                        line.push(ch);
                    }
                } else {
                    line.push(' ');
                }
            }
            let trimmed = line.trim_end().to_string();
            if row_index == 0 {
                found_hello = trimmed.starts_with("hello");
            }
            if row_index == 1 {
                found_world = trimmed.starts_with("world");
            }
            row_index += 1;
        }

        assert!(found_hello);
        assert!(found_world);

        render_state.set_dirty(Dirty::Clean).unwrap();
        assert_eq!(render_state.dirty().unwrap(), Dirty::Clean);
    }

    #[test]
    fn utf8_split_across_writes_decodes_cleanly() {
        let mut terminal = Terminal::new(10, 2, 0).unwrap();
        let bytes = "héllo⚡".as_bytes();
        for chunk in bytes.chunks(1) {
            terminal.write(chunk);
        }
        assert_eq!(
            terminal.read_text_viewport((0, 0), (9, 0), false).unwrap(),
            "héllo⚡"
        );
    }

    #[test]
    fn ansi_output_contains_sgr_sequences() {
        let mut terminal = Terminal::new(20, 3, 100).unwrap();
        terminal.write(b"\x1b[31;1mred\x1b[0m plain");
        let ansi = terminal.read_ansi_viewport((0, 0), (19, 2), false).unwrap();
        assert!(ansi.contains("red"));
        assert!(ansi.contains("plain"));
        assert!(ansi.contains("\x1b["));
    }

    #[test]
    fn decscusr_and_kitty_keyboard_stack_work() {
        let mut terminal = Terminal::new(80, 24, 0).unwrap();
        let mut render_state = RenderState::new().unwrap();

        terminal.write(b"\x1b[5 q");
        render_state.update(&terminal).unwrap();
        assert_eq!(
            render_state.cursor_visual_style().unwrap(),
            CursorVisualStyle::Bar
        );
        assert!(render_state.cursor_blinking().unwrap());

        terminal.write(b"\x1b[4 q");
        render_state.update(&terminal).unwrap();
        assert_eq!(
            render_state.cursor_visual_style().unwrap(),
            CursorVisualStyle::Underline
        );
        assert!(!render_state.cursor_blinking().unwrap());

        terminal.write(b"\x1b[>1u\x1b[>3u");
        assert_eq!(terminal.kitty_keyboard_flags().unwrap(), 3);
        terminal.write(b"\x1b[<1u");
        assert_eq!(terminal.kitty_keyboard_flags().unwrap(), 1);
        terminal.write(b"\x1b[<1u");
        assert_eq!(terminal.kitty_keyboard_flags().unwrap(), 0);
    }

    #[test]
    fn unwrapped_screen_text_and_selection_match_pane_contracts() {
        let mut terminal = Terminal::new(5, 3, 100).unwrap();
        terminal.write(b"ABCDEFGHIJ");
        let unwrapped = terminal.read_text_screen((0, 0), (4, 2), false).unwrap();
        assert_eq!(unwrapped, "ABCDEFGHIJ");

        let mut scrolled = Terminal::new(8, 3, 1024).unwrap();
        write_numbered_lines(&mut scrolled, 8);
        let selected = scrolled.read_text_screen((0, 3), (5, 5), false).unwrap();
        assert_eq!(selected, "000003\n000004\n000005");
    }

    #[test]
    fn key_encoder_covers_decckm_and_kitty_enter_modifiers() {
        let mut terminal = Terminal::new(80, 24, 0).unwrap();
        let mut encoder = KeyEncoder::new().unwrap();
        encoder.set_from_terminal(&terminal);

        let mut up = KeyEvent::new().unwrap();
        up.set_action(KeyAction::Press);
        up.set_key(KEY_UP);
        assert_eq!(encoder.encode(&up).unwrap(), b"\x1b[A");

        terminal.write(b"\x1b[?1h");
        encoder.set_from_terminal(&terminal);
        assert_eq!(encoder.encode(&up).unwrap(), b"\x1bOA");

        let mut enter = KeyEvent::new().unwrap();
        enter.set_action(KeyAction::Press);
        enter.set_key(KEY_ENTER);
        enter.set_mods(MOD_CTRL | MOD_SHIFT);
        let before = encoder.encode(&enter).unwrap();
        terminal.write(b"\x1b[>1u");
        encoder.set_from_terminal(&terminal);
        let after = encoder.encode(&enter).unwrap();
        assert_ne!(before, after);
        assert_eq!(after, b"\x1b[13;6u");
    }

    #[test]
    fn synchronized_output_scroll_region_and_queries_work() {
        let mut terminal = Terminal::new(10, 4, 0).unwrap();
        let responses = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
        let sink = responses.clone();
        terminal
            .set_write_pty_callback(move |bytes| sink.lock().unwrap().extend_from_slice(bytes))
            .unwrap();

        terminal.write(b"\x1b[?2026h");
        assert!(terminal.mode_get(MODE_SYNCHRONIZED_OUTPUT).unwrap());
        terminal.write(b"\x1b[?2026l");
        assert!(!terminal.mode_get(MODE_SYNCHRONIZED_OUTPUT).unwrap());

        // DECSTBM rows 2..3 (1-based) keeps row 1 and row 4 pinned.
        terminal.write(b"TOP\r\nR2\r\nR3\r\nBOT");
        terminal.write(b"\x1b[2;3r\x1b[3;1H\r\nNEW");
        let text = terminal.read_text_viewport((0, 0), (9, 3), false).unwrap();
        assert_eq!(text, "TOP\nR3\nNEW\nBOT");

        // Queries: DA1, DA2, XTVERSION, Kitty KB query, DECRQM
        terminal.write(b"\x1b[c\x1b[>c\x1b[>q\x1b[?u\x1b[?25$p");
        let resp = String::from_utf8_lossy(&responses.lock().unwrap()).into_owned();
        assert!(resp.contains("\x1b[?62;22c"));
        assert!(resp.contains("\x1b[>1;10;0c"));
        assert!(resp.contains("vibe-vt"));
        assert!(resp.contains("\x1b[?0u"));
        assert!(resp.contains("\x1b[?25;1$y"));
    }
}
