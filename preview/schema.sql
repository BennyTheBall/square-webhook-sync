-- Apply only to the isolated test database. No inventory or webhook tables are modified.
CREATE TABLE IF NOT EXISTS shadow_events (
  event_key CHAR(64) PRIMARY KEY,
  payload JSON NOT NULL,
  recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS shadow_runs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  started_ms BIGINT NOT NULL,
  location_id VARCHAR(100) NOT NULL,
  full_day DATE NULL,
  report JSON NOT NULL,
  INDEX (full_day)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS shadow_wake (
  channel VARCHAR(20) PRIMARY KEY,
  revision BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS shadow_email (
  report_day DATE PRIMARY KEY,
  sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
