import { useEffect, useRef } from 'react';
import type { HostAction } from '../pages/PartyHost';
import type { GameState } from './types';

export function usePartyPlayback(state: GameState | null, gameId: string | null, hostAction: HostAction | undefined,
  buffered: boolean, videoRef: { current: HTMLVideoElement | null }) {
  const round = state?.currentRound;
  const roundId = round?.roundId;
  const roundStatus = round?.status;
  const actionRef = useRef(hostAction);
  actionRef.current = hostAction;
  const paused = !!state?.pausedAt;
  const activeParty = !!hostAction && state?.gameId === gameId && state?.isParty && state.status === 'active';
  const canAdvance = activeParty && !paused && (!round || round.status === 'resolved');
  const endedAt = round?.endedAt;
  const startedAt = state?.gameStartedAt;
  useEffect(() => {
    if (!canAdvance || !gameId) return;
    // Allow time for the initial deal or reveal. Fall back to the normal
    // stream after a failed prefetch. Retries carry the previous round ID.
    const since = Date.now() - Date.parse(endedAt ?? startedAt ?? '');
    const delay = Math.max(0, (roundId ? 8000 : 6000) - (Number.isFinite(since) ? since : 0));
    const start = () => actionRef.current?.('round', { gameId, previousRoundId: roundId ?? null });
    let retry: number | undefined;
    const timeout = window.setTimeout(() => {
      start();
      retry = window.setInterval(start, 5000);
    }, buffered ? delay : Math.max(delay, 20000));
    return () => { window.clearTimeout(timeout); window.clearInterval(retry); };
  }, [canAdvance, gameId, roundId, endedAt, startedAt, buffered]);

  useEffect(() => {
    if (!activeParty || paused || roundStatus !== 'playing') return;
    const video = videoRef.current;
    if (!video) return;
    const done = () => actionRef.current?.('played', { gameId, roundId });
    // A stalled TV must not hold the room until the server's disconnect timeout.
    let position = video.currentTime;
    let lastProgress = Date.now();
    const retry = window.setInterval(() => {
      if (video.currentTime !== position) {
        position = video.currentTime;
        lastProgress = Date.now();
      }
      if (video.ended || Date.now() - lastProgress >= 8000) done();
    }, 1000);
    video.addEventListener('ended', done);
    return () => { video.removeEventListener('ended', done); window.clearInterval(retry); };
  }, [activeParty, paused, gameId, roundId, roundStatus, videoRef]);

  return { activeParty, canAdvance, paused };
}
