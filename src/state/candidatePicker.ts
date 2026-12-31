import { create } from 'zustand';
import type { DownloadJob } from '../api/types';

interface PickerState {
  job: DownloadJob | null;
  openPicker: (job: DownloadJob) => void;
  closePicker: () => void;
}

export const useCandidatePickerStore = create<PickerState>((set) => ({
  job: null,
  openPicker: (job) => set({ job }),
  closePicker: () => set({ job: null }),
}));
