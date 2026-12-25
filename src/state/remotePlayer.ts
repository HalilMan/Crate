import { create } from 'zustand';
import type { RemotePlayerCommandEvent, RemotePlayerState } from '../api/types';
import { isNativeMobile } from './connection';

export type ConnectDevice = 'desktop' | 'mobile';

export function getLocalConnectDevice(): ConnectDevice {
  return isNativeMobile() ? 'mobile' : 'desktop';
}

interface RemotePlayerStore {
  remoteState: RemotePlayerState | null;
  receivedAt: number;
  serverElapsedAtReceipt: number;
  pendingCommand: RemotePlayerCommandEvent | null;
  setRemoteState: (state: RemotePlayerState | null) => void;
  receiveCommand: (cmd: RemotePlayerCommandEvent) => void;
  clearPendingCommand: (issuedAt?: number) => void;
}

export const useRemotePlayerStore = create<RemotePlayerStore>((set) => ({
  remoteState: null,
  receivedAt: 0,
  serverElapsedAtReceipt: 0,
  pendingCommand: null,
  setRemoteState: (remoteState) => {
    const now = Date.now();
    const serverElapsedAtReceipt =
      remoteState &&
      typeof remoteState.server_now_ms === 'number' &&
      remoteState.server_now_ms > 0 &&
      remoteState.updated_at > 0
        ? Math.max(0, Math.min(60_000, remoteState.server_now_ms - remoteState.updated_at))
        : 0;
    set({
      remoteState,
      receivedAt: remoteState ? now : 0,
      serverElapsedAtReceipt,
    });
  },
  receiveCommand: (pendingCommand) => set({ pendingCommand }),
  clearPendingCommand: (issuedAt) =>
    set((s) => {
      if (issuedAt !== undefined && s.pendingCommand?.issued_at !== issuedAt) {
        return s;
      }
      return { pendingCommand: null };
    }),
}));
