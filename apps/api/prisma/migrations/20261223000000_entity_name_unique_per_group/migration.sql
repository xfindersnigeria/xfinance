-- Entity names only need to be unique within a group (was unique across every customer)
DROP INDEX "Entity_name_key";
CREATE UNIQUE INDEX "Entity_groupId_name_key" ON "Entity"("groupId", "name");
