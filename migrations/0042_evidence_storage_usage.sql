CREATE INDEX assets_evidence_hash ON assets(evidence_id, sha256);

CREATE TABLE evidence_storage_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL,
  objects INTEGER NOT NULL,
  thumbnails INTEGER NOT NULL
);

INSERT INTO evidence_storage_usage (id, bytes, objects, thumbnails)
SELECT 1, COALESCE(SUM(size + thumbnail_size), 0), COUNT(*),
       COALESCE(SUM(thumbnail_key IS NOT NULL), 0)
FROM assets;

CREATE TRIGGER evidence_storage_asset_insert AFTER INSERT ON assets
BEGIN
  UPDATE evidence_storage_usage
  SET bytes = bytes + NEW.size + NEW.thumbnail_size,
      objects = objects + 1,
      thumbnails = thumbnails + (NEW.thumbnail_key IS NOT NULL)
  WHERE id = 1;
END;

CREATE TRIGGER evidence_storage_asset_update AFTER UPDATE OF size, thumbnail_size, thumbnail_key ON assets
WHEN NEW.size != OLD.size OR NEW.thumbnail_size != OLD.thumbnail_size
     OR (NEW.thumbnail_key IS NULL) != (OLD.thumbnail_key IS NULL)
BEGIN
  UPDATE evidence_storage_usage
  SET bytes = bytes + NEW.size + NEW.thumbnail_size - OLD.size - OLD.thumbnail_size,
      thumbnails = thumbnails + (NEW.thumbnail_key IS NOT NULL) - (OLD.thumbnail_key IS NOT NULL)
  WHERE id = 1;
END;

CREATE TRIGGER evidence_storage_asset_delete AFTER DELETE ON assets
BEGIN
  UPDATE evidence_storage_usage
  SET bytes = bytes - OLD.size - OLD.thumbnail_size,
      objects = objects - 1,
      thumbnails = thumbnails - (OLD.thumbnail_key IS NOT NULL)
  WHERE id = 1;
END;
