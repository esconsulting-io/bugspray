ALTER TABLE findings ADD COLUMN analysis TEXT;
ALTER TABLE findings ADD COLUMN analysis_confidence TEXT CHECK (analysis_confidence IN ('low', 'medium', 'high'));
