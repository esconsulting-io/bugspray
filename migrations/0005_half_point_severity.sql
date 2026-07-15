UPDATE findings
SET severity = CASE
  WHEN severity < 3 THEN MAX(1.0, MIN(2.5, ROUND(severity * 2) / 2.0))
  WHEN severity < 5 THEN MIN(4.5, ROUND(severity * 2) / 2.0)
  WHEN severity < 7 THEN MIN(6.5, ROUND(severity * 2) / 2.0)
  WHEN severity < 9 THEN MIN(8.5, ROUND(severity * 2) / 2.0)
  WHEN severity < 10 THEN MIN(9.5, ROUND(severity * 2) / 2.0)
  ELSE 10.0
END
WHERE severity < 1 OR severity > 10 OR severity * 2 != CAST(severity * 2 AS INTEGER);

CREATE TRIGGER findings_half_point_severity_insert
BEFORE INSERT ON findings
WHEN NEW.severity < 1 OR NEW.severity > 10 OR NEW.severity * 2 != CAST(NEW.severity * 2 AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, 'severity must be between 1.0 and 10.0 in 0.5 increments');
END;

CREATE TRIGGER findings_half_point_severity_update
BEFORE UPDATE OF severity ON findings
WHEN NEW.severity < 1 OR NEW.severity > 10 OR NEW.severity * 2 != CAST(NEW.severity * 2 AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, 'severity must be between 1.0 and 10.0 in 0.5 increments');
END;
