import { create } from 'zustand';
import type { RemotePlayerCommandEvent, RemotePlayerState } from '../api/types';
import { isNativeMobile } from './connection';

export type ConnectDevice = 'desktop' | 'mobile';

export function getLocalConnectDevice(): ConnectDevice {
  return isNativeMobile() ? 'mobile' : 'desktop';
}

interface RemotePlayerStore {
  remoteState: RemotePlayerState | null;
  pendingCommand: RemotePlayerCommandEvent | null;
  setRemoteState: (state: RemotePlayerState | null) => void;
  receiveCommand: (cmd: RemotePlayerCommandEvent) => void;
  clearPendingCommand: (issuedAt?: number) => void;
}

export const useRemotePlayerStore = create<RemotePlayerStore>((set) => ({
  remoteState: null,
  pendingCommand: null,
  setRemoteState: (remoteState) => set({ remoteState }),
  receiveCommand: (pendingCommand) => set({ pendingCommand }),
  clearPendingCommand: (issuedAt) =>
    set((s) => {
      if (issuedAt !== undefined && s.pendingCommand?.issued_at !== issuedAt) {
        return s;
      }
      return { pendingCommand: null };
    }),
}));
