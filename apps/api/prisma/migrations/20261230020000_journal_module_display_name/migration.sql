-- "Manual Journal" is now the "Journal" page (tabs: Manual Journal / Journal Entries)
UPDATE "Module" SET "displayName" = 'Journal' WHERE "moduleKey" = 'manualJournal' AND "displayName" = 'Manual Journal';
