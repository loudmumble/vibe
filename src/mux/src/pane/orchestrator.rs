use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use ratatui::{
    layout::Rect,
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Paragraph, Wrap},
    Frame,
};
use tokio::sync::Notify;

use crate::app::state::Palette;

static NEXT_ORCHESTRATOR_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct OrchestratorId(String);

impl OrchestratorId {
    pub fn alloc() -> Self {
        let counter = NEXT_ORCHESTRATOR_ID.fetch_add(1, Ordering::Relaxed);
        Self(format!("orch_{counter}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for OrchestratorId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestratorPaneStatus {
    Idle,
    Working,
    WaitingApproval,
    Compacting,
    Error,
}

impl From<crate::api::schema::OrchestratorStatus> for OrchestratorPaneStatus {
    fn from(status: crate::api::schema::OrchestratorStatus) -> Self {
        match status {
            crate::api::schema::OrchestratorStatus::Idle => Self::Idle,
            crate::api::schema::OrchestratorStatus::Working => Self::Working,
            crate::api::schema::OrchestratorStatus::WaitingApproval => Self::WaitingApproval,
            crate::api::schema::OrchestratorStatus::Compacting => Self::Compacting,
            crate::api::schema::OrchestratorStatus::Error => Self::Error,
        }
    }
}

impl From<OrchestratorPaneStatus> for crate::api::schema::OrchestratorStatus {
    fn from(status: OrchestratorPaneStatus) -> Self {
        match status {
            OrchestratorPaneStatus::Idle => crate::api::schema::OrchestratorStatus::Idle,
            OrchestratorPaneStatus::Working => crate::api::schema::OrchestratorStatus::Working,
            OrchestratorPaneStatus::WaitingApproval => crate::api::schema::OrchestratorStatus::WaitingApproval,
            OrchestratorPaneStatus::Compacting => crate::api::schema::OrchestratorStatus::Compacting,
            OrchestratorPaneStatus::Error => crate::api::schema::OrchestratorStatus::Error,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct OrchestratorMessage {
    pub role: String,
    pub text: String,
    pub timestamp: u64,
}

pub struct OrchestratorRuntime {
    #[allow(dead_code)]
    pub id: OrchestratorId,
    pub agent_id: Option<String>,
    pub status: OrchestratorPaneStatus,
    pub messages: Vec<OrchestratorMessage>,
    pub input_buffer: String,
    pub scroll_offset: u16,
    pub render_notify: Arc<Notify>,
    pub render_dirty: Arc<AtomicBool>,
}

impl OrchestratorRuntime {
    pub fn new(agent_id: Option<String>, render_notify: Arc<Notify>, render_dirty: Arc<AtomicBool>) -> Self {
        Self {
            id: OrchestratorId::alloc(),
            agent_id,
            status: OrchestratorPaneStatus::Idle,
            messages: Vec::new(),
            input_buffer: String::new(),
            scroll_offset: 0,
            render_notify,
            render_dirty,
        }
    }

    pub fn push_message(&mut self, role: impl Into<String>, text: impl Into<String>) {
        use std::time::{SystemTime, UNIX_EPOCH};
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.messages.push(OrchestratorMessage {
            role: role.into(),
            text: text.into(),
            timestamp,
        });
        self.scroll_to_bottom();
        self.mark_dirty();
    }

    pub fn set_status(&mut self, status: OrchestratorPaneStatus) {
        self.status = status;
        self.mark_dirty();
    }

    /// Compact the orchestrator pane's message history by collapsing older entries
    /// beyond the recent window into a single system summary entry.
    /// Returns `(compacted_count, summary_message)`.
    pub fn compact(&mut self) -> (usize, OrchestratorMessage) {
        const KEEP_RECENT: usize = 6;
        use std::time::{SystemTime, UNIX_EPOCH};
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let compacted_count = self.messages.len().saturating_sub(KEEP_RECENT);
        let summary_text = if compacted_count > 0 {
            self.messages.drain(0..compacted_count);
            format!("compacted {compacted_count} earlier messages")
        } else {
            "compacted context".to_string()
        };

        let summary = OrchestratorMessage {
            role: "system".to_string(),
            text: summary_text,
            timestamp,
        };
        if compacted_count > 0 {
            self.messages.insert(0, summary.clone());
        } else {
            self.messages.push(summary.clone());
        }
        self.scroll_to_bottom();
        self.mark_dirty();
        (compacted_count, summary)
    }

    pub fn submit_input(&mut self) -> String {
        let text = std::mem::take(&mut self.input_buffer);
        if !text.is_empty() {
            self.push_message("user", &text);
        }
        text
    }

    pub fn handle_key(&mut self, key: crossterm::event::KeyEvent) -> bool {
        use crossterm::event::{KeyCode, KeyModifiers};
        match (key.modifiers, key.code) {
            (KeyModifiers::NONE, KeyCode::Enter) => {
                let _ = self.submit_input();
                true
            }
            (KeyModifiers::NONE, KeyCode::Backspace) => {
                self.input_buffer.pop();
                self.mark_dirty();
                true
            }
            (KeyModifiers::CONTROL, KeyCode::Char('u')) => {
                self.input_buffer.clear();
                self.mark_dirty();
                true
            }
            (KeyModifiers::NONE, KeyCode::Char(c)) => {
                self.input_buffer.push(c);
                self.mark_dirty();
                true
            }
            (KeyModifiers::NONE, KeyCode::Up) => {
                self.scroll_offset = self.scroll_offset.saturating_add(1);
                self.mark_dirty();
                true
            }
            (KeyModifiers::NONE, KeyCode::Down) => {
                self.scroll_offset = self.scroll_offset.saturating_sub(1);
                self.mark_dirty();
                true
            }
            (KeyModifiers::NONE, KeyCode::Esc) => false,
            _ => false,
        }
    }

    #[allow(dead_code)]
    pub fn resize(&mut self, _rows: u16, _cols: u16, _cell_width_px: u32, _cell_height_px: u32) {
    }

    pub fn scroll_to_bottom(&mut self) {
        self.scroll_offset = 0;
    }

    fn mark_dirty(&self) {
        if !self.render_dirty.swap(true, Ordering::AcqRel) {
            self.render_notify.notify_one();
        }
    }

    pub fn render(&self, frame: &mut Frame, area: Rect, palette: &Palette, focused: bool) {
        let _messages_height = area.height.saturating_sub(2);
        let input_height: u16 = 2;

        let msg_area = Rect {
            x: area.x,
            y: area.y,
            width: area.width,
            height: area.height.saturating_sub(input_height),
        };

        let input_area = Rect {
            x: area.x,
            y: area.y + area.height.saturating_sub(input_height),
            width: area.width,
            height: input_height,
        };

        let border_style = if focused {
            Style::default().fg(palette.accent)
        } else {
            Style::default().fg(palette.overlay0)
        };

        let border_set = if focused {
            ratatui::symbols::border::THICK
        } else {
            ratatui::symbols::border::PLAIN
        };

        let agent_label = self
            .agent_id
            .as_deref()
            .unwrap_or("orchestrator");
        let status_indicator = match self.status {
            OrchestratorPaneStatus::Idle => "●",
            OrchestratorPaneStatus::Working => "◉",
            OrchestratorPaneStatus::WaitingApproval => "◆",
            OrchestratorPaneStatus::Compacting => "◎",
            OrchestratorPaneStatus::Error => "✕",
        };
        let status_color = match self.status {
            OrchestratorPaneStatus::Idle => palette.green,
            OrchestratorPaneStatus::Working => palette.yellow,
            OrchestratorPaneStatus::WaitingApproval => palette.red,
            OrchestratorPaneStatus::Compacting => palette.teal,
            OrchestratorPaneStatus::Error => palette.red,
        };

        let title = format!(
            " {} {} {} ",
            status_indicator,
            agent_label,
            match self.status {
                OrchestratorPaneStatus::Idle => "",
                OrchestratorPaneStatus::Working => "working",
                OrchestratorPaneStatus::WaitingApproval => "approval needed",
                OrchestratorPaneStatus::Compacting => "compacting",
                OrchestratorPaneStatus::Error => "error",
            }
        );

        let msg_block = Block::default()
            .borders(Borders::TOP | Borders::LEFT | Borders::RIGHT)
            .border_style(Style::default().fg(status_color))
            .border_set(border_set)
            .title(Line::from(Span::styled(title, Style::default().fg(status_color))));

        let inner_msg = msg_block.inner(msg_area);
        frame.render_widget(msg_block, msg_area);

        let lines: Vec<Line> = self
            .messages
            .iter()
            .map(|msg| {
                let (style, prefix) = match msg.role.as_str() {
                    "user" => (Style::default().fg(palette.accent).add_modifier(Modifier::BOLD), "▸ "),
                    "assistant" => (Style::default().fg(palette.text), "◆ "),
                    "tool" => (Style::default().fg(palette.teal), "⚙ "),
                    "error" => (Style::default().fg(palette.red), "✕ "),
                    _ => (Style::default().fg(palette.subtext0), "› "),
                };
                Line::from(Span::styled(format!("{prefix}{}", msg.text), style))
            })
            .collect();

        let messages_widget = Paragraph::new(lines)
            .wrap(Wrap { trim: true })
            .scroll((self.scroll_offset, 0));
        frame.render_widget(messages_widget, inner_msg);

        let input_block = Block::default()
            .borders(Borders::BOTTOM | Borders::LEFT | Borders::RIGHT)
            .border_style(border_style)
            .border_set(border_set)
            .title(Line::from(Span::styled(
                " Prompt ",
                Style::default().fg(palette.overlay1),
            )));
        let inner_input = input_block.inner(input_area);
        frame.render_widget(input_block, input_area);

        let input_text = if self.input_buffer.is_empty() {
            Line::from(Span::styled(
                if focused { "Type a message…" } else { "" },
                Style::default().fg(palette.overlay0),
            ))
        } else {
            Line::from(Span::styled(
                self.input_buffer.as_str(),
                Style::default().fg(palette.text),
            ))
        };
        let input_widget = Paragraph::new(input_text);
        frame.render_widget(input_widget, inner_input);

        if focused && !self.input_buffer.is_empty() {
            let cursor_x = inner_input.x
                + (self.input_buffer.len() as u16).min(inner_input.width.saturating_sub(1));
            let cursor_y = inner_input.y;
            frame.set_cursor_position((cursor_x, cursor_y));
        } else if focused {
            frame.set_cursor_position((inner_input.x, inner_input.y));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_collapses_older_messages_beyond_recent_window() {
        let notify = Arc::new(Notify::new());
        let dirty = Arc::new(AtomicBool::new(false));
        let mut runtime = OrchestratorRuntime::new(Some("sisyphus".into()), notify, dirty);

        for i in 0..10 {
            runtime.push_message("user", format!("msg {i}"));
        }
        assert_eq!(runtime.messages.len(), 10);

        let (compacted, summary) = runtime.compact();
        assert_eq!(compacted, 4);
        assert_eq!(summary.role, "system");
        assert!(summary.text.contains("compacted 4 earlier messages"));
        // 1 summary + 6 recent messages
        assert_eq!(runtime.messages.len(), 7);
        assert_eq!(runtime.messages[0].text, summary.text);
        assert_eq!(runtime.messages[1].text, "msg 4");
        assert_eq!(runtime.messages[6].text, "msg 9");
    }

    #[test]
    fn compact_preserves_short_history_and_appends_notice() {
        let notify = Arc::new(Notify::new());
        let dirty = Arc::new(AtomicBool::new(false));
        let mut runtime = OrchestratorRuntime::new(None, notify, dirty);

        runtime.push_message("user", "hello");
        let (compacted, summary) = runtime.compact();
        assert_eq!(compacted, 0);
        assert_eq!(summary.role, "system");
        assert_eq!(runtime.messages.len(), 2);
        assert_eq!(runtime.messages[0].text, "hello");
        assert_eq!(runtime.messages[1].text, "compacted context");
    }
}