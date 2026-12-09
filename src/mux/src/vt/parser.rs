/// Max bytes buffered for an OSC payload (title, hyperlink, color, etc.).
const MAX_OSC_BYTES: usize = 64 * 1024;
/// Max bytes buffered for an APC payload (Kitty graphics chunks can be large).
const MAX_APC_BYTES: usize = 16 * 1024 * 1024;
/// Max CSI parameters per sequence.
const MAX_CSI_PARAMS: usize = 32;

/// Parsed CSI parameter with optional colon-delimited subparameters (e.g. `38:2::255:0:0`).
#[derive(Debug, Clone, Default)]
pub(crate) struct CsiParam {
    pub value: Option<u32>,
    pub subparams: Vec<Option<u32>>,
}

impl CsiParam {
    pub fn val_or(&self, default: u32) -> u32 {
        self.value.unwrap_or(default)
    }

    pub fn val_nonzero_or(&self, default: u32) -> u32 {
        match self.value {
            Some(0) | None => default,
            Some(v) => v,
        }
    }
}

/// Callback receiver driven by [`VtParser`].
pub(crate) trait VtHandler {
    fn print(&mut self, ch: char);
    fn execute(&mut self, byte: u8);
    fn esc_dispatch(&mut self, intermediate: Option<u8>, final_byte: u8);
    fn csi_dispatch(
        &mut self,
        private_prefix: Option<u8>,
        params: &[CsiParam],
        intermediate: Option<u8>,
        final_byte: u8,
    );
    fn osc_dispatch(&mut self, body: &[u8]);
    fn apc_dispatch(&mut self, body: &[u8]);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum ParserState {
    #[default]
    Ground,
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIgnore,
    OscString,
    OscEsc,
    ApcString,
    ApcEsc,
    IgnoreString,
    IgnoreStringEsc,
}

/// Streaming VT500/xterm/Kitty byte-stream parser with incremental UTF-8 decoding.
#[derive(Debug, Default)]
pub(crate) struct VtParser {
    state: ParserState,
    esc_intermediate: Option<u8>,
    csi_private: Option<u8>,
    csi_intermediate: Option<u8>,
    csi_params: Vec<CsiParam>,
    csi_in_subparam: bool,
    csi_cur_digit: Option<u32>,
    csi_has_any: bool,
    string_buf: Vec<u8>,
    utf8_buf: [u8; 4],
    utf8_len: usize,
    utf8_expected: usize,
}

impl VtParser {
    pub fn advance(&mut self, bytes: &[u8], handler: &mut impl VtHandler) {
        for &byte in bytes {
            self.step(byte, handler);
        }
    }

    fn flush_incomplete_utf8(&mut self, handler: &mut impl VtHandler) {
        if self.utf8_len > 0 {
            self.utf8_len = 0;
            self.utf8_expected = 0;
            handler.print('\u{FFFD}');
        }
    }

    fn step(&mut self, byte: u8, handler: &mut impl VtHandler) {
        // Handle continuation of an in-progress multi-byte UTF-8 sequence in Ground state.
        if self.state == ParserState::Ground && self.utf8_len > 0 {
            if (byte & 0xC0) == 0x80 {
                self.utf8_buf[self.utf8_len] = byte;
                self.utf8_len += 1;
                if self.utf8_len == self.utf8_expected {
                    let slice = &self.utf8_buf[..self.utf8_len];
                    let ch = std::str::from_utf8(slice)
                        .ok()
                        .and_then(|s| s.chars().next())
                        .unwrap_or('\u{FFFD}');
                    self.utf8_len = 0;
                    self.utf8_expected = 0;
                    handler.print(ch);
                }
                return;
            } else {
                self.flush_incomplete_utf8(handler);
                // Fall through to process `byte` normally.
            }
        }

        // CAN (0x18) and SUB (0x1A) abort any active escape/CSI/string sequence.
        if matches!(byte, 0x18 | 0x1A) && self.state != ParserState::Ground {
            self.state = ParserState::Ground;
            self.string_buf.clear();
            return;
        }

        match self.state {
            ParserState::Ground => self.step_ground(byte, handler),
            ParserState::Escape => self.step_escape(byte, handler),
            ParserState::EscapeIntermediate => self.step_escape_intermediate(byte, handler),
            ParserState::CsiEntry | ParserState::CsiParam => self.step_csi(byte, handler),
            ParserState::CsiIgnore => {
                if (0x40..=0x7E).contains(&byte) {
                    self.state = ParserState::Ground;
                } else if byte == 0x1b {
                    self.state = ParserState::Escape;
                }
            }
            ParserState::OscString => match byte {
                0x07 => {
                    let body = std::mem::take(&mut self.string_buf);
                    self.state = ParserState::Ground;
                    handler.osc_dispatch(&body);
                }
                0x1b => {
                    self.state = ParserState::OscEsc;
                }
                _ => {
                    if self.string_buf.len() < MAX_OSC_BYTES {
                        self.string_buf.push(byte);
                    }
                }
            },
            ParserState::OscEsc => {
                if byte == b'\\' {
                    let body = std::mem::take(&mut self.string_buf);
                    self.state = ParserState::Ground;
                    handler.osc_dispatch(&body);
                } else {
                    self.string_buf.clear();
                    self.state = ParserState::Escape;
                    self.step_escape(byte, handler);
                }
            }
            ParserState::ApcString => match byte {
                0x07 => {
                    let body = std::mem::take(&mut self.string_buf);
                    self.state = ParserState::Ground;
                    handler.apc_dispatch(&body);
                }
                0x1b => {
                    self.state = ParserState::ApcEsc;
                }
                _ => {
                    if self.string_buf.len() < MAX_APC_BYTES {
                        self.string_buf.push(byte);
                    }
                }
            },
            ParserState::ApcEsc => {
                if byte == b'\\' {
                    let body = std::mem::take(&mut self.string_buf);
                    self.state = ParserState::Ground;
                    handler.apc_dispatch(&body);
                } else {
                    self.string_buf.clear();
                    self.state = ParserState::Escape;
                    self.step_escape(byte, handler);
                }
            }
            ParserState::IgnoreString => {
                if byte == 0x1b {
                    self.state = ParserState::IgnoreStringEsc;
                } else if byte == 0x07 {
                    self.state = ParserState::Ground;
                }
            }
            ParserState::IgnoreStringEsc => {
                if byte == b'\\' {
                    self.state = ParserState::Ground;
                } else if byte == 0x1b {
                    self.state = ParserState::IgnoreStringEsc;
                } else {
                    self.state = ParserState::IgnoreString;
                }
            }
        }
    }

    fn step_ground(&mut self, byte: u8, handler: &mut impl VtHandler) {
        match byte {
            0x1b => {
                self.esc_intermediate = None;
                self.state = ParserState::Escape;
            }
            0x00..=0x1F => {
                handler.execute(byte);
            }
            0x20..=0x7E => {
                handler.print(byte as char);
            }
            0x7F => {}
            0xC2..=0xDF => {
                self.utf8_buf[0] = byte;
                self.utf8_len = 1;
                self.utf8_expected = 2;
            }
            0xE0..=0xEF => {
                self.utf8_buf[0] = byte;
                self.utf8_len = 1;
                self.utf8_expected = 3;
            }
            0xF0..=0xF4 => {
                self.utf8_buf[0] = byte;
                self.utf8_len = 1;
                self.utf8_expected = 4;
            }
            _ => {
                // Invalid leading UTF-8 byte
                handler.print('\u{FFFD}');
            }
        }
    }

    fn step_escape(&mut self, byte: u8, handler: &mut impl VtHandler) {
        match byte {
            0x1b => {
                self.esc_intermediate = None;
                self.state = ParserState::Escape;
            }
            b'[' => {
                self.reset_csi();
                self.state = ParserState::CsiEntry;
            }
            b']' => {
                self.string_buf.clear();
                self.state = ParserState::OscString;
            }
            b'_' => {
                self.string_buf.clear();
                self.state = ParserState::ApcString;
            }
            b'P' | b'^' | b'X' => {
                self.string_buf.clear();
                self.state = ParserState::IgnoreString;
            }
            0x20..=0x2F => {
                self.esc_intermediate = Some(byte);
                self.state = ParserState::EscapeIntermediate;
            }
            0x30..=0x7E => {
                self.state = ParserState::Ground;
                handler.esc_dispatch(None, byte);
            }
            0x00..=0x1F => {
                handler.execute(byte);
            }
            _ => {
                self.state = ParserState::Ground;
            }
        }
    }

    fn step_escape_intermediate(&mut self, byte: u8, handler: &mut impl VtHandler) {
        match byte {
            0x1b => {
                self.esc_intermediate = None;
                self.state = ParserState::Escape;
            }
            0x20..=0x2F => {
                self.esc_intermediate = Some(byte);
            }
            0x30..=0x7E => {
                let inter = self.esc_intermediate.take();
                self.state = ParserState::Ground;
                handler.esc_dispatch(inter, byte);
            }
            0x00..=0x1F => {
                handler.execute(byte);
            }
            _ => {
                self.state = ParserState::Ground;
            }
        }
    }

    fn reset_csi(&mut self) {
        self.csi_private = None;
        self.csi_intermediate = None;
        self.csi_params.clear();
        self.csi_in_subparam = false;
        self.csi_cur_digit = None;
        self.csi_has_any = false;
    }

    fn finish_csi_number(&mut self, is_subparam_sep: bool) {
        if self.csi_params.len() >= MAX_CSI_PARAMS {
            self.csi_cur_digit = None;
            return;
        }
        if !self.csi_in_subparam {
            self.csi_params.push(CsiParam {
                value: self.csi_cur_digit,
                subparams: Vec::new(),
            });
        } else if let Some(last) = self.csi_params.last_mut() {
            if last.subparams.len() < 8 {
                last.subparams.push(self.csi_cur_digit);
            }
        }
        self.csi_cur_digit = None;
        self.csi_in_subparam = is_subparam_sep;
    }

    fn step_csi(&mut self, byte: u8, handler: &mut impl VtHandler) {
        match byte {
            0x1b => {
                self.esc_intermediate = None;
                self.state = ParserState::Escape;
            }
            0x00..=0x1F => {
                // C0 controls execute immediately inside CSI (standard VT500 behavior).
                handler.execute(byte);
            }
            b'<' | b'=' | b'>' | b'?'
                if self.state == ParserState::CsiEntry && !self.csi_has_any =>
            {
                self.csi_private = Some(byte);
                self.state = ParserState::CsiParam;
            }
            b'0'..=b'9' => {
                self.state = ParserState::CsiParam;
                self.csi_has_any = true;
                let digit = (byte - b'0') as u32;
                self.csi_cur_digit = Some(
                    self.csi_cur_digit
                        .unwrap_or(0)
                        .saturating_mul(10)
                        .saturating_add(digit),
                );
            }
            b';' => {
                self.state = ParserState::CsiParam;
                self.csi_has_any = true;
                self.finish_csi_number(false);
            }
            b':' => {
                self.state = ParserState::CsiParam;
                self.csi_has_any = true;
                self.finish_csi_number(true);
            }
            0x20..=0x2F => {
                self.state = ParserState::CsiParam;
                self.csi_intermediate = Some(byte);
            }
            0x40..=0x7E => {
                if self.csi_has_any {
                    self.finish_csi_number(false);
                }
                let private = self.csi_private;
                let inter = self.csi_intermediate;
                let params = std::mem::take(&mut self.csi_params);
                self.state = ParserState::Ground;
                handler.csi_dispatch(private, &params, inter, byte);
                self.csi_params = params;
                self.csi_params.clear();
            }
            _ => {
                self.state = ParserState::CsiIgnore;
            }
        }
    }
}
