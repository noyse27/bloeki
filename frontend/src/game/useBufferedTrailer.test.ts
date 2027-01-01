import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useBufferedTrailer } from './useBufferedTrailer';
import { fetchTrailerBlobInChunks } from './fetchTrailerBlobInChunks';

vi.mock('./fetchTrailerBlobInChunks', () => ({ fetchTrailerBlobInChunks: vi.fn() }));

it('uses one download on the TV and records stalls when the player mounts late', () => {
  vi.mocked(fetchTrailerBlobInChunks).mockReturnValue(new Promise(() => {}));
  const onEvent = vi.fn();
  const { result, rerender, unmount } = renderHook(
    ({ path, playing }: { path: string | null; playing: boolean }) =>
      useBufferedTrailer({ host: true, currentPath: path, preparePath: path, playing, onEvent }),
    { initialProps: { path: null as string | null, playing: false } },
  );
  const video = document.createElement('video');
  video.load = vi.fn();
  video.pause = vi.fn();
  video.play = vi.fn().mockResolvedValue(undefined);
  Object.assign(result.current.videoRef, { current: video });
  rerender({ path: '/clip', playing: false });
  expect(video.load).not.toHaveBeenCalled();
  const signal = vi.mocked(fetchTrailerBlobInChunks).mock.calls[0][1].signal;
  expect(signal.aborted).toBe(false);
  rerender({ path: '/clip', playing: true });
  expect(signal.aborted).toBe(true);
  expect(video.load).toHaveBeenCalledTimes(1);
  expect(video.src).toMatch(/\/clip$/);
  video.dispatchEvent(new Event('waiting'));
  expect(onEvent).toHaveBeenCalledWith('video_waiting', {
    video: expect.objectContaining({ bufferedAhead: 0 }),
  });
  unmount();
});
