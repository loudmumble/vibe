use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};

use super::types::{
    KittyImageDescriptor, KittyImageFormat, KittyImagePlacement, KittyPlacementRenderInfo,
};

pub(crate) const KITTY_GRAPHICS_DEFAULT_STORAGE_LIMIT: usize = 64 * 1024 * 1024;
pub(crate) const KITTY_FINGERPRINT_SAMPLE_BYTES: usize = 4096;

#[derive(Debug, Clone)]
struct StoredImage {
    id: u32,
    width: u32,
    height: u32,
    format: KittyImageFormat,
    data: Vec<u8>,
    fingerprint: u64,
    sequence: u64,
}

#[derive(Debug, Clone)]
struct StoredPlacement {
    image_id: u32,
    placement_id: u32,
    /// Anchor position in absolute monotonic screen line coordinates (0 = first line ever).
    anchor_line: u64,
    anchor_col: u16,
    cols: u32,
    rows: u32,
    source_x: u32,
    source_y: u32,
    source_width: u32,
    source_height: u32,
    x_offset: u32,
    y_offset: u32,
    z: i32,
}

#[derive(Debug, Default)]
struct PendingChunk {
    params: HashMap<u8, String>,
    payload: Vec<u8>,
}

/// Result of processing a single Kitty Graphics APC (`ESC _ G ... ST`) command.
#[derive(Debug, Default)]
pub(crate) struct KittyCommandOutcome {
    pub response: Option<Vec<u8>>,
    pub advance_cursor: Option<(u16, u16)>,
}

/// Pure-Rust Kitty Graphics Protocol store for a terminal screen.
#[derive(Debug)]
pub(crate) struct KittyGraphicsStore {
    enabled: bool,
    storage_limit: usize,
    total_bytes: usize,
    next_image_id: u32,
    next_placement_id: u32,
    next_sequence: u64,
    images: HashMap<u32, StoredImage>,
    placements: BTreeMap<(u32, u32), StoredPlacement>,
    pending_chunk: Option<PendingChunk>,
}

impl Default for KittyGraphicsStore {
    fn default() -> Self {
        Self {
            enabled: false,
            storage_limit: KITTY_GRAPHICS_DEFAULT_STORAGE_LIMIT,
            total_bytes: 0,
            next_image_id: 1,
            next_placement_id: 1,
            next_sequence: 1,
            images: HashMap::new(),
            placements: BTreeMap::new(),
            pending_chunk: None,
        }
    }
}

impl KittyGraphicsStore {
    pub fn enable(&mut self, storage_limit: usize) {
        self.enabled = true;
        self.storage_limit = storage_limit;
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub fn clear(&mut self) {
        self.images.clear();
        self.placements.clear();
        self.total_bytes = 0;
        self.pending_chunk = None;
    }

    /// Processes the body after `ESC _ G` (without the leading `G` or trailing `ST`).
    pub fn handle_apc(
        &mut self,
        body: &[u8],
        cursor_col: u16,
        cursor_abs_line: u64,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> KittyCommandOutcome {
        if !self.enabled {
            return KittyCommandOutcome::default();
        }

        let (control_bytes, payload_bytes) = match body.iter().position(|&b| b == b';') {
            Some(pos) => (&body[..pos], &body[pos + 1..]),
            None => (body, &[][..]),
        };

        let mut params = parse_control_params(control_bytes);
        let more_chunks = param_u32(&params, b'm').unwrap_or(0) != 0;

        let combined_payload = if let Some(mut pending) = self.pending_chunk.take() {
            pending.payload.extend_from_slice(payload_bytes);
            if more_chunks {
                self.pending_chunk = Some(pending);
                return KittyCommandOutcome::default();
            }
            // Merge any trailing params (like q=) while preserving initial command params.
            for (k, v) in params {
                pending.params.entry(k).or_insert(v);
            }
            params = pending.params;
            pending.payload
        } else if more_chunks {
            self.pending_chunk = Some(PendingChunk {
                params,
                payload: payload_bytes.to_vec(),
            });
            return KittyCommandOutcome::default();
        } else {
            payload_bytes.to_vec()
        };

        let action = params
            .get(&b'a')
            .and_then(|s| s.as_bytes().first().copied())
            .unwrap_or(b'T');
        let quiet = param_u32(&params, b'q').unwrap_or(0);

        match action {
            b'q' => {
                let id = param_u32(&params, b'i').unwrap_or(0);
                let pid = param_u32(&params, b'p').unwrap_or(0);
                KittyCommandOutcome {
                    response: format_kitty_ok(id, pid, quiet),
                    advance_cursor: None,
                }
            }
            b'd' => {
                self.handle_delete(&params, cursor_col, cursor_abs_line);
                KittyCommandOutcome::default()
            }
            b't' | b'T' => {
                let medium = params
                    .get(&b't')
                    .and_then(|s| s.as_bytes().first().copied())
                    .unwrap_or(b'd');
                if medium != b'd' {
                    return KittyCommandOutcome {
                        response: format_kitty_err(
                            param_u32(&params, b'i').unwrap_or(0),
                            param_u32(&params, b'p').unwrap_or(0),
                            quiet,
                            "ENOTSUP:only direct transmission supported",
                        ),
                        advance_cursor: None,
                    };
                }

                // Compression other than none is not supported for passthrough.
                if params.contains_key(&b'o') {
                    return KittyCommandOutcome {
                        response: format_kitty_err(
                            param_u32(&params, b'i').unwrap_or(0),
                            param_u32(&params, b'p').unwrap_or(0),
                            quiet,
                            "ENOTSUP:compressed payloads unsupported",
                        ),
                        advance_cursor: None,
                    };
                }

                let decoded = match decode_base64(&combined_payload) {
                    Some(bytes) => bytes,
                    None => {
                        return KittyCommandOutcome {
                            response: format_kitty_err(
                                param_u32(&params, b'i').unwrap_or(0),
                                param_u32(&params, b'p').unwrap_or(0),
                                quiet,
                                "EINVAL:invalid base64 payload",
                            ),
                            advance_cursor: None,
                        };
                    }
                };

                let format = match param_u32(&params, b'f').unwrap_or(32) {
                    24 => KittyImageFormat::Rgb,
                    32 => KittyImageFormat::Rgba,
                    100 => KittyImageFormat::Png,
                    _ => {
                        return KittyCommandOutcome {
                            response: format_kitty_err(
                                param_u32(&params, b'i').unwrap_or(0),
                                param_u32(&params, b'p').unwrap_or(0),
                                quiet,
                                "EINVAL:unsupported format",
                            ),
                            advance_cursor: None,
                        };
                    }
                };

                let (width, height) = match format {
                    KittyImageFormat::Png => {
                        let png_dims = parse_png_dimensions(&decoded);
                        let w = param_u32(&params, b's')
                            .filter(|&v| v > 0)
                            .or_else(|| png_dims.map(|d| d.0))
                            .unwrap_or(0);
                        let h = param_u32(&params, b'v')
                            .filter(|&v| v > 0)
                            .or_else(|| png_dims.map(|d| d.1))
                            .unwrap_or(0);
                        (w, h)
                    }
                    KittyImageFormat::Rgb | KittyImageFormat::Rgba => {
                        let w = param_u32(&params, b's').unwrap_or(0);
                        let h = param_u32(&params, b'v').unwrap_or(0);
                        (w, h)
                    }
                };

                if width == 0 || height == 0 {
                    return KittyCommandOutcome {
                        response: format_kitty_err(
                            param_u32(&params, b'i').unwrap_or(0),
                            param_u32(&params, b'p').unwrap_or(0),
                            quiet,
                            "EINVAL:missing image dimensions",
                        ),
                        advance_cursor: None,
                    };
                }

                let image_id = match param_u32(&params, b'i').filter(|&id| id > 0) {
                    Some(id) => {
                        if id >= self.next_image_id {
                            self.next_image_id = id.saturating_add(1);
                        }
                        id
                    }
                    None => {
                        let id = self.next_image_id;
                        self.next_image_id = self.next_image_id.saturating_add(1).max(1);
                        id
                    }
                };

                self.store_image(image_id, width, height, format, decoded);

                let mut placement_id = param_u32(&params, b'p').unwrap_or(0);
                let mut advance_cursor = None;
                if action == b'T' {
                    let (pid, adv) = self.place_image(
                        image_id,
                        &params,
                        cursor_col,
                        cursor_abs_line,
                        cell_width_px,
                        cell_height_px,
                    );
                    placement_id = pid;
                    advance_cursor = adv;
                }

                KittyCommandOutcome {
                    response: format_kitty_ok(image_id, placement_id, quiet),
                    advance_cursor,
                }
            }
            b'p' => {
                let Some(image_id) = param_u32(&params, b'i').filter(|&id| id > 0) else {
                    return KittyCommandOutcome {
                        response: format_kitty_err(0, 0, quiet, "ENOENT:missing image id"),
                        advance_cursor: None,
                    };
                };
                if !self.images.contains_key(&image_id) {
                    return KittyCommandOutcome {
                        response: format_kitty_err(
                            image_id,
                            param_u32(&params, b'p').unwrap_or(0),
                            quiet,
                            "ENOENT:image not found",
                        ),
                        advance_cursor: None,
                    };
                }
                let (placement_id, advance_cursor) = self.place_image(
                    image_id,
                    &params,
                    cursor_col,
                    cursor_abs_line,
                    cell_width_px,
                    cell_height_px,
                );
                KittyCommandOutcome {
                    response: format_kitty_ok(image_id, placement_id, quiet),
                    advance_cursor,
                }
            }
            _ => KittyCommandOutcome::default(),
        }
    }

    fn store_image(
        &mut self,
        id: u32,
        width: u32,
        height: u32,
        format: KittyImageFormat,
        data: Vec<u8>,
    ) {
        if let Some(prev) = self.images.remove(&id) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.data.len());
        }
        let fingerprint = kitty_image_fingerprint(&data, width, height, format);
        let data_len = data.len();
        let seq = self.next_sequence;
        self.next_sequence = self.next_sequence.saturating_add(1);

        if self.storage_limit > 0 {
            while self.total_bytes.saturating_add(data_len) > self.storage_limit
                && !self.images.is_empty()
            {
                let oldest_id = self
                    .images
                    .values()
                    .min_by_key(|img| img.sequence)
                    .map(|img| img.id);
                let Some(evict_id) = oldest_id else {
                    break;
                };
                if let Some(evicted) = self.images.remove(&evict_id) {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted.data.len());
                }
                self.placements.retain(|(img_id, _), _| *img_id != evict_id);
            }
        }

        self.total_bytes = self.total_bytes.saturating_add(data_len);
        self.images.insert(
            id,
            StoredImage {
                id,
                width,
                height,
                format,
                data,
                fingerprint,
                sequence: seq,
            },
        );
    }

    fn place_image(
        &mut self,
        image_id: u32,
        params: &HashMap<u8, String>,
        cursor_col: u16,
        cursor_abs_line: u64,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> (u32, Option<(u16, u16)>) {
        let placement_id = match param_u32(params, b'p').filter(|&pid| pid > 0) {
            Some(pid) => {
                if pid >= self.next_placement_id {
                    self.next_placement_id = pid.saturating_add(1);
                }
                pid
            }
            None => {
                let pid = self.next_placement_id;
                self.next_placement_id = self.next_placement_id.saturating_add(1).max(1);
                pid
            }
        };

        let cols = param_u32(params, b'c').unwrap_or(0);
        let rows = param_u32(params, b'r').unwrap_or(0);
        let source_x = param_u32(params, b'x').unwrap_or(0);
        let source_y = param_u32(params, b'y').unwrap_or(0);
        let source_width = param_u32(params, b'w').unwrap_or(0);
        let source_height = param_u32(params, b'h').unwrap_or(0);
        let x_offset = param_u32(params, b'X').unwrap_or(0);
        let y_offset = param_u32(params, b'Y').unwrap_or(0);
        let z = param_i32(params, b'z').unwrap_or(0);
        let no_move_cursor = param_u32(params, b'C').unwrap_or(0) == 1;

        let (grid_cols, grid_rows) = self
            .images
            .get(&image_id)
            .map(|img| {
                resolve_grid_dimensions(
                    img.width,
                    img.height,
                    cols,
                    rows,
                    source_width,
                    source_height,
                    cell_width_px,
                    cell_height_px,
                )
            })
            .unwrap_or((cols.max(1), rows.max(1)));

        self.placements.insert(
            (image_id, placement_id),
            StoredPlacement {
                image_id,
                placement_id,
                anchor_line: cursor_abs_line,
                anchor_col: cursor_col,
                cols,
                rows,
                source_x,
                source_y,
                source_width,
                source_height,
                x_offset,
                y_offset,
                z,
            },
        );

        let advance = if no_move_cursor {
            None
        } else {
            Some((
                grid_cols.min(u16::MAX as u32) as u16,
                grid_rows.saturating_sub(1).min(u16::MAX as u32) as u16,
            ))
        };

        (placement_id, advance)
    }

    fn handle_delete(
        &mut self,
        params: &HashMap<u8, String>,
        cursor_col: u16,
        cursor_abs_line: u64,
    ) {
        let mode = params
            .get(&b'd')
            .and_then(|s| s.as_bytes().first().copied())
            .unwrap_or(b'a');
        let free_data = mode.is_ascii_uppercase();
        let target_id = param_u32(params, b'i');
        let target_pid = param_u32(params, b'p');
        let target_z = param_i32(params, b'z');

        match mode.to_ascii_lowercase() {
            b'a' => {
                self.placements.clear();
                if free_data {
                    self.images.clear();
                    self.total_bytes = 0;
                }
            }
            b'i' => {
                if let Some(id) = target_id {
                    if let Some(pid) = target_pid.filter(|&p| p > 0) {
                        self.placements.remove(&(id, pid));
                    } else {
                        self.placements.retain(|(img_id, _), _| *img_id != id);
                    }
                    if free_data && !self.placements.keys().any(|(img_id, _)| *img_id == id) {
                        if let Some(removed) = self.images.remove(&id) {
                            self.total_bytes = self.total_bytes.saturating_sub(removed.data.len());
                        }
                    }
                }
            }
            b'z' => {
                if let Some(z) = target_z {
                    self.placements.retain(|_, p| p.z != z);
                }
            }
            b'c' => {
                self.placements.retain(|_, p| {
                    !(p.anchor_line == cursor_abs_line && p.anchor_col == cursor_col)
                });
            }
            _ => {}
        }

        if free_data {
            let referenced: std::collections::HashSet<u32> =
                self.placements.keys().map(|(img_id, _)| *img_id).collect();
            self.images.retain(|id, img| {
                if referenced.contains(id) {
                    true
                } else {
                    self.total_bytes = self.total_bytes.saturating_sub(img.data.len());
                    false
                }
            });
        }
    }

    /// Prunes placements that have scrolled off before the oldest retained absolute line.
    pub fn prune_before_line(&mut self, oldest_retained_line: u64) {
        self.placements.retain(|_, p| {
            p.anchor_line.saturating_add(p.rows.max(1) as u64) > oldest_retained_line
        });
    }

    /// Collects all viewport-visible placements, sorted by z-index.
    pub fn visible_placements<F>(
        &self,
        viewport_top_abs_line: u64,
        viewport_cols: u16,
        viewport_rows: u16,
        cell_width_px: u32,
        cell_height_px: u32,
        mut needs_data: F,
    ) -> Vec<KittyImagePlacement>
    where
        F: FnMut(KittyImageDescriptor) -> bool,
    {
        if !self.enabled || viewport_cols == 0 || viewport_rows == 0 {
            return Vec::new();
        }

        let mut out = Vec::new();
        for placement in self.placements.values() {
            let Some(image) = self.images.get(&placement.image_id) else {
                continue;
            };

            let (grid_cols, grid_rows) = resolve_grid_dimensions(
                image.width,
                image.height,
                placement.cols,
                placement.rows,
                placement.source_width,
                placement.source_height,
                cell_width_px,
                cell_height_px,
            );
            if grid_cols == 0 || grid_rows == 0 {
                continue;
            }

            let viewport_row_i64 = placement.anchor_line as i64 - viewport_top_abs_line as i64;
            let viewport_col = placement.anchor_col as i32;

            // Completely outside viewport vertically or horizontally?
            if viewport_row_i64 >= viewport_rows as i64
                || viewport_row_i64.saturating_add(grid_rows as i64) <= 0
                || viewport_col >= viewport_cols as i32
                || viewport_col.saturating_add(grid_cols as i32) <= 0
            {
                continue;
            }

            let viewport_row = viewport_row_i64.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
            let pixel_width = grid_cols.saturating_mul(cell_width_px);
            let pixel_height = grid_rows.saturating_mul(cell_height_px);

            let descriptor = KittyImageDescriptor {
                image_id: placement.image_id,
                placement_id: placement.placement_id,
                image_width: image.width,
                image_height: image.height,
                format: image.format,
                data_len: image.data.len(),
                data_fingerprint: image.fingerprint,
            };
            let data = if needs_data(descriptor) {
                image.data.clone()
            } else {
                Vec::new()
            };

            out.push(KittyImagePlacement {
                image_id: placement.image_id,
                placement_id: placement.placement_id,
                z: placement.z,
                x_offset: placement.x_offset,
                y_offset: placement.y_offset,
                image_width: image.width,
                image_height: image.height,
                format: image.format,
                data_len: image.data.len(),
                data_fingerprint: image.fingerprint,
                data,
                render: KittyPlacementRenderInfo {
                    pixel_width,
                    pixel_height,
                    grid_cols,
                    grid_rows,
                    viewport_col,
                    viewport_row,
                    source_x: placement.source_x,
                    source_y: placement.source_y,
                    source_width: placement.source_width,
                    source_height: placement.source_height,
                },
            });
        }

        out.sort_by_key(|p| p.z);
        out
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_grid_dimensions(
    image_width: u32,
    image_height: u32,
    requested_cols: u32,
    requested_rows: u32,
    source_width: u32,
    source_height: u32,
    cell_width_px: u32,
    cell_height_px: u32,
) -> (u32, u32) {
    let cw = cell_width_px.max(1);
    let ch = cell_height_px.max(1);
    let src_w = if source_width > 0 {
        source_width
    } else {
        image_width.max(1)
    };
    let src_h = if source_height > 0 {
        source_height
    } else {
        image_height.max(1)
    };

    match (requested_cols, requested_rows) {
        (c, r) if c > 0 && r > 0 => (c, r),
        (c, 0) if c > 0 => {
            let px_w = c.saturating_mul(cw);
            let px_h = ((px_w as u64).saturating_mul(src_h as u64) / src_w as u64).max(1) as u32;
            let r = px_h.div_ceil(ch).max(1);
            (c, r)
        }
        (0, r) if r > 0 => {
            let px_h = r.saturating_mul(ch);
            let px_w = ((px_h as u64).saturating_mul(src_w as u64) / src_h as u64).max(1) as u32;
            let c = px_w.div_ceil(cw).max(1);
            (c, r)
        }
        _ => (src_w.div_ceil(cw).max(1), src_h.div_ceil(ch).max(1)),
    }
}

fn parse_control_params(control: &[u8]) -> HashMap<u8, String> {
    let mut map = HashMap::new();
    for pair in control.split(|&b| b == b',') {
        if pair.len() < 3 || pair[1] != b'=' {
            continue;
        }
        let key = pair[0];
        if let Ok(val) = std::str::from_utf8(&pair[2..]) {
            map.insert(key, val.to_string());
        }
    }
    map
}

fn param_u32(params: &HashMap<u8, String>, key: u8) -> Option<u32> {
    params.get(&key)?.parse::<u32>().ok()
}

fn param_i32(params: &HashMap<u8, String>, key: u8) -> Option<i32> {
    params.get(&key)?.parse::<i32>().ok()
}

fn format_kitty_ok(image_id: u32, placement_id: u32, quiet: u32) -> Option<Vec<u8>> {
    if quiet >= 1 {
        return None;
    }
    if image_id == 0 && placement_id == 0 {
        return Some(b"\x1b_G;OK\x1b\\".to_vec());
    }
    let mut resp = format!("\x1b_Gi={image_id}");
    if placement_id > 0 {
        resp.push_str(&format!(",p={placement_id}"));
    }
    resp.push_str(";OK\x1b\\");
    Some(resp.into_bytes())
}

fn format_kitty_err(
    image_id: u32,
    placement_id: u32,
    quiet: u32,
    message: &str,
) -> Option<Vec<u8>> {
    if quiet >= 2 {
        return None;
    }
    let mut resp = String::from("\x1b_G");
    if image_id > 0 {
        resp.push_str(&format!("i={image_id}"));
        if placement_id > 0 {
            resp.push_str(&format!(",p={placement_id}"));
        }
    } else if placement_id > 0 {
        resp.push_str(&format!("p={placement_id}"));
    }
    resp.push(';');
    resp.push_str(message);
    resp.push_str("\x1b\\");
    Some(resp.into_bytes())
}

/// Computes a fast, deterministic fingerprint over image metadata and sampled payload windows.
pub(crate) fn kitty_image_fingerprint(
    data: &[u8],
    image_width: u32,
    image_height: u32,
    format: KittyImageFormat,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    data.len().hash(&mut hasher);
    image_width.hash(&mut hasher);
    image_height.hash(&mut hasher);
    format.hash(&mut hasher);
    if !data.is_empty() {
        hash_kitty_image_data_sample(&mut hasher, data);
    }
    hasher.finish()
}

fn hash_kitty_image_data_sample(hasher: &mut impl Hasher, data: &[u8]) {
    let sample = KITTY_FINGERPRINT_SAMPLE_BYTES;
    if data.len() <= sample * 3 {
        data.hash(hasher);
        return;
    }
    data[..sample].hash(hasher);
    let middle_start = (data.len() / 2).saturating_sub(sample / 2);
    data[middle_start..middle_start + sample].hash(hasher);
    data[data.len() - sample..].hash(hasher);
}

/// Extracts (width, height) from a standard PNG header (8-byte signature + IHDR chunk).
fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 24 || &bytes[..8] != PNG_SIG || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((width, height))
}

/// Self-contained RFC 4648 standard Base64 decoder (ignores ASCII whitespace).
pub(crate) fn decode_base64(input: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() / 4) * 3);
    let mut quad = [0u8; 4];
    let mut quad_len = 0usize;
    let mut padding = 0usize;

    for &b in input {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            if quad_len < 2 {
                return None;
            }
            quad[quad_len] = 0;
            quad_len += 1;
            padding += 1;
        } else {
            if padding > 0 {
                return None;
            }
            let val = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            quad[quad_len] = val;
            quad_len += 1;
        }

        if quad_len == 4 {
            let n = ((quad[0] as u32) << 18)
                | ((quad[1] as u32) << 12)
                | ((quad[2] as u32) << 6)
                | (quad[3] as u32);
            out.push(((n >> 16) & 0xFF) as u8);
            if padding < 2 {
                out.push(((n >> 8) & 0xFF) as u8);
            }
            if padding == 0 {
                out.push((n & 0xFF) as u8);
            }
            quad_len = 0;
            padding = 0;
        }
    }

    if quad_len != 0 {
        return None;
    }
    Some(out)
}
