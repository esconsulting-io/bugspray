ALTER TABLE findings ADD COLUMN public_number INTEGER;

ALTER TABLE settings ADD COLUMN next_finding_number INTEGER NOT NULL DEFAULT 1;

WITH numbered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS public_number
  FROM findings
)
UPDATE findings
SET public_number = (
  SELECT numbered.public_number
  FROM numbered
  WHERE numbered.id = findings.id
);

UPDATE settings
SET next_finding_number = COALESCE((SELECT MAX(public_number) + 1 FROM findings), 1)
WHERE id = 1;

CREATE UNIQUE INDEX findings_public_number_idx ON findings(public_number);

CREATE TRIGGER findings_assign_public_number
AFTER INSERT ON findings
WHEN NEW.public_number IS NULL
BEGIN
  UPDATE findings
  SET public_number = (SELECT next_finding_number FROM settings WHERE id = 1)
  WHERE id = NEW.id;

  UPDATE settings
  SET next_finding_number = next_finding_number + 1
  WHERE id = 1;
END;
