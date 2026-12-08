CREATE INDEX jobs_queued_available ON jobs(available_at,id) WHERE status='queued';
CREATE INDEX jobs_running_expiry ON jobs(lease_expires_at) WHERE status='running';
DROP INDEX jobs_claim;
