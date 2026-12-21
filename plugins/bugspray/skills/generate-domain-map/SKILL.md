---
name: generate-domain-map
description: Build or update an app's domain map, the ranked list of its objects and fields that decides which fields collection tables and record panels show and in what order. Use when asked to map an app's objects, decide a table's columns or a panel's Details, add an object or field, or explain why a table differs from its record panel.
---

# Generate a domain map

A domain map says what an app's objects are, which of their fields matter most and how the objects relate. From one ranked field list per object you can build a collection table (columns, order, which columns drop first, alignment, default sort), a record or companion panel (header identity and grouped InformationLists) and a waterfall brief (the page's main object and its related objects).

The map is owned by the app and has two parts with separate jobs:

- **The JSON is the single source** for everything structured, such as `src/lib/domain-map.json`. Code reads it. Edit it for any change to an object, field, value or relationship.
- **The Markdown holds only prose**, such as `docs/domain-map.md`: how to read the map and build tables and panels from it, the placement rules and terms that get confused. It states what is true now: no field tables, no decision log, and it is not generated from the JSON. It changes only when a rule changes.

Keep both in the app's repository. Acorn and Bugspray read the map as evidence for a review; never copy it into a rule set, a blueprint or a prompt.

## What the JSON records

- **Value sets:** each value's label, its Badge tone, and whether it is badged or quiet.
- **Per object:** its label and plural, its `object.<name>` icon concept, its List groups, its default sort (ordered keys, each by a value set's order, ascending or descending), and:
  - **Identity:** the field that names a record (rank 0), and its secondary line, such as an ID.
  - **Ranked fields:** each with id, rank, label (the column header and InformationList term, units in the label), format, value set, the related object it refers to, table placement and priority, List group (`header` for the identity) and whether it is optional (left out when empty).
  - **Related objects:** each with its cardinality and form: **link** (a reference to the other record's page), **list** (a section of rows using that object's table) or **count** (a number that opens or filters elsewhere).
  - **Actions:** what someone can do to a record and where, marking the ones that need confirmation.
  - **Where it appears:** the collections, record pages and panels that show it.
  - **Source:** the table, endpoint or derivation it comes from.
  - **Modes:** whether it exists in live, preview and training data, and anything a mode hides.
  - **Today:** what an existing table or panel shows where it differs from the map, until the code is changed.

## Build or update the map

1. **Gather the objects from the sources.** Read the database migrations or schema, the frontend types, the existing table column definitions, the design waterfall briefs and the rendered panels. An object is something with its own identity that people find, open or act on. Note each field's source, and the formats and labels already in use. Where an existing table differs from what the map says, record it in that object's **Today** note rather than silently matching the code or the map.
2. **Ask the owner what the sources leave open.** Object boundaries (one object with a kind, or two objects), cardinality (one or many, required or optional) and whether a stored field is shown are the owner's decisions. Ask them, grouped, instead of guessing. Write each answer as what is true now: a fact in the JSON (such as a relationship's cardinality or a field that is never shown) or, when it applies to every object, a rule in the Markdown. Never keep a decisions list, dates or "owner decided" notes; git history records who decided what.
3. **Rank the fields.** Rank 0 is the identity. Lower ranks matter more. Rank sets the order of both table columns and InformationList rows; ranks run 0, 1, 2… with no gaps or ties.
4. **Place each field.** Placement says where a field goes in a collection table and is separate from rank: a high-ranked field can sit in the identity cell instead of a column.

   | Table | Where it goes |
   | --- | --- |
   | `identity` | The identity cell's name, a link or button to the record. Exactly one per object |
   | `subtitle` | The identity cell's secondary line. Several subtitles join with " · " |
   | `badge` | A Badge beside the name. At most two per row: one for kind, one for status |
   | `primary`, `secondary`, `tertiary` | A column with that Acorn DataTable `responsivePriority`. Tertiary columns drop first, then secondary; identity and primary always stay |
   | `tertiary → subtitle` | A tertiary column that moves into the identity cell's secondary line when hidden |
   | `—` | Never in a table. The row's panel shows it |

   Choose `badge` for a status people scan for, which must survive a narrow container and only matters for some rows. Mark the values that need no attention as quiet: a quiet value gets no badge. Choose a column when people sort by the field, compare it across rows or need it on every row. A field never appears twice in one row: a badge or subtitle field is not also a column. A table inside a record's page drops the column that repeats the page's subject. Numeric formats are end-aligned, and the active sort column stays visible whatever its priority. A field with no List group must stay reachable some other way when its column drops.
5. **Give values tones.** Use Acorn Badge tones only: `neutral`, `info`, `success`, `warning`, `danger`. Never use palette colours or hex values. Keep the tone with the value in the JSON so tables, panels and headers share it.
6. **Give each object an icon.** Add an `object.<name>` concept to the app's icon map, such as `src/lib/icon-map.json`, and refer to it from the object, never to a raw icon name. Check the Tabler name against the set the app's installed Acorn actually ships: `tablerIconPath(name)` from `@esconsulting-io/acorn-ui-elements` throws for a name it does not ship. Acorn ships a subset of Tabler, so a familiar name can be missing even when tabler.io lists it. When no shipped icon fits the object's meaning:
   - Do not settle on a weak match silently.
   - Tell the user which object has no fitting icon, name the closest shipped candidates you checked, and ask whether to search [Tabler](https://tabler.io/icons) for a better one.
   - If they agree, propose one specific Tabler outline icon and how to add it: through the app's supplied icon paths (such as `src/lib/app-icon-paths.ts`, with Tabler's version and licence noted), or by asking Acorn to ship it.
   - Never download or add icon artwork without the user's yes.
7. **Read the JSON through helpers.** Build columns, badges and tones with small helpers, such as `tableColumns`, `identityBadges` and `valueTone`, rather than hard-coding them in components. Move one collection at a time onto the helpers, and clear its **Today** note when you do.

## Verify

Add a test that reads the JSON and fails when the map is malformed:

- each object's ranks run 0..n, field ids are unique, and rank 0 is its one identity field;
- no object has more than two badge fields, each badge has a value set, and only column placements carry a priority from `primary`, `secondary` or `tertiary`;
- every value set, List group, related object and default-sort field a field names exists;
- every tone is one of the five Badge tones;
- every object's icon concept is in the icon map and resolves, through `tablerIconPath` or the app's supplied icon paths.

Add focused tests for the helpers on the piloted object: column order and priorities, the scoped column dropped, quiet values without a badge and the default sort. Then run the app's checks and review the changed screens with [review-ui-before-push](../review-ui-before-push/SKILL.md). When a mistake the map should have prevented keeps recurring, codify it with [create-ui-consistency](../create-ui-consistency/SKILL.md).

## Report

Report the objects added or changed in the JSON, the owner's answers applied and the questions still open for the owner, any **Today** gaps left, any object still without a fitting icon, and the test result.

## Worked example

The Drilling App's map piloted this method on its incidents first. See `apps/web/docs/domain-map.md`, `apps/web/src/lib/domain-map.json`, `apps/web/src/lib/domain-map.ts` and `apps/web/tests/domain-map.test.ts` in the Drilling Watch repository (locally `~/Documents/ChatGPT/Drilling Watch`, branch `andy/design-waterfall-pages`). Read it for shape, not for terms: its objects are specific to that app.
