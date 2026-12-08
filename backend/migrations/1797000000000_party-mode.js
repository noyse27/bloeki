exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE game_table ADD COLUMN party_token text UNIQUE;
    CREATE UNIQUE INDEX party_join_code_idx ON game_table (join_code) WHERE party_token IS NOT NULL;
    ALTER TABLE app_user ADD COLUMN guest_table_id uuid;
    CREATE INDEX party_guest_table_idx ON app_user (guest_table_id) WHERE guest_table_id IS NOT NULL;
    CREATE INDEX party_name_lookup_idx ON app_user (lower(btrim(username)));

    -- Preserve existing accounts whose names differ only by case. Every
    -- write to a name shared with a guest is serialized across both flows.
    CREATE FUNCTION enforce_party_guest_name() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE name_key text := lower(btrim(NEW.username));
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended(name_key, 0));
      IF EXISTS (
        SELECT 1 FROM app_user
        WHERE lower(btrim(username)) = name_key AND id <> NEW.id
          AND (guest_table_id IS NOT NULL OR NEW.guest_table_id IS NOT NULL)
      ) THEN
        RAISE unique_violation USING CONSTRAINT = 'party_guest_name';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER party_guest_name_guard BEFORE INSERT OR UPDATE OF username ON app_user
      FOR EACH ROW EXECUTE FUNCTION enforce_party_guest_name();
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER party_guest_name_guard ON app_user;
    DROP FUNCTION enforce_party_guest_name();
    DROP INDEX party_name_lookup_idx;
    DROP INDEX party_guest_table_idx;
    DROP INDEX party_join_code_idx;
    ALTER TABLE app_user DROP COLUMN guest_table_id;
    ALTER TABLE game_table DROP COLUMN party_token;
  `);
};
