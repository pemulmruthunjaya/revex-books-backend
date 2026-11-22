-- Additive manual journal provenance. Execute only through the SHA-pinned runner.
-- @statement
CREATE TABLE manual_journal_operations (
  company_id INT NOT NULL,
  idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  canonical_request LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  journal_entry_id INT NOT NULL,
  actor_id INT NOT NULL,
  financial_year_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (company_id,idempotency_key),
  UNIQUE KEY uq_manual_journal_result (journal_entry_id),
  KEY idx_manual_journal_actor (actor_id),
  KEY idx_manual_journal_fy (financial_year_id,company_id),
  CONSTRAINT fk_manual_journal_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_manual_journal_result FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_manual_journal_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_manual_journal_fy FOREIGN KEY (financial_year_id,company_id) REFERENCES financial_years(id,company_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT chk_manual_journal_request CHECK (JSON_VALID(canonical_request))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- @statement
CREATE TRIGGER manual_journal_operation_insert BEFORE INSERT ON manual_journal_operations FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id=NEW.journal_entry_id AND j.company_id=NEW.company_id AND j.financial_year_id=NEW.financial_year_id AND j.created_by=NEW.actor_id AND j.source_type='manual' AND j.source_id IS NULL AND j.status=1 AND j.total_debit=j.total_credit AND j.total_debit>0) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_INVALID';
  END IF;
  IF EXISTS (SELECT 1 FROM journal_entry_details d JOIN accounts a ON a.id=d.account_id WHERE d.journal_entry_id=NEW.journal_entry_id AND a.company_id<>NEW.company_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_INVALID';
  END IF;
END;
-- @statement
CREATE TRIGGER manual_journal_operation_update BEFORE UPDATE ON manual_journal_operations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
END;
-- @statement
CREATE TRIGGER manual_journal_operation_delete BEFORE DELETE ON manual_journal_operations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
END;
-- @statement
CREATE TRIGGER manual_journal_header_update BEFORE UPDATE ON journal_entries FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM manual_journal_operations WHERE journal_entry_id=OLD.id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
  END IF;
END;
-- @statement
CREATE TRIGGER manual_journal_header_delete BEFORE DELETE ON journal_entries FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM manual_journal_operations WHERE journal_entry_id=OLD.id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
  END IF;
END;
-- @statement
CREATE TRIGGER manual_journal_detail_insert BEFORE INSERT ON journal_entry_details FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM manual_journal_operations WHERE journal_entry_id=NEW.journal_entry_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
  END IF;
END;
-- @statement
CREATE TRIGGER manual_journal_detail_update BEFORE UPDATE ON journal_entry_details FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM manual_journal_operations WHERE journal_entry_id IN (OLD.journal_entry_id,NEW.journal_entry_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
  END IF;
END;
-- @statement
CREATE TRIGGER manual_journal_detail_delete BEFORE DELETE ON journal_entry_details FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM manual_journal_operations WHERE journal_entry_id=OLD.journal_entry_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
  END IF;
END;
-- @statement
CREATE TRIGGER manual_journal_account_identity BEFORE UPDATE ON accounts FOR EACH ROW
BEGIN
  IF (NOT (OLD.id <=> NEW.id) OR NOT (OLD.company_id <=> NEW.company_id) OR NOT (OLD.account_type <=> NEW.account_type)) AND EXISTS (SELECT 1 FROM journal_entry_details d JOIN manual_journal_operations o ON o.journal_entry_id=d.journal_entry_id WHERE d.account_id=OLD.id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MANUAL_JOURNAL_PROVENANCE_IMMUTABLE';
  END IF;
END;
