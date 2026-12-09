use std::collections::VecDeque;
use std::fmt::Write as FmtWrite;

use super::types::{
    char_display_width, is_zero_width_combining, CellColor, CellStyle, CellWide, CursorViewport,
    CursorVisualStyle, Dirty, Error, RenderColors, RgbColor, TerminalScrollbar,
};

/// Minimum scrollback byte floor when scrollback is enabled (`max_scrollback > 0`),
/// matching single-page allocation granularity so small positive byte limits still
/// retain a meaningful scrollback window while `0` disables scrollback completely.
const MIN_ENABLED_SCROLLBACK_BYTES: usize = 1024 * 640;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Cell {
    /// Primary Unicode scalar value (`0` means empty/blank cell).
    pub primary: u32,
    /// Optional trailing combining codepoints for multi-codepoint grapheme clusters.
    pub extra: Option<Box<Vec<u32>>>,
    pub style: CellStyle,
    pub wide: CellWide,
    pub hyperlink_id: u32,
}

impl Default for Cell {
    fn default() -> Self {
        Self::blank(CellStyle::default())
    }
}

impl Cell {
    pub fn blank(style: CellStyle) -> Self {
        Self {
            primary: 0,
            extra: None,
            style,
            wide: CellWide::Narrow,
            hyperlink_id: 0,
        }
    }

    pub fn grapheme_len(&self) -> u32 {
        if self.primary == 0 {
            0
        } else {
            1 + self.extra.as_ref().map_or(0, |v| v.len() as u32)
        }
    }

    pub fn push_combining(&mut self, cp: u32) {
        if self.primary == 0 {
            self.primary = ' ' as u32;
        }
        let extra = self.extra.get_or_insert_with(|| Box::new(Vec::new()));
        if extra.len() < 16 {
            extra.push(cp);
        }
    }

    pub fn graphemes_into(&self, out: &mut Vec<u32>) {
        out.clear();
        if self.primary != 0 {
            out.push(self.primary);
            if let Some(extra) = &self.extra {
                out.extend_from_slice(extra);
            }
        }
    }

    pub fn graphemes(&self) -> Vec<u32> {
        let mut out = Vec::new();
        self.graphemes_into(&mut out);
        out
    }

    pub fn push_to_string(&self, out: &mut String) {
        if self.primary == 0 {
            out.push(' ');
            return;
        }
        if let Some(ch) = char::from_u32(self.primary) {
            out.push(ch);
        }
        if let Some(extra) = &self.extra {
            for &cp in extra.iter() {
                if let Some(ch) = char::from_u32(cp) {
                    out.push(ch);
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Row {
    pub cells: Vec<Cell>,
    /// True if this row soft-wrapped into the following row.
    pub wrapped: bool,
    pub dirty: bool,
    /// Monotonic line index for Kitty graphics anchoring.
    pub abs_line: u64,
}

impl Row {
    pub fn new(cols: u16, style: CellStyle, abs_line: u64) -> Self {
        Self {
            cells: vec![Cell::blank(style); cols as usize],
            wrapped: false,
            dirty: true,
            abs_line,
        }
    }

    pub fn clear(&mut self, style: CellStyle) {
        for cell in &mut self.cells {
            *cell = Cell::blank(style);
        }
        self.wrapped = false;
        self.dirty = true;
    }

    pub fn clear_range(&mut self, start: usize, end: usize, style: CellStyle) {
        let len = self.cells.len();
        let s = start.min(len);
        let e = end.min(len);
        if s < e {
            // If clearing splits a wide character at `s` or `e`, clean up its partner.
            if s > 0 && self.cells[s].wide == CellWide::SpacerTail {
                self.cells[s - 1] = Cell::blank(style);
            }
            if e < len && self.cells[e].wide == CellWide::SpacerTail {
                self.cells[e] = Cell::blank(style);
            }
            for cell in &mut self.cells[s..e] {
                *cell = Cell::blank(style);
            }
            self.dirty = true;
        }
    }

    /// Trims trailing default-empty cells and returns the count of meaningful cells.
    fn content_len(&self) -> usize {
        let mut end = self.cells.len();
        while end > 0 {
            let cell = &self.cells[end - 1];
            if cell.primary == 0
                && cell.wide == CellWide::Narrow
                && cell.style.bg_color.is_none()
                && cell.hyperlink_id == 0
            {
                end -= 1;
            } else {
                break;
            }
        }
        end
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SavedCursor {
    pub x: u16,
    pub y: u16,
    pub style: CellStyle,
    pub origin_mode: bool,
    pub pending_wrap: bool,
    pub hyperlink_id: u32,
}

#[derive(Debug, Default)]
pub(crate) struct HyperlinkTable {
    uris: Vec<String>,
}

impl HyperlinkTable {
    pub fn intern(&mut self, uri: &str) -> u32 {
        if uri.is_empty() {
            return 0;
        }
        if let Some(pos) = self.uris.iter().rposition(|u| u == uri) {
            return (pos + 1) as u32;
        }
        if self.uris.len() >= 4096 {
            // Prevent unbounded growth on long-lived sessions; keep table bounded.
            self.uris.clear();
        }
        self.uris.push(uri.to_string());
        self.uris.len() as u32
    }

    pub fn get(&self, id: u32) -> Option<&str> {
        if id == 0 {
            return None;
        }
        self.uris.get((id - 1) as usize).map(String::as_str)
    }

    pub fn clear(&mut self) {
        self.uris.clear();
    }
}

#[derive(Debug)]
pub(crate) struct ScreenBuffer {
    pub cols: u16,
    pub rows: u16,
    pub scrollback: VecDeque<Row>,
    pub active: Vec<Row>,
    pub max_scrollback_bytes: usize,
    pub viewport_offset_from_bottom: usize,
    pub cursor_x: u16,
    pub cursor_y: u16,
    pub pending_wrap: bool,
    pub scroll_top: u16,
    pub scroll_bottom: u16,
    pub style: CellStyle,
    pub current_hyperlink_id: u32,
    pub saved_cursor: Option<SavedCursor>,
    pub next_abs_line: u64,
    pub generation: u64,
    pub full_dirty: bool,
}

impl ScreenBuffer {
    pub fn new(cols: u16, rows: u16, max_scrollback_bytes: usize) -> Self {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let mut active = Vec::with_capacity(rows as usize);
        for i in 0..rows {
            active.push(Row::new(cols, CellStyle::default(), i as u64));
        }
        Self {
            cols,
            rows,
            scrollback: VecDeque::new(),
            active,
            max_scrollback_bytes,
            viewport_offset_from_bottom: 0,
            cursor_x: 0,
            cursor_y: 0,
            pending_wrap: false,
            scroll_top: 0,
            scroll_bottom: rows.saturating_sub(1),
            style: CellStyle::default(),
            current_hyperlink_id: 0,
            saved_cursor: None,
            next_abs_line: rows as u64,
            generation: 1,
            full_dirty: true,
        }
    }

    pub fn mark_dirty(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }

    pub fn mark_full_dirty(&mut self) {
        self.full_dirty = true;
        for row in &mut self.active {
            row.dirty = true;
        }
        self.mark_dirty();
    }

    fn alloc_abs_line(&mut self) -> u64 {
        let id = self.next_abs_line;
        self.next_abs_line = self.next_abs_line.saturating_add(1);
        id
    }

    pub fn cursor_abs_line(&self) -> u64 {
        self.active
            .get(self.cursor_y as usize)
            .map(|r| r.abs_line)
            .unwrap_or(0)
    }

    pub fn oldest_abs_line(&self) -> u64 {
        self.scrollback
            .front()
            .or_else(|| self.active.first())
            .map(|r| r.abs_line)
            .unwrap_or(0)
    }

    pub fn viewport_top_abs_line(&self) -> u64 {
        let top_idx = self.viewport_top_screen_row();
        self.screen_row(top_idx).map(|r| r.abs_line).unwrap_or(0)
    }

    pub fn total_rows(&self) -> usize {
        self.scrollback.len() + self.active.len()
    }

    pub fn scrollback_rows(&self) -> usize {
        self.scrollback.len()
    }

    pub fn viewport_top_screen_row(&self) -> usize {
        let max_offset = self.scrollback.len();
        let offset_from_bottom = self.viewport_offset_from_bottom.min(max_offset);
        max_offset.saturating_sub(offset_from_bottom)
    }

    pub fn scrollbar(&self) -> TerminalScrollbar {
        let total = self.total_rows();
        let len = self.rows as usize;
        let offset = self.viewport_top_screen_row();
        TerminalScrollbar { total, offset, len }
    }

    pub fn screen_row(&self, screen_y: usize) -> Option<&Row> {
        let sb_len = self.scrollback.len();
        if screen_y < sb_len {
            self.scrollback.get(screen_y)
        } else {
            self.active.get(screen_y - sb_len)
        }
    }

    pub fn viewport_row(&self, viewport_y: usize) -> Option<&Row> {
        let screen_y = self.viewport_top_screen_row() + viewport_y;
        self.screen_row(screen_y)
    }

    pub fn scroll_viewport_bottom(&mut self) {
        if self.viewport_offset_from_bottom != 0 {
            self.viewport_offset_from_bottom = 0;
            self.mark_full_dirty();
        }
    }

    pub fn scroll_viewport_delta(&mut self, delta: isize) {
        let max_offset = self.scrollback.len();
        // Negative delta scrolls UP (toward older history -> increases offset_from_bottom).
        // Positive delta scrolls DOWN (toward bottom -> decreases offset_from_bottom).
        let current = self.viewport_offset_from_bottom as i128;
        let next = (current - delta as i128).clamp(0, max_offset as i128) as usize;
        if next != self.viewport_offset_from_bottom {
            self.viewport_offset_from_bottom = next;
            self.mark_full_dirty();
        }
    }

    fn max_scrollback_rows(&self) -> usize {
        if self.max_scrollback_bytes == 0 {
            return 0;
        }
        let effective_bytes = self.max_scrollback_bytes.max(MIN_ENABLED_SCROLLBACK_BYTES);
        let bytes_per_row = (self.cols as usize).max(1) * 8;
        (effective_bytes / bytes_per_row).max(1)
    }

    fn enforce_scrollback_limit(&mut self) {
        let max_rows = self.max_scrollback_rows();
        while self.scrollback.len() > max_rows {
            self.scrollback.pop_front();
        }
        if self.viewport_offset_from_bottom > self.scrollback.len() {
            self.viewport_offset_from_bottom = self.scrollback.len();
        }
    }

    pub fn bce_style(&self) -> CellStyle {
        CellStyle {
            bg_color: self.style.bg_color,
            ..CellStyle::default()
        }
    }

    /// Writes a printable Unicode character to the grid at the current cursor position.
    pub fn put_char(&mut self, ch: char, wraparound: bool) {
        let width = char_display_width(ch);

        // Zero-width combining mark attaches to the previously written cell.
        if width == 0 && is_zero_width_combining(ch) {
            if let Some((prev_x, prev_y)) = self.previous_cell_coord() {
                if let Some(row) = self.active.get_mut(prev_y as usize) {
                    let target_x =
                        if row.cells[prev_x as usize].wide == CellWide::SpacerTail && prev_x > 0 {
                            prev_x - 1
                        } else {
                            prev_x
                        };
                    if let Some(cell) = row.cells.get_mut(target_x as usize) {
                        cell.push_combining(ch as u32);
                        row.dirty = true;
                        self.mark_dirty();
                    }
                }
            }
            return;
        }

        if width == 0 {
            return;
        }

        let cols = self.cols;
        if self.pending_wrap {
            if wraparound {
                if let Some(row) = self.active.get_mut(self.cursor_y as usize) {
                    row.wrapped = true;
                }
                self.cursor_x = 0;
                self.line_feed();
            }
            self.pending_wrap = false;
        }

        if width == 2 && cols >= 2 {
            // If wide char doesn't fit in the last column, wrap to next line.
            if self.cursor_x + 1 >= cols {
                if wraparound {
                    let y = self.cursor_y as usize;
                    let blank = CellStyle {
                        bg_color: self.style.bg_color,
                        ..CellStyle::default()
                    };
                    if let Some(row) = self.active.get_mut(y) {
                        row.cells[self.cursor_x as usize] = Cell {
                            primary: 0,
                            extra: None,
                            style: blank,
                            wide: CellWide::SpacerHead,
                            hyperlink_id: 0,
                        };
                        row.wrapped = true;
                        row.dirty = true;
                    }
                    self.cursor_x = 0;
                    self.line_feed();
                } else {
                    self.cursor_x = cols.saturating_sub(2);
                }
            }

            let y = self.cursor_y as usize;
            let x = self.cursor_x as usize;
            let style = self.style;
            let hyperlink_id = self.current_hyperlink_id;
            if let Some(row) = self.active.get_mut(y) {
                clear_overlapping_wide(row, x);
                clear_overlapping_wide(row, x + 1);
                row.cells[x] = Cell {
                    primary: ch as u32,
                    extra: None,
                    style,
                    wide: CellWide::Wide,
                    hyperlink_id,
                };
                row.cells[x + 1] = Cell {
                    primary: 0,
                    extra: None,
                    style,
                    wide: CellWide::SpacerTail,
                    hyperlink_id,
                };
                row.dirty = true;
            }
            if self.cursor_x + 2 >= cols {
                self.cursor_x = cols - 1;
                self.pending_wrap = true;
            } else {
                self.cursor_x += 2;
            }
        } else {
            let y = self.cursor_y as usize;
            let x = (self.cursor_x as usize).min(cols as usize - 1);
            let style = self.style;
            let hyperlink_id = self.current_hyperlink_id;
            if let Some(row) = self.active.get_mut(y) {
                clear_overlapping_wide(row, x);
                row.cells[x] = Cell {
                    primary: ch as u32,
                    extra: None,
                    style,
                    wide: CellWide::Narrow,
                    hyperlink_id,
                };
                row.dirty = true;
            }
            if self.cursor_x + 1 >= cols {
                self.cursor_x = cols - 1;
                self.pending_wrap = true;
            } else {
                self.cursor_x += 1;
            }
        }

        self.mark_dirty();
    }

    fn previous_cell_coord(&self) -> Option<(u16, u16)> {
        if self.pending_wrap {
            Some((self.cursor_x, self.cursor_y))
        } else if self.cursor_x > 0 {
            Some((self.cursor_x - 1, self.cursor_y))
        } else {
            None
        }
    }

    pub fn carriage_return(&mut self) {
        self.cursor_x = 0;
        self.pending_wrap = false;
        self.mark_dirty();
    }

    pub fn backspace(&mut self) {
        self.pending_wrap = false;
        if self.cursor_x > 0 {
            self.cursor_x -= 1;
            self.mark_dirty();
        }
    }

    pub fn tab(&mut self) {
        self.pending_wrap = false;
        let next = ((self.cursor_x / 8) + 1) * 8;
        self.cursor_x = next.min(self.cols.saturating_sub(1));
        self.mark_dirty();
    }

    pub fn line_feed(&mut self) {
        self.pending_wrap = false;
        if self.cursor_y == self.scroll_bottom {
            self.scroll_up_region(1);
        } else if self.cursor_y + 1 < self.rows {
            self.cursor_y += 1;
            self.mark_dirty();
        }
    }

    pub fn reverse_index(&mut self) {
        self.pending_wrap = false;
        if self.cursor_y == self.scroll_top {
            self.scroll_down_region(1);
        } else if self.cursor_y > 0 {
            self.cursor_y -= 1;
            self.mark_dirty();
        }
    }

    pub fn scroll_up_region(&mut self, count: usize) {
        let top = self.scroll_top as usize;
        let bottom = (self.scroll_bottom as usize).min(self.active.len().saturating_sub(1));
        if top > bottom || count == 0 {
            return;
        }
        let region_len = bottom - top + 1;
        let n = count.min(region_len);
        let push_to_scrollback = top == 0
            && bottom == self.active.len().saturating_sub(1)
            && self.max_scrollback_bytes > 0;
        let blank_style = self.bce_style();

        for _ in 0..n {
            let removed = self.active.remove(top);
            if push_to_scrollback {
                self.scrollback.push_back(removed);
                if self.viewport_offset_from_bottom > 0 {
                    self.viewport_offset_from_bottom =
                        self.viewport_offset_from_bottom.saturating_add(1);
                }
            }
            let abs = self.alloc_abs_line();
            self.active
                .insert(bottom, Row::new(self.cols, blank_style, abs));
        }

        if push_to_scrollback {
            self.enforce_scrollback_limit();
        }
        for row in &mut self.active[top..=bottom] {
            row.dirty = true;
        }
        self.mark_full_dirty();
    }

    pub fn scroll_down_region(&mut self, count: usize) {
        let top = self.scroll_top as usize;
        let bottom = (self.scroll_bottom as usize).min(self.active.len().saturating_sub(1));
        if top > bottom || count == 0 {
            return;
        }
        let region_len = bottom - top + 1;
        let n = count.min(region_len);
        let blank_style = self.bce_style();

        for _ in 0..n {
            self.active.remove(bottom);
            let abs = self.alloc_abs_line();
            self.active
                .insert(top, Row::new(self.cols, blank_style, abs));
        }
        for row in &mut self.active[top..=bottom] {
            row.dirty = true;
        }
        self.mark_full_dirty();
    }

    pub fn insert_lines(&mut self, count: usize) {
        if self.cursor_y < self.scroll_top || self.cursor_y > self.scroll_bottom {
            return;
        }
        let saved_top = self.scroll_top;
        self.scroll_top = self.cursor_y;
        self.scroll_down_region(count);
        self.scroll_top = saved_top;
        self.cursor_x = 0;
        self.pending_wrap = false;
    }

    pub fn delete_lines(&mut self, count: usize) {
        if self.cursor_y < self.scroll_top || self.cursor_y > self.scroll_bottom {
            return;
        }
        let saved_top = self.scroll_top;
        self.scroll_top = self.cursor_y;
        let top = self.scroll_top as usize;
        let bottom = (self.scroll_bottom as usize).min(self.active.len().saturating_sub(1));
        let region_len = bottom.saturating_sub(top) + 1;
        let n = count.min(region_len);
        let blank_style = self.bce_style();
        for _ in 0..n {
            self.active.remove(top);
            let abs = self.alloc_abs_line();
            self.active
                .insert(bottom, Row::new(self.cols, blank_style, abs));
        }
        self.scroll_top = saved_top;
        self.cursor_x = 0;
        self.pending_wrap = false;
        self.mark_full_dirty();
    }

    pub fn insert_chars(&mut self, count: usize) {
        let cols = self.cols as usize;
        let x = (self.cursor_x as usize).min(cols);
        let blank = self.bce_style();
        if let Some(row) = self.active.get_mut(self.cursor_y as usize) {
            let n = count.min(cols.saturating_sub(x));
            if n == 0 {
                return;
            }
            clear_overlapping_wide(row, x);
            for _ in 0..n {
                row.cells.pop();
                row.cells.insert(x, Cell::blank(blank));
            }
            row.dirty = true;
            self.mark_dirty();
        }
    }

    pub fn delete_chars(&mut self, count: usize) {
        let cols = self.cols as usize;
        let x = (self.cursor_x as usize).min(cols);
        let blank = self.bce_style();
        if let Some(row) = self.active.get_mut(self.cursor_y as usize) {
            let n = count.min(cols.saturating_sub(x));
            if n == 0 {
                return;
            }
            clear_overlapping_wide(row, x);
            for _ in 0..n {
                row.cells.remove(x);
                row.cells.push(Cell::blank(blank));
            }
            row.dirty = true;
            self.mark_dirty();
        }
    }

    pub fn erase_chars(&mut self, count: usize) {
        let x = self.cursor_x as usize;
        let blank = self.bce_style();
        if let Some(row) = self.active.get_mut(self.cursor_y as usize) {
            row.clear_range(x, x.saturating_add(count), blank);
            self.mark_dirty();
        }
    }

    pub fn erase_in_line(&mut self, mode: u16) {
        let x = self.cursor_x as usize;
        let cols = self.cols as usize;
        let blank = self.bce_style();
        if let Some(row) = self.active.get_mut(self.cursor_y as usize) {
            match mode {
                0 => {
                    row.clear_range(x, cols, blank);
                    row.wrapped = false;
                }
                1 => row.clear_range(0, (x + 1).min(cols), blank),
                2 => row.clear(blank),
                _ => return,
            }
            self.mark_dirty();
        }
    }

    pub fn erase_in_display(&mut self, mode: u16) {
        let y = self.cursor_y as usize;
        let x = self.cursor_x as usize;
        let cols = self.cols as usize;
        let rows = self.active.len();
        let blank = self.bce_style();
        match mode {
            0 => {
                if let Some(row) = self.active.get_mut(y) {
                    row.clear_range(x, cols, blank);
                    row.wrapped = false;
                }
                for row in self.active.iter_mut().skip(y + 1) {
                    row.clear(blank);
                }
            }
            1 => {
                for row in self.active.iter_mut().take(y) {
                    row.clear(blank);
                }
                if let Some(row) = self.active.get_mut(y) {
                    row.clear_range(0, (x + 1).min(cols), blank);
                }
            }
            2 => {
                for row in &mut self.active[..rows] {
                    row.clear(blank);
                }
            }
            3 => {
                self.scrollback.clear();
                self.viewport_offset_from_bottom = 0;
            }
            _ => return,
        }
        self.mark_full_dirty();
    }

    pub fn set_scroll_region(&mut self, top_1based: u16, bottom_1based: u16, origin_mode: bool) {
        let top = top_1based
            .saturating_sub(1)
            .min(self.rows.saturating_sub(1));
        let bottom = if bottom_1based == 0 {
            self.rows.saturating_sub(1)
        } else {
            bottom_1based
                .saturating_sub(1)
                .min(self.rows.saturating_sub(1))
        };
        if top < bottom {
            self.scroll_top = top;
            self.scroll_bottom = bottom;
            self.cursor_x = 0;
            self.cursor_y = if origin_mode { top } else { 0 };
            self.pending_wrap = false;
            self.mark_dirty();
        }
    }

    pub fn set_cursor_pos(&mut self, row_1based: u16, col_1based: u16, origin_mode: bool) {
        let col = col_1based
            .saturating_sub(1)
            .min(self.cols.saturating_sub(1));
        let row = if origin_mode {
            self.scroll_top
                .saturating_add(row_1based.saturating_sub(1))
                .min(self.scroll_bottom)
        } else {
            row_1based
                .saturating_sub(1)
                .min(self.rows.saturating_sub(1))
        };
        self.cursor_x = col;
        self.cursor_y = row;
        self.pending_wrap = false;
        self.mark_dirty();
    }

    pub fn save_cursor(&mut self, origin_mode: bool) {
        self.saved_cursor = Some(SavedCursor {
            x: self.cursor_x,
            y: self.cursor_y,
            style: self.style,
            origin_mode,
            pending_wrap: self.pending_wrap,
            hyperlink_id: self.current_hyperlink_id,
        });
    }

    pub fn restore_cursor(&mut self) -> Option<bool> {
        let saved = self.saved_cursor.clone()?;
        self.cursor_x = saved.x.min(self.cols.saturating_sub(1));
        self.cursor_y = saved.y.min(self.rows.saturating_sub(1));
        self.style = saved.style;
        self.pending_wrap = saved.pending_wrap;
        self.current_hyperlink_id = saved.hyperlink_id;
        self.mark_dirty();
        Some(saved.origin_mode)
    }

    pub fn clear_all(&mut self) {
        self.scrollback.clear();
        self.viewport_offset_from_bottom = 0;
        let blank = CellStyle::default();
        for row in &mut self.active {
            row.clear(blank);
        }
        self.cursor_x = 0;
        self.cursor_y = 0;
        self.pending_wrap = false;
        self.scroll_top = 0;
        self.scroll_bottom = self.rows.saturating_sub(1);
        self.style = CellStyle::default();
        self.current_hyperlink_id = 0;
        self.saved_cursor = None;
        self.mark_full_dirty();
    }

    /// Resizes the screen buffer, reflowing wrapped lines when `reflow` is true (primary screen).
    pub fn resize(&mut self, new_cols: u16, new_rows: u16, reflow: bool) {
        let new_cols = new_cols.max(1);
        let new_rows = new_rows.max(1);
        if new_cols == self.cols && new_rows == self.rows {
            return;
        }

        if !reflow {
            self.resize_no_reflow(new_cols, new_rows);
            return;
        }

        let sb_len = self.scrollback.len();
        let cursor_global_row = sb_len + self.cursor_y as usize;
        let cursor_col = self.cursor_x as usize;

        // Collect all rows into a flat list.
        let mut all_rows: Vec<Row> = Vec::with_capacity(sb_len + self.active.len());
        all_rows.extend(self.scrollback.drain(..));
        all_rows.extend(self.active.drain(..));

        // Trim trailing completely blank active rows below the cursor so shrinking/expanding
        // preserves active content cleanly at the bottom.
        let mut last_nonempty = cursor_global_row;
        for (idx, row) in all_rows.iter().enumerate() {
            if row.content_len() > 0 {
                last_nonempty = last_nonempty.max(idx);
            }
        }
        all_rows.truncate(last_nonempty + 1);

        // Reflow logical lines (runs of rows joined by `wrapped == true`).
        let mut reflowed: Vec<Row> = Vec::with_capacity(all_rows.len());
        let mut new_cursor_row: usize = 0;
        let mut new_cursor_col: usize = 0;

        let mut i = 0;
        while i < all_rows.len() {
            let start_i = i;
            let mut logical_cells: Vec<Cell> = Vec::new();
            let mut cursor_offset_in_line: Option<usize> = None;
            let base_abs_line = all_rows[i].abs_line;

            loop {
                let row = &all_rows[i];
                let row_is_cursor = i == cursor_global_row;
                let row_len = if row.wrapped {
                    row.cells.len()
                } else {
                    let content = row.content_len();
                    if row_is_cursor {
                        content.max(cursor_col)
                    } else {
                        content
                    }
                };
                if row_is_cursor {
                    cursor_offset_in_line = Some(logical_cells.len() + cursor_col);
                }
                for cell in row.cells.iter().take(row_len) {
                    if cell.wide != CellWide::SpacerHead {
                        logical_cells.push(cell.clone());
                    }
                }
                let was_wrapped = row.wrapped;
                i += 1;
                if !was_wrapped || i >= all_rows.len() {
                    break;
                }
            }

            // Re-wrap logical_cells into rows of width `new_cols`.
            let line_start_row = reflowed.len();
            let mut cur_row = Row::new(new_cols, CellStyle::default(), base_abs_line);
            let mut col = 0usize;
            let mut src_idx = 0usize;
            let mut cursor_placed = false;

            while src_idx < logical_cells.len() {
                if cursor_offset_in_line == Some(src_idx) {
                    new_cursor_row = reflowed.len();
                    new_cursor_col = col.min(new_cols as usize - 1);
                    cursor_placed = true;
                }

                let cell = &logical_cells[src_idx];
                if cell.wide == CellWide::SpacerTail {
                    src_idx += 1;
                    continue;
                }

                if cell.wide == CellWide::Wide && new_cols >= 2 {
                    if col + 1 >= new_cols as usize {
                        cur_row.cells[col] = Cell {
                            primary: 0,
                            extra: None,
                            style: CellStyle::default(),
                            wide: CellWide::SpacerHead,
                            hyperlink_id: 0,
                        };
                        cur_row.wrapped = true;
                        reflowed.push(cur_row);
                        let abs = self.alloc_abs_line();
                        cur_row = Row::new(new_cols, CellStyle::default(), abs);
                        col = 0;
                    }
                    cur_row.cells[col] = cell.clone();
                    let tail_style = cell.style;
                    let tail_link = cell.hyperlink_id;
                    cur_row.cells[col + 1] = Cell {
                        primary: 0,
                        extra: None,
                        style: tail_style,
                        wide: CellWide::SpacerTail,
                        hyperlink_id: tail_link,
                    };
                    col += 2;
                    src_idx += 1;
                    if src_idx < logical_cells.len()
                        && logical_cells[src_idx].wide == CellWide::SpacerTail
                    {
                        src_idx += 1;
                    }
                } else {
                    if col >= new_cols as usize {
                        cur_row.wrapped = true;
                        reflowed.push(cur_row);
                        let abs = self.alloc_abs_line();
                        cur_row = Row::new(new_cols, CellStyle::default(), abs);
                        col = 0;
                    }
                    let mut single = cell.clone();
                    if single.wide == CellWide::Wide && new_cols == 1 {
                        single.wide = CellWide::Narrow;
                    }
                    cur_row.cells[col] = single;
                    col += 1;
                    src_idx += 1;
                }
            }

            if let Some(c_off) = cursor_offset_in_line {
                if !cursor_placed {
                    if col >= new_cols as usize && c_off >= logical_cells.len() {
                        new_cursor_row = reflowed.len();
                        new_cursor_col = new_cols as usize - 1;
                    } else {
                        new_cursor_row = reflowed.len();
                        new_cursor_col = col.min(new_cols as usize - 1);
                    }
                }
            } else if start_i == cursor_global_row {
                new_cursor_row = line_start_row;
                new_cursor_col = 0;
            }

            cur_row.wrapped = false;
            reflowed.push(cur_row);
        }

        while reflowed.len() < new_rows as usize {
            let abs = self.alloc_abs_line();
            reflowed.push(Row::new(new_cols, CellStyle::default(), abs));
        }

        let split = reflowed.len().saturating_sub(new_rows as usize);
        let active_rows = reflowed.split_off(split);
        self.scrollback = VecDeque::from(reflowed);
        self.active = active_rows;
        self.cols = new_cols;
        self.rows = new_rows;
        self.scroll_top = 0;
        self.scroll_bottom = new_rows.saturating_sub(1);
        self.cursor_y = new_cursor_row
            .saturating_sub(split)
            .min(new_rows.saturating_sub(1) as usize) as u16;
        self.cursor_x = new_cursor_col.min(new_cols.saturating_sub(1) as usize) as u16;
        self.pending_wrap = false;
        self.enforce_scrollback_limit();
        self.mark_full_dirty();
    }

    fn resize_no_reflow(&mut self, new_cols: u16, new_rows: u16) {
        for row in &mut self.active {
            row.cells.resize(new_cols as usize, Cell::default());
            if let Some(last) = row.cells.last_mut() {
                if last.wide == CellWide::Wide {
                    *last = Cell::default();
                }
            }
            row.wrapped = false;
            row.dirty = true;
        }
        while self.active.len() < new_rows as usize {
            let abs = self.alloc_abs_line();
            self.active
                .push(Row::new(new_cols, CellStyle::default(), abs));
        }
        self.active.truncate(new_rows as usize);
        self.cols = new_cols;
        self.rows = new_rows;
        self.cursor_x = self.cursor_x.min(new_cols.saturating_sub(1));
        self.cursor_y = self.cursor_y.min(new_rows.saturating_sub(1));
        self.pending_wrap = false;
        self.scroll_top = 0;
        self.scroll_bottom = new_rows.saturating_sub(1);
        self.mark_full_dirty();
    }

    /// Formats a screen or viewport coordinate selection as plain text or VT ANSI text.
    pub fn format_selection(
        &self,
        start: (u16, u32),
        end: (u16, u32),
        viewport_coords: bool,
        rectangle: bool,
        ansi: bool,
        unwrap: bool,
    ) -> Result<String, Error> {
        let base_y = if viewport_coords {
            self.viewport_top_screen_row()
        } else {
            0
        };
        let total = self.total_rows();
        if total == 0 || self.cols == 0 {
            return Ok(String::new());
        }

        let s_y = base_y + start.1 as usize;
        let e_y = base_y + end.1 as usize;
        if s_y >= total || e_y >= total {
            return Err(Error::OutOfBounds);
        }

        let ((mut start_x, start_y), (mut end_x, end_y)) = if (s_y, start.0) <= (e_y, end.0) {
            ((start.0 as usize, s_y), (end.0 as usize, e_y))
        } else {
            ((end.0 as usize, e_y), (start.0 as usize, s_y))
        };

        let max_col = self.cols.saturating_sub(1) as usize;
        start_x = start_x.min(max_col);
        end_x = end_x.min(max_col);

        let mut lines: Vec<(String, bool)> = Vec::new();
        let mut active_style = CellStyle::default();

        for row_idx in start_y..=end_y {
            let Some(row) = self.screen_row(row_idx) else {
                continue;
            };
            let mut col_start = if rectangle || row_idx == start_y {
                start_x
            } else {
                0
            };
            let mut col_end = if rectangle || row_idx == end_y {
                end_x
            } else {
                max_col
            };
            if col_start > col_end {
                std::mem::swap(&mut col_start, &mut col_end);
            }

            // Wide char boundary expansion: if selection starts on a SpacerTail,
            // include its Wide head immediately to the left.
            if col_start > 0
                && row
                    .cells
                    .get(col_start)
                    .is_some_and(|c| c.wide == CellWide::SpacerTail)
            {
                col_start -= 1;
            }
            // If selection ends on a Wide head, include its SpacerTail (no-op visually,
            // keeps logical range consistent).
            if col_end + 1 < row.cells.len()
                && row
                    .cells
                    .get(col_end)
                    .is_some_and(|c| c.wide == CellWide::Wide)
            {
                col_end += 1;
            }

            let joined_to_next = unwrap && !rectangle && row_idx < end_y && row.wrapped;

            // Find last meaningful cell if we are NOT soft-wrapped into next line.
            let mut effective_end = col_end.min(row.cells.len().saturating_sub(1));
            if !joined_to_next {
                let mut trimmed = None;
                for c in (col_start..=effective_end).rev() {
                    let cell = &row.cells[c];
                    let has_content = match cell.wide {
                        CellWide::SpacerTail => true,
                        CellWide::SpacerHead => false,
                        CellWide::Wide => cell.primary != 0,
                        CellWide::Narrow => {
                            cell.primary != 0 || (ansi && cell.style.bg_color.is_some())
                        }
                    };
                    if has_content {
                        trimmed = Some(c);
                        break;
                    }
                }
                match trimmed {
                    Some(last) => effective_end = last,
                    None => {
                        lines.push((String::new(), false));
                        continue;
                    }
                }
            }

            let mut segment = String::new();
            for c in col_start..=effective_end {
                let cell = &row.cells[c];
                if matches!(cell.wide, CellWide::SpacerTail | CellWide::SpacerHead) {
                    continue;
                }
                if ansi && cell.style != active_style {
                    emit_sgr_transition(&mut segment, &active_style, &cell.style);
                    active_style = cell.style;
                }
                cell.push_to_string(&mut segment);
            }

            if !joined_to_next && !ansi {
                let trimmed_len = segment.trim_end_matches(' ').len();
                segment.truncate(trimmed_len);
            }

            lines.push((segment, joined_to_next));
        }

        // Trim trailing completely empty lines (matching formatter.trim = true).
        while lines
            .last()
            .is_some_and(|(s, joined)| s.is_empty() && !*joined)
        {
            lines.pop();
        }

        let mut out = String::new();
        for (idx, (segment, joined)) in lines.iter().enumerate() {
            out.push_str(segment);
            if idx + 1 < lines.len() && !*joined {
                if ansi && !active_style.is_default() {
                    out.push_str("\x1b[0m");
                    active_style = CellStyle::default();
                }
                out.push('\n');
            }
        }
        if ansi && !active_style.is_default() {
            out.push_str("\x1b[0m");
        }
        Ok(out)
    }
}

fn clear_overlapping_wide(row: &mut Row, x: usize) {
    if x >= row.cells.len() {
        return;
    }
    match row.cells[x].wide {
        CellWide::Wide => {
            if x + 1 < row.cells.len() && row.cells[x + 1].wide == CellWide::SpacerTail {
                row.cells[x + 1] = Cell::default();
            }
        }
        CellWide::SpacerTail => {
            if x > 0 && row.cells[x - 1].wide == CellWide::Wide {
                row.cells[x - 1] = Cell::default();
            }
        }
        _ => {}
    }
}

fn emit_sgr_transition(out: &mut String, _from: &CellStyle, to: &CellStyle) {
    if to.is_default() {
        out.push_str("\x1b[0m");
        return;
    }
    out.push_str("\x1b[0");
    if to.bold {
        out.push_str(";1");
    }
    if to.faint {
        out.push_str(";2");
    }
    if to.italic {
        out.push_str(";3");
    }
    if to.underlined {
        out.push_str(";4");
    }
    if to.blink {
        out.push_str(";5");
    }
    if to.inverse {
        out.push_str(";7");
    }
    if to.invisible {
        out.push_str(";8");
    }
    if to.strikethrough {
        out.push_str(";9");
    }
    if to.overline {
        out.push_str(";53");
    }
    if let Some(fg) = to.fg_color {
        match fg {
            CellColor::Palette(idx) if idx < 8 => {
                let _ = write!(out, ";{}", 30 + idx);
            }
            CellColor::Palette(idx) if idx < 16 => {
                let _ = write!(out, ";{}", 90 + (idx - 8));
            }
            CellColor::Palette(idx) => {
                let _ = write!(out, ";38;5;{idx}");
            }
            CellColor::Rgb(rgb) => {
                let _ = write!(out, ";38;2;{};{};{}", rgb.r, rgb.g, rgb.b);
            }
        }
    }
    if let Some(bg) = to.bg_color {
        match bg {
            CellColor::Palette(idx) if idx < 8 => {
                let _ = write!(out, ";{}", 40 + idx);
            }
            CellColor::Palette(idx) if idx < 16 => {
                let _ = write!(out, ";{}", 100 + (idx - 8));
            }
            CellColor::Palette(idx) => {
                let _ = write!(out, ";48;5;{idx}");
            }
            CellColor::Rgb(rgb) => {
                let _ = write!(out, ";48;2;{};{};{}", rgb.r, rgb.g, rgb.b);
            }
        }
    }
    out.push('m');
}

// ─── RenderState & Row/Cell Iterators ───────────────────────────────────────

#[derive(Debug, Clone)]
pub(crate) struct RenderRowSnapshot {
    pub cells: Vec<Cell>,
    pub dirty: bool,
}

/// Snapshot of the terminal's visible viewport used for rendering.
pub struct RenderState {
    cols: u16,
    rows: u16,
    dirty: Dirty,
    cursor_visible: bool,
    cursor_blinking: bool,
    cursor_style: CursorVisualStyle,
    cursor_viewport: Option<CursorViewport>,
    colors: RenderColors,
    snapshot_rows: Vec<RenderRowSnapshot>,
    last_generation: u64,
    last_screen_is_alt: bool,
}

impl RenderState {
    pub fn new() -> Result<Self, Error> {
        Ok(Self {
            cols: 0,
            rows: 0,
            dirty: Dirty::Full,
            cursor_visible: true,
            cursor_blinking: false,
            cursor_style: CursorVisualStyle::Block,
            cursor_viewport: None,
            colors: RenderColors {
                background: super::types::DEFAULT_BACKGROUND,
                foreground: super::types::DEFAULT_FOREGROUND,
                cursor: None,
                palette: super::types::default_xterm_palette(),
            },
            snapshot_rows: Vec::new(),
            last_generation: 0,
            last_screen_is_alt: false,
        })
    }

    pub fn update(&mut self, terminal: &super::Terminal) -> Result<(), Error> {
        let screen = terminal.active_buffer();
        let is_alt = terminal.is_alternate_screen();
        let changed = self.last_generation != screen.generation
            || self.last_screen_is_alt != is_alt
            || self.cols != screen.cols
            || self.rows != screen.rows;

        if changed {
            let full = screen.full_dirty
                || self.last_screen_is_alt != is_alt
                || self.cols != screen.cols
                || self.rows != screen.rows;
            self.dirty = if full { Dirty::Full } else { Dirty::Partial };
        }

        self.cols = screen.cols;
        self.rows = screen.rows;
        self.cursor_visible = terminal.cursor_visible();
        self.cursor_blinking = terminal.cursor_blinking();
        self.cursor_style = terminal.cursor_visual_style();
        self.colors = terminal.render_colors();

        // Cursor is in viewport iff its screen row falls within [viewport_top, viewport_top + rows).
        let cursor_screen_y = screen.scrollback.len() + screen.cursor_y as usize;
        let vp_top = screen.viewport_top_screen_row();
        if cursor_screen_y >= vp_top && cursor_screen_y < vp_top + screen.rows as usize {
            let y = (cursor_screen_y - vp_top) as u16;
            let x = screen.cursor_x.min(screen.cols.saturating_sub(1));
            let wide_tail = screen
                .active
                .get(screen.cursor_y as usize)
                .and_then(|r| r.cells.get(x as usize))
                .is_some_and(|c| c.wide == CellWide::SpacerTail);
            self.cursor_viewport = Some(CursorViewport { x, y, wide_tail });
        } else {
            self.cursor_viewport = None;
        }

        self.snapshot_rows.clear();
        self.snapshot_rows.reserve(screen.rows as usize);
        for vy in 0..screen.rows as usize {
            if let Some(row) = screen.viewport_row(vy) {
                self.snapshot_rows.push(RenderRowSnapshot {
                    cells: row.cells.clone(),
                    dirty: changed || row.dirty,
                });
            } else {
                self.snapshot_rows.push(RenderRowSnapshot {
                    cells: vec![Cell::default(); screen.cols as usize],
                    dirty: true,
                });
            }
        }

        self.last_generation = screen.generation;
        self.last_screen_is_alt = is_alt;
        Ok(())
    }

    pub fn cols(&self) -> Result<u16, Error> {
        Ok(self.cols)
    }

    pub fn rows(&self) -> Result<u16, Error> {
        Ok(self.rows)
    }

    pub fn dirty(&self) -> Result<Dirty, Error> {
        Ok(self.dirty)
    }

    pub fn cursor_visible(&self) -> Result<bool, Error> {
        Ok(self.cursor_visible)
    }

    pub fn cursor_blinking(&self) -> Result<bool, Error> {
        Ok(self.cursor_blinking)
    }

    pub fn cursor_visual_style(&self) -> Result<CursorVisualStyle, Error> {
        Ok(self.cursor_style)
    }

    pub fn cursor_viewport(&self) -> Result<Option<CursorViewport>, Error> {
        Ok(self.cursor_viewport)
    }

    pub fn colors(&self) -> Result<RenderColors, Error> {
        Ok(self.colors)
    }

    pub fn set_dirty(&mut self, dirty: Dirty) -> Result<(), Error> {
        self.dirty = dirty;
        if dirty == Dirty::Clean {
            for row in &mut self.snapshot_rows {
                row.dirty = false;
            }
        }
        Ok(())
    }

    pub fn populate_row_iterator<'a>(
        &'a self,
        iterator: &'a mut RowIterator,
    ) -> Result<RowIter<'a>, Error> {
        iterator.index = None;
        Ok(RowIter {
            state: self,
            iterator,
        })
    }
}

/// Reusable row cursor state for iterating [`RenderState`] rows.
#[derive(Debug, Default)]
pub struct RowIterator {
    index: Option<usize>,
}

impl RowIterator {
    pub fn new() -> Result<Self, Error> {
        Ok(Self { index: None })
    }
}

/// Active iterator over viewport rows in a [`RenderState`].
pub struct RowIter<'a> {
    state: &'a RenderState,
    iterator: &'a mut RowIterator,
}

impl<'a> RowIter<'a> {
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> bool {
        let next_idx = match self.iterator.index {
            None => 0,
            Some(i) => i + 1,
        };
        if next_idx < self.state.snapshot_rows.len() {
            self.iterator.index = Some(next_idx);
            true
        } else {
            false
        }
    }

    pub fn dirty(&self) -> Result<bool, Error> {
        let idx = self.iterator.index.ok_or(Error::InvalidValue)?;
        Ok(self.state.snapshot_rows[idx].dirty)
    }

    pub fn populate_cells<'b>(&'b self, cells: &'b mut RowCells) -> Result<RowCellIter<'b>, Error> {
        let idx = self.iterator.index.ok_or(Error::InvalidValue)?;
        cells.index = None;
        Ok(RowCellIter {
            row: &self.state.snapshot_rows[idx],
            palette: &self.state.colors.palette,
            cells,
        })
    }
}

/// Reusable cell cursor state for iterating cells within a row.
#[derive(Debug, Default)]
pub struct RowCells {
    index: Option<usize>,
}

impl RowCells {
    pub fn new() -> Result<Self, Error> {
        Ok(Self { index: None })
    }
}

/// Active iterator over cells in a single viewport row.
pub struct RowCellIter<'a> {
    row: &'a RenderRowSnapshot,
    palette: &'a [RgbColor; 256],
    cells: &'a mut RowCells,
}

impl<'a> RowCellIter<'a> {
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> bool {
        let next_idx = match self.cells.index {
            None => 0,
            Some(i) => i + 1,
        };
        if next_idx < self.row.cells.len() {
            self.cells.index = Some(next_idx);
            true
        } else {
            false
        }
    }

    pub fn select(&mut self, x: u16) -> Result<(), Error> {
        let idx = x as usize;
        if idx >= self.row.cells.len() {
            return Err(Error::OutOfBounds);
        }
        self.cells.index = Some(idx);
        Ok(())
    }

    fn current_cell(&self) -> Result<&Cell, Error> {
        let idx = self.cells.index.ok_or(Error::InvalidValue)?;
        self.row.cells.get(idx).ok_or(Error::OutOfBounds)
    }

    pub fn wide(&self) -> Result<CellWide, Error> {
        Ok(self.current_cell()?.wide)
    }

    pub fn has_hyperlink(&self) -> Result<bool, Error> {
        Ok(self.current_cell()?.hyperlink_id != 0)
    }

    pub fn style(&self) -> Result<CellStyle, Error> {
        Ok(self.current_cell()?.style)
    }

    pub fn content_bg_color(&self) -> Result<Option<CellColor>, Error> {
        Ok(self.current_cell()?.style.bg_color)
    }

    pub fn fg_color(&self) -> Result<Option<RgbColor>, Error> {
        let cell = self.current_cell()?;
        Ok(cell
            .style
            .fg_color
            .map(|c| resolve_cell_color(c, self.palette)))
    }

    pub fn bg_color(&self) -> Result<Option<RgbColor>, Error> {
        let cell = self.current_cell()?;
        Ok(cell
            .style
            .bg_color
            .map(|c| resolve_cell_color(c, self.palette)))
    }

    pub fn grapheme_len(&self) -> Result<u32, Error> {
        Ok(self.current_cell()?.grapheme_len())
    }

    pub fn graphemes(&self) -> Result<Vec<u32>, Error> {
        Ok(self.current_cell()?.graphemes())
    }

    pub fn graphemes_into(&self, out: &mut Vec<u32>) -> Result<(), Error> {
        self.current_cell()?.graphemes_into(out);
        Ok(())
    }
}

fn resolve_cell_color(color: CellColor, palette: &[RgbColor; 256]) -> RgbColor {
    match color {
        CellColor::Palette(idx) => palette[idx as usize],
        CellColor::Rgb(rgb) => rgb,
    }
}
