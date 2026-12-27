import { create } from 'zustand';

export interface LightboxImage {
  src: string;
  alt?: string;
}

interface ImageLightboxState {
  image: LightboxImage | null;
  open: (src: string, alt?: string) => void;
  close: () => void;
}

export const imageLightboxStore = create<ImageLightboxState>((set) => ({
  image: null,
  open: (src, alt) => set({ image: { src, alt } }),
  close: () => set({ image: null }),
}));

export function openImageLightbox(src: string, alt?: string): void {
  if (!src) return;
  imageLightboxStore.getState().open(src, alt);
}

export function closeImageLightbox(): void {
  imageLightboxStore.getState().close();
}
