ALTER TABLE daily_api_cost_ledger ADD COLUMN cost_micros INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(cost_micros) = 'integer' AND cost_micros >= 0);
UPDATE daily_api_cost_ledger SET cost_micros = round(est_cost_usd * 1000000);
ALTER TABLE daily_api_cost_ledger DROP COLUMN est_cost_usd;
