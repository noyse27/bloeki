import { pool } from '../db/pool';
import { broadcastGame } from '../realtime/broadcast';
import { COUNTDOWN_MS, GUESS_WINDOW_MS, TRAILER_DURATION_MS, reserveNextTrailer, resolveRound } from './roundEngine';

// Only the paired device can signal playback completion. The clock also
// survives a server restart and bounds the wait if the TV disconnects.
export async function finishPlayback(gameId: string, roundId: string) {
  const result = await pool.query(
    `UPDATE round r SET status='guessing', guess_started_at=clock_timestamp()
     FROM game g JOIN game_table t ON t.id=g.table_id
     WHERE r.id=$1 AND r.game_id=$2 AND g.id=r.game_id AND t.party_token IS NOT NULL
       AND g.status='active' AND g.party_paused_at IS NULL AND r.status='playing'`, [roundId, gameId]);
  if (result.rowCount) await broadcastGame(gameId);
}

export async function pauseParty(gameId: string, pause: boolean) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT id FROM round WHERE game_id=$1 AND status IN ('countdown','playing','guessing') FOR UPDATE", [gameId]);
    const { rows: [game] } = await client.query(
      "SELECT party_paused_at FROM game WHERE id=$1 AND status='active' FOR UPDATE", [gameId]);
    if (game && pause !== Boolean(game.party_paused_at)) {
      if (!pause) {
        await client.query(
          `UPDATE round SET started_at=started_at+(now()-$2::timestamptz),
             guess_started_at=guess_started_at+(now()-$2::timestamptz)
           WHERE game_id=$1 AND status IN ('countdown','playing','guessing')`, [gameId,game.party_paused_at]);
      }
      await client.query('UPDATE game SET party_paused_at=CASE WHEN $2 THEN now() END WHERE id=$1', [gameId,pause]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  await broadcastGame(gameId);
}

export async function tickParties() {
  const due = await pool.query(
    `SELECT r.id,r.game_id,r.status FROM game g JOIN game_table t ON t.id=g.table_id
     JOIN round r ON r.game_id=g.id
     WHERE g.status='active' AND t.party_token IS NOT NULL AND g.party_paused_at IS NULL AND (
       (r.status='countdown' AND r.started_at <= now()-$1*interval '1 millisecond') OR
       (r.status='playing' AND r.started_at <= now()-$2*interval '1 millisecond') OR
       (r.status='guessing' AND (coalesce(r.guess_started_at,r.started_at) <= now()-$3*interval '1 millisecond'
         OR NOT EXISTS (SELECT 1 FROM table_seat s WHERE s.table_id=t.id AND s.left_at IS NULL
           AND s.seat_type='player' AND (r.finalists IS NULL OR s.user_id=ANY(r.finalists))
           AND NOT EXISTS (SELECT 1 FROM guess a WHERE a.round_id=r.id AND a.user_id=s.user_id AND a.confirmed_at IS NOT NULL))))
     )`, [COUNTDOWN_MS,COUNTDOWN_MS+Math.max(60000,TRAILER_DURATION_MS*2),GUESS_WINDOW_MS]);
  for (const r of due.rows) {
    if (r.status === 'guessing') await resolveRound(r.id);
    else if (r.status === 'playing') await finishPlayback(r.game_id,r.id);
    else {
      const updated = await pool.query(
        `UPDATE round r SET status='playing' FROM game g WHERE r.id=$1 AND r.status='countdown'
           AND g.id=r.game_id AND g.party_paused_at IS NULL AND r.started_at <= now()-$2*interval '1 millisecond'`,
        [r.id,COUNTDOWN_MS]);
      if (updated.rowCount) {
        await broadcastGame(r.game_id);
        await reserveNextTrailer(r.game_id);
      }
    }
  }
}

export function startPartyClock() {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tickParties(); }
    catch (error) { console.error('party clock',error); }
    finally { busy = false; }
  }, 250).unref();
}
