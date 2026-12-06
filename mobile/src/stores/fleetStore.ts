/**
 * fleetStore — config for the structured-anarchy control plane the app monitors/controls:
 * the State API (command-center, reads loopd seeds) and the darkwarden authority. Kept
 * separate from the per-host backend connection (connectionStore) because the fleet is a
 * distinct, network-internal target. No internal hosts are hardcoded — the operator sets them.
 */
import { create } from 'zustand';

interface FleetConfig {
  /** State API base URL (command-center, e.g. https://host/api/state lives under this). */
  stateApiUrl: string;
  /** darkwarden authority base URL (used by the Phase C3 kill-switch). */
  darkwardenUrl: string;
  setFleet: (cfg: Partial<Pick<FleetConfig, 'stateApiUrl' | 'darkwardenUrl'>>) => void;
}

export const useFleetStore = create<FleetConfig>((set) => ({
  stateApiUrl: '',
  darkwardenUrl: '',
  setFleet: (cfg) => set((s) => ({ ...s, ...cfg })),
}));
