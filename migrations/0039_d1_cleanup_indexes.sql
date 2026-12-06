CREATE INDEX evidence_observations_job ON evidence_observations(job_id) WHERE job_id IS NOT NULL;
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE INDEX oauth_states_expiry ON oauth_states(expires_at);
CREATE INDEX rate_limits_expiry ON rate_limits(expires_at);
CREATE INDEX checkout_attempts_bucket ON checkout_attempts(bucket);
