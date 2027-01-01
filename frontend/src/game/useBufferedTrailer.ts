import { useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '../api';
import { describeAudioElement } from '../debugLogging';
import { fetchTrailerBlobInChunks } from './fetchTrailerBlobInChunks';

interface PreparedTrailer {
  path: string;
  objectUrl: string;
  bytes: number;
}

interface BufferedTrailerOptions {
  currentPath: string | null | undefined;
  preparePath: string | null | undefined;
  playing: boolean;
  paused?: boolean;
  host?: boolean;
  onEvent: (eventType: string, payload: Record<string, unknown>) => void;
  onUnavailable?: () => void;
}

// `preload="auto"` is only a hint and browsers are free to buffer very
// little. This hook downloads the selected next trailer completely into a
// Blob while also feeding it to a separate, hidden video element so the
// browser can parse metadata/prime its decoder without disturbing the
// currently visible player.
export function useBufferedTrailer({
  currentPath,
  preparePath,
  playing,
  paused = false,
  host = false,
  onEvent,
  onUnavailable,
}: BufferedTrailerOptions) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const preloadVideoRef = useRef<HTMLVideoElement>(null);
  const [prepared, setPrepared] = useState<PreparedTrailer | null>(null);
  const [failedPath, setFailedPath] = useState<string | null>(null);
  const downloadRef = useRef<AbortController | null>(null);
  const loadedPathRef = useRef<string | null>(null);
  const loadedSourceRef = useRef<string | null>(null);
  const loggerRef = useRef(onEvent);
  const unavailableRef = useRef(onUnavailable);
  loggerRef.current = onEvent;
  unavailableRef.current = onUnavailable;

  useEffect(() => {
    setFailedPath(null);
    if (!preparePath) {
      setPrepared(null);
      return;
    }

    const controller = new AbortController();
    downloadRef.current = controller;
    let objectUrl: string | null = null;
    const startedAt = performance.now();
    loggerRef.current('video_prefetch_start', { trailerStreamPath: preparePath });

    void fetchTrailerBlobInChunks(`${API_BASE_URL}${preparePath}`, {
      signal: controller.signal,
      onRetry: (details) => loggerRef.current('video_prefetch_chunk_retry', {
        trailerStreamPath: preparePath,
        ...details,
      }),
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(result.blob);
        setPrepared({ path: preparePath, objectUrl, bytes: result.bytes });
        loggerRef.current('video_prefetch_complete', {
          trailerStreamPath: preparePath,
          bytes: result.bytes,
          chunks: result.chunks,
          retries: result.retries,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setFailedPath(preparePath);
        loggerRef.current('video_prefetch_failed', {
          trailerStreamPath: preparePath,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      downloadRef.current = null;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [preparePath]);

  useEffect(() => {
    // The party TV uses one decoder, even when the browser supports several.
    if (host) return;
    const preloader = preloadVideoRef.current;
    if (!preloader) return;
    if (!prepared) {
      preloader.removeAttribute('src');
      preloader.load();
      return;
    }
    preloader.src = prepared.objectUrl;
    preloader.load();
  }, [prepared, host]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!currentPath) {
      video.removeAttribute('src');
      video.load();
      loadedPathRef.current = null;
      loadedSourceRef.current = null;
      return;
    }

    // On the TV give the range download the countdown to finish. If it
    // misses playback, dedicate the connection to the visible stream.
    if (host && preparePath === currentPath && prepared?.path !== currentPath) {
      if (!playing && failedPath !== currentPath) return;
      downloadRef.current?.abort();
    }

    // Never swap sources underneath an already playing trailer. If the full
    // Blob finishes late, it is retained only as diagnostics/cache value;
    // the normal HTTP stream keeps playing uninterrupted.
    if (playing && loadedPathRef.current === currentPath) return;

    // Once the current round is over, `preparePath` points at the next
    // trailer. Keep the paused current source untouched instead of swapping
    // it back from its Blob to HTTP while the next Blob is being prepared.
    if (loadedPathRef.current === currentPath && preparePath !== currentPath) return;

    const source = prepared?.path === currentPath && preparePath === currentPath
      ? prepared.objectUrl
      : `${API_BASE_URL}${currentPath}`;
    if (loadedPathRef.current === currentPath && loadedSourceRef.current === source) return;
    video.src = source;
    video.load();
    loadedPathRef.current = currentPath;
    loadedSourceRef.current = source;
    loggerRef.current('video_load_start', {
      trailerStreamPath: currentPath,
      sourceKind: prepared?.path === currentPath && preparePath === currentPath ? 'prefetched-blob' : 'http-stream',
      prefetchedBytes: prepared?.path === currentPath && preparePath === currentPath ? prepared.bytes : null,
      video: describeAudioElement(video),
    });
  }, [currentPath, preparePath, playing, prepared, host, failedPath]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const eventTypes = ['loadedmetadata', 'canplay', 'playing', 'waiting', 'stalled', 'error'] as const;
    const listeners = eventTypes.map((eventType) => {
      const listener = () => {
        loggerRef.current(`video_${eventType}`, { video: describeAudioElement(video) });
        if (eventType === 'error') unavailableRef.current?.();
      };
      video.addEventListener(eventType, listener);
      return { eventType, listener };
    });
    return () => listeners.forEach(({ eventType, listener }) => video.removeEventListener(eventType, listener));
  }, [currentPath]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!playing || paused) {
      video.pause();
      return;
    }

    let stopped = false;
    let playPending = false;
    try {
      if (!host) video.currentTime = 0;
    } catch (err) {
      loggerRef.current('video_seek_failed', {
        errorMessage: err instanceof Error ? err.message : String(err),
        video: describeAudioElement(video),
      });
    }

    const tryPlay = () => {
      if (stopped || playPending || !video.paused || (host && video.ended)) return;
      playPending = true;
      void video.play()
        .then(() => loggerRef.current('video_play_success', { video: describeAudioElement(video) }))
        .catch((err: unknown) => {
          loggerRef.current('video_play_rejected', {
            errorName: err instanceof Error ? err.name : null,
            errorMessage: err instanceof Error ? err.message : String(err),
            video: describeAudioElement(video),
          });
          unavailableRef.current?.();
        })
        .finally(() => {
          playPending = false;
        });
    };

    tryPlay();
    video.addEventListener('canplay', tryPlay);
    const retryId = window.setInterval(tryPlay, 1500);
    return () => {
      stopped = true;
      window.clearInterval(retryId);
      video.removeEventListener('canplay', tryPlay);
    };
  }, [playing, currentPath, paused, host]);

  return { videoRef, preloadVideoRef, preparedPath: prepared?.path };
}
