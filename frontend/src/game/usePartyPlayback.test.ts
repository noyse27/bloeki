import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePartyPlayback } from './usePartyPlayback';
import type { GameState } from './types';

afterEach(() => vi.useRealTimers());

it('waits for buffering and the reveal, then signals the end of real playback exactly once', () => {
  vi.useFakeTimers();
  const act = vi.fn();
  const video = { current: document.createElement('video') };
  const time = new Date().toISOString();
  const state = { gameId: 'g', gameStartedAt: time, status: 'active', isParty: true } as GameState;
  const { rerender, unmount } = renderHook(({ game, ready }) => usePartyPlayback(game, 'g', act, ready, video),
    { initialProps: { game: state, ready: false } });
  vi.advanceTimersByTime(7000);
  expect(act).not.toHaveBeenCalled();
  rerender({ game: state, ready: true });
  vi.advanceTimersByTime(1);
  expect(act).toHaveBeenCalledWith('round', { gameId: 'g', previousRoundId: null });
  const playing = { ...state, currentRound: { roundId: 'a', status: 'playing' } } as GameState;
  rerender({ game: playing, ready: true });
  for (let second = 1; second <= 29; second++) {
    video.current.currentTime = second;
    vi.advanceTimersByTime(1000);
  }
  expect(act).toHaveBeenCalledTimes(1);
  video.current.dispatchEvent(new Event('ended'));
  expect(act).toHaveBeenLastCalledWith('played', { gameId: 'g', roundId: 'a' });
  const resolved = { ...state, currentRound: { roundId: 'a', status: 'resolved', endedAt: new Date().toISOString() } } as GameState;
  rerender({ game: resolved, ready: true });
  vi.advanceTimersByTime(7999);
  expect(act).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  expect(act).toHaveBeenLastCalledWith('round', { gameId: 'g', previousRoundId: 'a' });
  unmount();
});

it('gives a stalled TV eight seconds after the last playback progress', () => {
  vi.useFakeTimers();
  const act = vi.fn();
  const video = { current: document.createElement('video') };
  const game = { gameId: 'g', status: 'active', isParty: true,
    currentRound: { roundId: 'a', status: 'playing' } } as GameState;
  const { unmount } = renderHook(() => usePartyPlayback(game, 'g', act, true, video));
  vi.advanceTimersByTime(6000);
  video.current.currentTime = 1;
  vi.advanceTimersByTime(8999);
  expect(act).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(act).toHaveBeenCalledWith('played', { gameId: 'g', roundId: 'a' });
  unmount();
});

it('does not advance paused parties, regular matches or unpaired displays', () => {
  vi.useFakeTimers();
  const act = vi.fn();
  const game = { gameId: 'g', status: 'active', isParty: true } as GameState;
  renderHook(() => usePartyPlayback({ ...game, pausedAt: 'paused' }, 'g', act, true, { current: null }));
  renderHook(() => usePartyPlayback({ ...game, isParty: false }, 'g', act, true, { current: null }));
  renderHook(() => usePartyPlayback(game, 'g', undefined, true, { current: null }));
  vi.advanceTimersByTime(60000);
  expect(act).not.toHaveBeenCalled();
});
