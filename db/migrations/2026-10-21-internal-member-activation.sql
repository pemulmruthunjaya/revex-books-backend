-- Explicit guarded runner only; no existing table or business row is altered.
CREATE TABLE internal_member_invitations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  target_user_id INT NOT NULL,
  authorizer_user_id INT NOT NULL,
  capability VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  purpose VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  version INT UNSIGNED NOT NULL,
  replaces_id BIGINT UNSIGNED NULL,
  operation_key_hash BINARY(32) NOT NULL,
  intent_hash BINARY(32) NOT NULL,
  token_hash BINARY(32) NULL,
  state ENUM('PENDING','REVOKED','ACTIVATED') NOT NULL,
  issued_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  subscription_end_at DATETIME(6) NOT NULL,
  activated_at DATETIME(6) NULL,
  revoked_at DATETIME(6) NULL,
  current_user_id INT GENERATED ALWAYS AS (CASE WHEN state IN ('PENDING','ACTIVATED') THEN target_user_id ELSE NULL END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_im_scope (id,company_id,target_user_id),
  UNIQUE KEY uq_im_version (company_id,target_user_id,version),
  UNIQUE KEY uq_im_operation (company_id,operation_key_hash),
  UNIQUE KEY uq_im_token (token_hash),
  UNIQUE KEY uq_im_current (company_id,current_user_id),
  UNIQUE KEY uq_im_replacement (replaces_id),
  KEY fk_im_target (target_user_id,company_id),
  KEY fk_im_authorizer (authorizer_user_id,company_id),
  KEY fk_im_prior (replaces_id,company_id,target_user_id),
  CONSTRAINT fk_im_target FOREIGN KEY (target_user_id,company_id) REFERENCES users(id,company_id),
  CONSTRAINT fk_im_authorizer FOREIGN KEY (authorizer_user_id,company_id) REFERENCES users(id,company_id),
  CONSTRAINT fk_im_prior FOREIGN KEY (replaces_id,company_id,target_user_id) REFERENCES internal_member_invitations(id,company_id,target_user_id),
  CONSTRAINT chk_im_scope CHECK (company_id=9 AND authorizer_user_id=19 AND target_user_id<>authorizer_user_id AND capability='INVENTORY_VALUATION_EVIDENCE_PREPARE' AND purpose='Company 9 independent inventory evidence preparation'),
  CONSTRAINT chk_im_version CHECK ((version=1 AND replaces_id IS NULL) OR (version>1 AND replaces_id IS NOT NULL)),
  CONSTRAINT chk_im_expiry CHECK (expires_at>issued_at AND expires_at<=subscription_end_at AND expires_at<=DATE_ADD(issued_at,INTERVAL 24 HOUR)),
  CONSTRAINT chk_im_state CHECK ((state='PENDING' AND token_hash IS NOT NULL AND activated_at IS NULL AND revoked_at IS NULL) OR (state='REVOKED' AND token_hash IS NULL AND activated_at IS NULL AND revoked_at IS NOT NULL) OR (state='ACTIVATED' AND token_hash IS NULL AND activated_at IS NOT NULL AND revoked_at IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- @statement
CREATE TRIGGER trg_im_insert BEFORE INSERT ON internal_member_invitations FOR EACH ROW
BEGIN
  IF NEW.state <> 'PENDING' OR NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.target_user_id AND company_id=NEW.company_id AND role='staff' AND access_role='auditor' AND is_active=1 AND activation_required=1 AND email='fy.preparer@revexbooks.com' AND name='RevEx FY Pilot Preparer')
    OR NOT EXISTS (SELECT 1 FROM users WHERE id=NEW.authorizer_user_id AND company_id=NEW.company_id AND role='owner' AND is_active=1 AND activation_required=0)
    OR (NEW.version>1 AND NOT EXISTS (SELECT 1 FROM internal_member_invitations WHERE id=NEW.replaces_id AND company_id=NEW.company_id AND target_user_id=NEW.target_user_id AND version=NEW.version-1 AND state='REVOKED')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='INTERNAL_MEMBER_PROVENANCE_INVALID';
  END IF;
END;
-- @statement
CREATE TRIGGER trg_im_update BEFORE UPDATE ON internal_member_invitations FOR EACH ROW
BEGIN
  IF NOT (OLD.id<=>NEW.id) OR NOT (OLD.company_id<=>NEW.company_id) OR NOT (OLD.target_user_id<=>NEW.target_user_id) OR NOT (OLD.authorizer_user_id<=>NEW.authorizer_user_id)
    OR NOT (CAST(OLD.capability AS BINARY)<=>CAST(NEW.capability AS BINARY)) OR NOT (CAST(OLD.purpose AS BINARY)<=>CAST(NEW.purpose AS BINARY))
    OR NOT (OLD.version<=>NEW.version) OR NOT (OLD.replaces_id<=>NEW.replaces_id) OR NOT (OLD.operation_key_hash<=>NEW.operation_key_hash) OR NOT (OLD.intent_hash<=>NEW.intent_hash)
    OR NOT (OLD.issued_at<=>NEW.issued_at) OR NOT (OLD.expires_at<=>NEW.expires_at) OR NOT (OLD.subscription_end_at<=>NEW.subscription_end_at)
    OR OLD.state<>'PENDING' OR NEW.state NOT IN ('REVOKED','ACTIVATED') OR NEW.token_hash IS NOT NULL
    OR (NEW.state='REVOKED' AND OLD.expires_at>UTC_TIMESTAMP(6)) OR (NEW.state='ACTIVATED' AND OLD.expires_at<=UTC_TIMESTAMP(6)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='INTERNAL_MEMBER_PROVENANCE_IMMUTABLE';
  END IF;
END;
-- @statement
CREATE TRIGGER trg_im_delete BEFORE DELETE ON internal_member_invitations FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='INTERNAL_MEMBER_PROVENANCE_IMMUTABLE';
END;
