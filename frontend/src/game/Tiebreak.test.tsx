import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tiebreak } from './Tiebreak';
import type { GameState } from './types';
import { apiFetch } from '../api';

vi.mock('../api', () => ({ apiFetch: vi.fn() }));

const game = {
  gameId: 'game', status: 'active', players: [{ userId: 'a', username: 'Anna' }, { userId: 'b', username: 'Max' }],
  currentRound: { roundId: 'round', status: 'guessing', finalists: ['a','b'], submittedUserIds: [] },
} as unknown as GameState;

describe('Stechen', () => {
  it('shows the finalists on TV and keeps spectators read-only', () => {
    const { rerender } = render(<Tiebreak state={game} />);
    expect(screen.getByText(/Anna .* Max/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    rerender(<Tiebreak state={game} userId="c" token="token" />);
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it.each(['playing', 'guessing'] as const)('accepts one finalist answer during %s', status => {
    vi.clearAllMocks();
    render(<Tiebreak state={{ ...game, currentRound: { ...game.currentRound!, status } }} userId="a" token="token" />);
    const input = screen.getByLabelText('Erscheinungsjahr');
    fireEvent.change(input, { target: { value: '19x' } });
    expect(screen.getByRole('button')).toBeDisabled();
    fireEvent.change(input, { target: { value: '1998' } });
    fireEvent.click(screen.getByRole('button'));
    expect(apiFetch).toHaveBeenCalledWith('/games/game/rounds/round/guess', {
      token: 'token', method: 'POST', body: { type: 'year', value: 1998, confirmed: true },
    });
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
