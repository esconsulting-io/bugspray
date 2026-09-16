ALTER TABLE surface_coverage
  ADD COLUMN route_family TEXT NOT NULL DEFAULT '/'
  CHECK (length(route_family) > 0 AND substr(route_family, 1, 1) = '/');

UPDATE surface_coverage
SET route_family = CASE
  WHEN route = '/' OR instr(substr(route, 2), '/') = 0 THEN route
  ELSE substr(route, 1, instr(substr(route, 2), '/'))
END;

CREATE INDEX surface_coverage_family_idx
  ON surface_coverage(application_origin, route_family, route, workflow);

CREATE TRIGGER surface_coverage_family_limit
BEFORE INSERT ON surface_coverage
WHEN NOT EXISTS (
  SELECT 1 FROM surface_coverage
  WHERE application_origin = NEW.application_origin
    AND route_family = NEW.route_family
    AND route = NEW.route
    AND workflow = NEW.workflow
)
AND (
  SELECT COUNT(*) FROM (
    SELECT route, workflow FROM surface_coverage
    WHERE application_origin = NEW.application_origin AND route_family = NEW.route_family
    GROUP BY route, workflow
  )
) >= 50
BEGIN
  SELECT RAISE(ABORT, 'surface coverage route family limit reached; use a canonical route template');
END;
