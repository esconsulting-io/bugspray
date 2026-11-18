-- How describe-ui-change detects design-system components and surfaces for a UI review project:
-- { preset: "acorn" } or { preset: "custom", componentSources, surfaces } as validated by
-- apps/shared/ui-change-detection.ts. Null (every project saved before this column) means not configured,
-- so the script falls back to the Acorn preset and warns.
-- Not re-runnable: the local SQLite server adds the column in initializeDesignRules instead of this file.
ALTER TABLE ui_review_projects ADD COLUMN change_detection TEXT CHECK (change_detection IS NULL OR json_valid(change_detection));
