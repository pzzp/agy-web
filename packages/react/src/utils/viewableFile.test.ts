import { describe, expect, it } from 'vitest';
import {
  isAudioPath,
  isImagePath,
  isPdfPath,
  isVideoPath,
  isViewableInFileViewer,
} from './viewableFile';

describe('viewableFile', () => {
  it('treats plain text, code, config, and extensionless text files as viewable', () => {
    expect(isViewableInFileViewer('/ws/src/main.ts')).toBe(true);
    expect(isViewableInFileViewer('/ws/README.md')).toBe(true);
    expect(isViewableInFileViewer('/ws/notes.txt')).toBe(true);
    expect(isViewableInFileViewer('/ws/Makefile')).toBe(true);
    expect(isViewableInFileViewer('/ws/config.json', 'application/json')).toBe(true);
    expect(isViewableInFileViewer('/ws/script.ll', 'text/plain')).toBe(true);
  });

  it('treats supported media and PDF types as viewable', () => {
    expect(isImagePath('/ws/diagram.png')).toBe(true);
    expect(isPdfPath('/ws/paper.pdf')).toBe(true);
    expect(isVideoPath('/ws/demo.mp4')).toBe(true);
    expect(isAudioPath('/ws/clip.mp3')).toBe(true);

    expect(isViewableInFileViewer('/ws/diagram.png', 'image/png')).toBe(true);
    expect(isViewableInFileViewer('/ws/paper.pdf', 'application/pdf')).toBe(true);
    expect(isViewableInFileViewer('/ws/demo.mp4', 'video/mp4')).toBe(true);
    expect(isViewableInFileViewer('/ws/clip.mp3', 'audio/mpeg')).toBe(true);
  });

  it('rejects non-viewable binary files such as Office docs, archives, executables, and weights', () => {
    expect(isViewableInFileViewer('/ws/report.docx')).toBe(false);
    expect(isViewableInFileViewer('/ws/sheet.xlsx')).toBe(false);
    expect(isViewableInFileViewer('/ws/slides.pptx')).toBe(false);
    expect(isViewableInFileViewer('/ws/bundle.zip', 'application/zip')).toBe(false);
    expect(isViewableInFileViewer('/ws/archive.tar.gz')).toBe(false);
    expect(isViewableInFileViewer('/ws/libfoo.so')).toBe(false);
    expect(isViewableInFileViewer('/ws/model.pt')).toBe(false);
    expect(isViewableInFileViewer('/ws/app.bin', 'application/octet-stream')).toBe(false);
  });
});
