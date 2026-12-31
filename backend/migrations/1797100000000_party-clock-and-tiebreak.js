exports.up = (pgm) => pgm.sql(`
  ALTER TABLE game ADD COLUMN party_paused_at timestamptz, ADD COLUMN finalists uuid[];
  ALTER TABLE round ADD COLUMN finalists uuid[], ADD COLUMN guess_started_at timestamptz;
  ALTER TABLE guess DROP CONSTRAINT guess_guess_type_check,
    ADD CONSTRAINT guess_guess_type_check CHECK (guess_type IN ('position','year'));
  CREATE UNIQUE INDEX one_final_answer ON guess(round_id,user_id) WHERE guess_type='year';
`);

exports.down = (pgm) => pgm.sql(`
  DROP INDEX one_final_answer;
  DELETE FROM guess WHERE guess_type='year';
  ALTER TABLE guess DROP CONSTRAINT guess_guess_type_check,
    ADD CONSTRAINT guess_guess_type_check CHECK (guess_type='position');
  ALTER TABLE round DROP COLUMN finalists, DROP COLUMN guess_started_at;
  ALTER TABLE game DROP COLUMN party_paused_at, DROP COLUMN finalists;
`);
