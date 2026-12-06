use crate::terminal::TerminalId;
use crate::pane::orchestrator::OrchestratorId;

#[derive(Debug, Clone)]
pub enum PaneKind {
    Terminal(TerminalId),
    Orchestrator(OrchestratorId),
}

pub struct PaneState {
    pub kind: PaneKind,
    pub seen: bool,
}

impl PaneState {
    pub fn terminal(terminal_id: TerminalId) -> Self {
        Self {
            kind: PaneKind::Terminal(terminal_id),
            seen: true,
        }
    }

    pub fn orchestrator(orchestrator_id: OrchestratorId) -> Self {
        Self {
            kind: PaneKind::Orchestrator(orchestrator_id),
            seen: true,
        }
    }

    pub fn attached_terminal_id(&self) -> &TerminalId {
        match &self.kind {
            PaneKind::Terminal(id) => id,
            PaneKind::Orchestrator(_) => {
                panic!("attached_terminal_id called on orchestrator pane — use terminal_id() for safe access")
            }
        }
    }

    pub fn terminal_id(&self) -> Option<&TerminalId> {
        match &self.kind {
            PaneKind::Terminal(id) => Some(id),
            PaneKind::Orchestrator(_) => None,
        }
    }

    pub fn is_orchestrator(&self) -> bool {
        matches!(self.kind, PaneKind::Orchestrator(_))
    }

    pub fn orchestrator_id(&self) -> Option<&OrchestratorId> {
        match &self.kind {
            PaneKind::Orchestrator(id) => Some(id),
            PaneKind::Terminal(_) => None,
        }
    }
}