-- Keep the original namespace when a set is renamed. Reserve AC for the shared Acorn set.
CREATE TABLE IF NOT EXISTS design_rule_prefixes (
  rule_set_id TEXT PRIMARY KEY REFERENCES design_rule_sets(id),
  prefix TEXT NOT NULL UNIQUE
);
INSERT INTO design_rule_prefixes (rule_set_id, prefix)
SELECT id, CASE name WHEN 'acorn-ui' THEN 'AC' WHEN 'ac' THEN 'AC~1' ELSE upper(name) END
FROM design_rule_sets s WHERE NOT EXISTS (SELECT 1 FROM design_rule_prefixes WHERE rule_set_id = s.id);

CREATE TRIGGER IF NOT EXISTS design_rule_assign_prefix AFTER INSERT ON design_rule_sets
BEGIN
  INSERT INTO design_rule_prefixes (rule_set_id, prefix)
  SELECT NEW.id, CASE WHEN p = 'AC' AND NEW.name <> 'acorn-ui' OR EXISTS (SELECT 1 FROM design_rule_prefixes WHERE prefix = p)
    THEN p || '~' || (SELECT COUNT(*) + 1 FROM design_rule_prefixes) ELSE p END
  FROM (SELECT CASE NEW.name WHEN 'acorn-ui' THEN 'AC' ELSE upper(NEW.name) END AS p);
END;

-- Reserve numbers for retired rules as well. The first revision, then ID, orders historical imports.
CREATE TABLE IF NOT EXISTS design_rule_numbers (
  rule_set_id TEXT NOT NULL REFERENCES design_rule_sets(id),
  rule_id TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number > 0),
  PRIMARY KEY (rule_set_id, rule_id),
  UNIQUE (rule_set_id, number)
);
INSERT INTO design_rule_numbers (rule_set_id, rule_id, number)
SELECT rule_set_id, rule_id, row_number() OVER (PARTITION BY rule_set_id ORDER BY min(sequence), rule_id)
FROM design_rule_revision_changes c
WHERE NOT EXISTS (SELECT 1 FROM design_rule_numbers n WHERE n.rule_set_id = c.rule_set_id)
GROUP BY rule_set_id, rule_id;

CREATE TRIGGER IF NOT EXISTS design_rule_assign_number AFTER INSERT ON design_rule_revision_changes
WHEN NOT EXISTS (SELECT 1 FROM design_rule_numbers WHERE rule_set_id = NEW.rule_set_id AND rule_id = NEW.rule_id)
BEGIN
  INSERT INTO design_rule_numbers (rule_set_id, rule_id, number)
  SELECT NEW.rule_set_id, NEW.rule_id, coalesce(max(number), 0) + 1
  FROM design_rule_numbers WHERE rule_set_id = NEW.rule_set_id;
END;

CREATE VIEW IF NOT EXISTS design_rule_references AS
SELECT n.rule_set_id, n.rule_id, p.prefix || '-' || printf('%03d', n.number) AS reference
FROM design_rule_numbers n JOIN design_rule_prefixes p USING (rule_set_id);
