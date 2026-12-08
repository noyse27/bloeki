import { PoolClient } from 'pg';
import { pool } from '../db/pool';

type Queryable = PoolClient | typeof pool;

// Erster mit 10 richtigen Karten gewinnt.
export const WIN_CARD_THRESHOLD = 10;

export interface CardStanding {
  userId: string;
  cardCount: number;
  isGuest: boolean;
}

async function fetchStandings(client: Queryable, gameId: string, tableId: string): Promise<CardStanding[]> {
  const result = await client.query(
    `SELECT s.user_id, u.guest_table_id IS NOT NULL AS is_guest, COUNT(tc.id)::int AS card_count
     FROM table_seat s
     JOIN app_user u ON u.id = s.user_id
     LEFT JOIN timeline_card tc ON tc.game_id = $1 AND tc.user_id = s.user_id
     WHERE s.table_id = $2 AND s.seat_type = 'player' AND s.left_at IS NULL
     GROUP BY s.user_id, u.guest_table_id`,
    [gameId, tableId],
  );
  return result.rows.map((row) => ({ userId: row.user_id, cardCount: row.card_count, isGuest: row.is_guest }));
}

// Nach jeder Runde, die eine Karte vergeben kann: prueft, ob jemand (oder
// mehrere gleichzeitig) die Gewinnschwelle erreicht hat. Anders als songster
// (das bei einem Gleichstand eine eigene Stichrunden-/Bonusrunden-Mechanik
// mit exaktem Jahresraten startet - Teil der hier bewusst entfernten
// Token-Mechanik) spielt bloeki bei einem Gleichstand auf der
// Gewinnschwelle einfach normal weiter: das Spiel endet erst, wenn genau
// ein Spieler die meisten Karten haelt und mindestens WIN_CARD_THRESHOLD
// erreicht hat.
export async function checkForWinOrTie(
  client: Queryable,
  gameId: string,
): Promise<{ winnerUserId: string } | { tiedUserIds: string[] } | { none: true }> {
  const gameResult = await client.query(`SELECT table_id FROM game WHERE id = $1`, [gameId]);
  const tableId = gameResult.rows[0].table_id;

  const standings = await fetchStandings(client, gameId, tableId);
  const maxCards = Math.max(0, ...standings.map((s) => s.cardCount));
  if (maxCards < WIN_CARD_THRESHOLD) {
    return { none: true };
  }

  const leaders = standings.filter((s) => s.cardCount === maxCards);
  if (leaders.length === 1) {
    return { winnerUserId: leaders[0].userId };
  }
  return { tiedUserIds: leaders.map((l) => l.userId) };
}

// Punktet den Gewinner, gutschreibt +5 Karma an jeden, der die Partie
// beendet hat, und schliesst Spiel und Tisch ab. Bei Solo-Tischen (is_solo)
// komplett uebersprungen: ein Solo-Spieler "gewinnt" jede Partie garantiert
// gegen niemanden, risikofrei - score_points/karma_points/games_played
// sowie der globale "total_games_finished"-Zaehler duerfen sich dadurch
// nicht bewegen, sonst liesse sich die Rangliste per Solo-Grinding farmen
// (siehe rankScore.ts: games_played steckt auch im Nenner).
export async function finishGame(
  client: Queryable,
  gameId: string,
  winnerUserId: string,
): Promise<void> {
  const gameResult = await client.query(
    `SELECT g.table_id, t.is_solo FROM game g JOIN game_table t ON t.id = g.table_id WHERE g.id = $1`,
    [gameId],
  );
  const { table_id: tableId, is_solo: isSolo } = gameResult.rows[0];

  const standings = await fetchStandings(client, gameId, tableId);
  if (!isSolo) {
    const rankedPlayers = standings.filter((standing) => !standing.isGuest);
    if (rankedPlayers.some((standing) => standing.userId === winnerUserId)) {
      const winPoints = rankedPlayers.length;
      await client.query(
        `INSERT INTO score_ledger (user_id, game_id, delta, reason) VALUES ($1, $2, $3, 'match_win')`,
        [winnerUserId, gameId, winPoints],
      );
      await client.query('UPDATE app_user SET score_points = score_points + $1 WHERE id = $2', [winPoints, winnerUserId]);
    }

    for (const standing of rankedPlayers) {
      await client.query(
        `INSERT INTO karma_ledger (user_id, game_id, delta, reason) VALUES ($1, $2, 5, 'match_completed')`,
        [standing.userId, gameId],
      );
      await client.query(`UPDATE app_user SET karma_points = karma_points + 5 WHERE id = $1`, [
        standing.userId,
      ]);

      // games_played zaehlt "am Tisch gesessen und mindestens eine Runde
      // gespielt" - eine guess-Zeile ist das eigentliche Signal dafuer, nicht
      // nur das Sitzen. Nur den bis zum Spielende aktiven Spielern
      // gutgeschrieben, konsistent mit applyEarlyLeavePenalty unten.
      const playedResult = await client.query(
        `SELECT EXISTS(
           SELECT 1 FROM guess g JOIN round r ON r.id = g.round_id
           WHERE r.game_id = $1 AND g.user_id = $2
         ) AS played`,
        [gameId, standing.userId],
      );
      if (playedResult.rows[0].played) {
        await client.query(`UPDATE app_user SET games_played = games_played + 1 WHERE id = $1`, [
          standing.userId,
        ]);
      }
    }
  }

  await client.query(
    `UPDATE game SET status = 'finished', winner_user_id = $1, ended_at = NOW() WHERE id = $2`,
    [winnerUserId, gameId],
  );
  await client.query(`UPDATE game_table SET state = 'finished', match_ended_at = NOW() WHERE id = $1`, [tableId]);

  const playlistResult = await client.query(`SELECT id FROM game_trailer_playlist WHERE game_id = $1`, [gameId]);
  if ((playlistResult.rowCount ?? 0) > 0) {
    await client.query(
      `INSERT INTO game_trailer_playlist_item
         (playlist_id, position, trailer_ref_id, imdb_id, title, year_value)
       SELECT $1, r.index_no, tr.id, tr.imdb_id, tr.title, tr.year_value
       FROM round r JOIN trailer_ref tr ON tr.id = r.trailer_id
       WHERE r.game_id = $2 AND r.status = 'resolved'
       ORDER BY r.index_no
       ON CONFLICT (playlist_id, position) DO NOTHING`,
      [playlistResult.rows[0].id, gameId],
    );
  }

  if (!isSolo && standings.some((standing) => !standing.isGuest)) {
    // Ueberlebt die Tisch-Bereinigung nach ~1h Inaktivitaet (siehe
    // tableCleanup.ts) - der "insgesamt gespielte Spiele"-Zaehler auf der
    // Startseite zaehlt sonst nicht mehr korrekt, sobald alte Tische
    // hart geloescht werden.
    await client.query(
      `INSERT INTO system_setting (key, value) VALUES ('total_games_finished', '1')
       ON CONFLICT (key) DO UPDATE SET value = (system_setting.value::int + 1)::text, updated_at = NOW()`,
    );
  }
}

// Vorzeitiges Verlassen mitten in der Partie kostet -5, plus -1 pro
// weiterem noch sitzenden Spieler. Ueber das Ledger selbst dedupliziert, so
// dass ein wiederholt getriggerter Check niemanden doppelt bestraft. Bei
// Solo-Tischen komplett uebersprungen, konsistent mit finishGame() oben -
// karma_points darf sich fuer eine Solo-Partie in keine Richtung bewegen.
export async function applyEarlyLeavePenalty(
  client: Queryable,
  gameId: string,
  tableId: string,
  userId: string,
): Promise<void> {
  const tableResult = await client.query(`SELECT t.is_solo, u.guest_table_id FROM game_table t CROSS JOIN app_user u WHERE t.id = $1 AND u.id = $2`, [tableId, userId]);
  if (!tableResult.rows[0] || tableResult.rows[0].is_solo || tableResult.rows[0].guest_table_id) {
    return;
  }

  const alreadyPenalizedResult = await client.query(
    `SELECT id FROM karma_ledger WHERE user_id = $1 AND game_id = $2 AND reason = 'early_leave'`,
    [userId, gameId],
  );
  if ((alreadyPenalizedResult.rowCount ?? 0) > 0) {
    return;
  }

  const remainingPlayersResult = await client.query(
    `SELECT COUNT(*)::int AS count FROM table_seat
     WHERE table_id = $1 AND seat_type = 'player' AND left_at IS NULL AND user_id != $2
       AND EXISTS (SELECT 1 FROM app_user u WHERE u.id = table_seat.user_id AND u.guest_table_id IS NULL)`,
    [tableId, userId],
  );
  const penalty = -5 - remainingPlayersResult.rows[0].count;

  await client.query(
    `INSERT INTO karma_ledger (user_id, game_id, delta, reason) VALUES ($1, $2, $3, 'early_leave')`,
    [userId, gameId, penalty],
  );
  await client.query(`UPDATE app_user SET karma_points = karma_points + $1 WHERE id = $2`, [
    penalty,
    userId,
  ]);
}
