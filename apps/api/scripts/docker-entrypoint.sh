#!/bin/sh
# Container start-up.
#
# standalone: bring the database up to date, then make sure the reference data
# and the client's group exist, then start the app - so a fresh server, an update
# and a restart are all just "docker compose up -d". Every step is idempotent.
# A failure stops the container (it restarts and logs why) rather than starting
# the app on a half-migrated database.
#
# saas: just start the app; migrations are applied by the deploy pipeline.
set -e

if [ "$DEPLOYMENT_MODE" = "standalone" ]; then
  echo "[boot] Applying database migrations..."
  npx prisma migrate deploy

  echo "[boot] Making sure reference data exists..."
  # Order matters: the admin role template needs the permissions
  for seeder in seed-permissions seed-admin-role-template seed-modules seed-account-types; do
    npx ts-node -r tsconfig-paths/register "seeders/$seeder.ts"
  done

  echo "[boot] Making sure the group exists..."
  npx ts-node -r tsconfig-paths/register scripts/standalone-setup.ts --if-empty
fi

exec node dist/src/main
