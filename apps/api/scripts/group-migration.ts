/**
 * Move ONE group (company) out of the shared SaaS database into its own standalone database.
 *
 *   npm run group-migration -- plan   --group <subdomain|id>
 *   npm run group-migration -- export --group <subdomain|id> --out <dir>
 *   npm run group-migration -- import --dir <dir> --wipe [--rewrite-cloud oldCloud=newCloud]
 *   npm run group-migration -- verify --dir <dir>
 *
 * - export is read-only: one REPEATABLE READ snapshot, nothing in the source is changed.
 * - Which tables/rows belong to the group is discovered from the database's own foreign keys,
 *   not from a hand-kept list, so new tables are picked up automatically (check with `plan`).
 * - import refuses unless the target is an empty, freshly migrated standalone database (same
 *   migration as the export) and writes everything in one transaction, ids unchanged.
 * - verify compares counts, content hashes, foreign keys and ledger totals.
 *
 * Connection: DATABASE_URL (source for plan/export, target for import/verify).
 * Pure `pg` + node — no Nest, no Prisma client.
 */
import { Client } from 'pg';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// ─── What is never moved ──────────────────────────────────────────────────────
// Billing belongs to the SaaS; a standalone install has no plans. One-time reset codes are
// useless on another server.
export const EXCLUDED_TABLES = new Set([
  'Subscription',
  'SubscriptionHistory',
  'SubscriptionPayment',
  'SubscriptionTier',
  'SubscriptionModule',
  'SubscriptionSettings',
  'PasswordResetOtp',
]);
// Values that cannot travel (encrypted with a key that stays on the SaaS) are blanked.
const BLANKED: Record<string, Record<string, true>> = {
  Group: { subscriptionId: true },
  EmailSettings: { smtpPassword: true },
};

export type Kind = 'group' | 'child' | 'reference';
export interface Fk {
  col: string;
  refTable: string;
  refCol: string;
}
export interface TableInfo {
  name: string;
  cols: string[];
  nullable: Set<string>;
  pk: string[];
  fks: Fk[];
}
export interface Classified extends TableInfo {
  kind: Kind;
  /** SQL predicate selecting the group's rows ($1 = group id); undefined for reference tables (all rows) */
  where?: string;
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

// ─── Introspection ────────────────────────────────────────────────────────────
export async function introspect(c: Client): Promise<Map<string, TableInfo>> {
  const tables = (
    await c.query(
      `select table_name from information_schema.tables
       where table_schema='public' and table_type='BASE TABLE' and table_name <> '_prisma_migrations' order by 1`,
    )
  ).rows.map((r) => r.table_name as string);
  const map = new Map<string, TableInfo>(tables.map((t) => [t, { name: t, cols: [], nullable: new Set<string>(), pk: [], fks: [] }]));
  for (const r of (
    await c.query(
      `select table_name, column_name, is_nullable from information_schema.columns where table_schema='public' order by table_name, ordinal_position`,
    )
  ).rows) {
    map.get(r.table_name)?.cols.push(r.column_name);
    if (r.is_nullable === 'YES') map.get(r.table_name)?.nullable.add(r.column_name);
  }
  for (const r of (
    await c.query(
      `select cl.relname tbl, a.attname col
       from pg_index i join pg_class cl on cl.oid=i.indrelid join pg_namespace n on n.oid=cl.relnamespace
       join pg_attribute a on a.attrelid=cl.oid and a.attnum = any(i.indkey)
       where i.indisprimary and n.nspname='public'
       order by cl.relname, array_position(i.indkey::int2[], a.attnum)`,
    )
  ).rows) map.get(r.tbl)?.pk.push(r.col);
  for (const r of (
    await c.query(
      `select cl.relname tbl, a.attname col, fcl.relname ref_tbl, fa.attname ref_col
       from pg_constraint c
       join pg_class cl on cl.oid=c.conrelid join pg_namespace n on n.oid=cl.relnamespace
       join pg_class fcl on fcl.oid=c.confrelid
       cross join lateral unnest(c.conkey, c.confkey) as k(att, fatt)
       join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.att
       join pg_attribute fa on fa.attrelid=c.confrelid and fa.attnum=k.fatt
       where c.contype='f' and n.nspname='public'`,
    )
  ).rows) map.get(r.tbl)?.fks.push({ col: r.col, refTable: r.ref_tbl, refCol: r.ref_col });
  return map;
}

/** Decide, for every table, whether it holds the group's rows, children of them, or shared reference data. */
export function classify(tables: Map<string, TableInfo>): Map<string, Classified> {
  const out = new Map<string, Classified>();
  for (const t of tables.values()) {
    if (EXCLUDED_TABLES.has(t.name)) continue;
    if (t.name === 'Group') out.set(t.name, { ...t, kind: 'group', where: `${q('id')} = $1` });
    else if (t.cols.includes('groupId')) out.set(t.name, { ...t, kind: 'group', where: `${q('groupId')} = $1` });
  }
  // children: no groupId of their own, but a foreign key into rows we already hold
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of tables.values()) {
      if (EXCLUDED_TABLES.has(t.name) || out.has(t.name)) continue;
      const parents = t.fks.filter((f) => out.has(f.refTable) && f.refTable !== t.name);
      if (!parents.length) continue;
      const preds = parents.map((f) => {
        const p = out.get(f.refTable)!;
        return `${q(f.col)} in (select ${q(f.refCol)} from ${q(p.name)} where ${p.where})`;
      });
      out.set(t.name, { ...t, kind: 'child', where: preds.join(' or ') });
      grew = true;
    }
  }
  // reference data: whatever the above point into (modules, permissions, account types ...), whole table
  grew = true;
  while (grew) {
    grew = false;
    for (const t of [...out.values()]) {
      for (const f of t.fks) {
        if (EXCLUDED_TABLES.has(f.refTable) || out.has(f.refTable) || !tables.has(f.refTable)) continue;
        out.set(f.refTable, { ...tables.get(f.refTable)!, kind: 'reference' });
        grew = true;
      }
    }
  }
  return out;
}

const orderBy = (t: TableInfo) => (t.pk.length ? t.pk.map(q).join(', ') : t.cols.map(q).join(', '));

async function resolveGroup(c: Client, ref: string) {
  const r = await c.query(`select id, name, subdomain from "Group" where id = $1 or subdomain = $1`, [ref]);
  if (r.rowCount !== 1) throw new Error(`Group "${ref}" not found (use its subdomain or id)`);
  return r.rows[0] as { id: string; name: string; subdomain: string };
}

async function lastMigration(c: Client): Promise<string> {
  const r = await c.query(
    `select migration_name from _prisma_migrations where finished_at is not null order by finished_at desc, migration_name desc limit 1`,
  );
  return r.rows[0]?.migration_name ?? '';
}

/** Ledger figures that must be identical after the move (equal to the source, whatever the source is). */
async function ledgerTotals(c: Client, groupFilter: boolean, groupId?: string) {
  const args = groupFilter ? [groupId] : [];
  const w = groupFilter ? ` where "groupId" = $1` : '';
  const one = async (sql: string) => {
    try {
      return (await c.query(sql, args)).rows[0];
    } catch {
      await c.query('rollback to savepoint t').catch(() => undefined);
      return null;
    }
  };
  await c.query('savepoint t').catch(() => undefined);
  return {
    accountTransactions: await one(
      `select count(*)::int n, round(coalesce(sum("debitAmount"::numeric),0),2)::text debit, round(coalesce(sum("creditAmount"::numeric),0),2)::text credit from "AccountTransaction"${w}`,
    ),
    accounts: await one(`select count(*)::int n, round(coalesce(sum("balance"::numeric),0),2)::text balance from "Account"${w}`),
  };
}

// ─── plan ─────────────────────────────────────────────────────────────────────
export async function plan(c: Client) {
  const cls = classify(await introspect(c));
  const lines: string[] = [];
  for (const kind of ['group', 'child', 'reference'] as Kind[]) {
    lines.push(`\n${kind.toUpperCase()} tables (${kind === 'reference' ? 'copied whole' : "this group's rows"}):`);
    for (const t of [...cls.values()].filter((x) => x.kind === kind)) lines.push(`  ${t.name}`);
  }
  lines.push(`\nNEVER MOVED: ${[...EXCLUDED_TABLES].join(', ')}`);
  return { classified: cls, text: lines.join('\n') };
}

// ─── export ───────────────────────────────────────────────────────────────────
export async function exportGroup(c: Client, groupRef: string, outDir: string) {
  fs.mkdirSync(path.join(outDir, 'data'), { recursive: true });
  await c.query('begin isolation level repeatable read read only');
  try {
    const group = await resolveGroup(c, groupRef);
    const tables = await introspect(c);
    const cls = classify(tables);
    const manifest: any = {
      version: 1,
      exportedAt: new Date().toISOString(),
      source: group,
      lastMigration: await lastMigration(c),
      tables: [] as any[],
      nulledReferences: [] as { table: string; column: string; rows: number }[],
    };
    const cloudUrls = new Set<string>();

    for (const t of cls.values()) {
      const file = path.join(outDir, 'data', `${t.name}.ndjson`);
      const fd = fs.openSync(file, 'w');
      const hash = createHash('sha256');
      let rows = 0;
      // values that cannot travel are nulled in the SELECT itself, so the text stays exactly what
      // row_to_json produces (the verifier re-reads rows the same way)
      const blank = BLANKED[t.name] ?? {};
      const inlineId = (x: string) => x.replace(/\$1/g, `'${group.id.replace(/'/g, "''")}'`);
      const select = t.cols
        .map((col) => {
          if (col in blank) return `null as ${q(col)}`;
          // A reference to a row we are NOT moving (typically an audit trail pointing at a superadmin
          // from the platform team) would be a broken link on the new server: such nullable references
          // are set to NULL; a mandatory one stops the export instead.
          const fk = t.fks.find((f) => f.col === col);
          const parent = fk && cls.get(fk.refTable);
          if (!fk || !parent || parent.kind === 'reference' || !parent.where || fk.refTable === t.name) return q(col);
          const inParent = `${q(col)} in (select ${q(fk.refCol)} from ${q(parent.name)} where ${inlineId(parent.where)})`;
          return t.nullable.has(col) ? `case when ${inParent} then ${q(col)} end as ${q(col)}` : q(col);
        })
        .join(', ');
      for (const col of t.cols) {
        const fk = t.fks.find((f) => f.col === col);
        const parent = fk && cls.get(fk.refTable);
        if (!fk || !parent || parent.kind === 'reference' || !parent.where || fk.refTable === t.name || col in blank) continue;
        const dangling = Number(
          (
            await c.query(
              `select count(*) n from ${q(t.name)} where (${inlineId(t.where!)}) and ${q(col)} is not null and ${q(col)} not in (select ${q(fk.refCol)} from ${q(parent.name)} where ${inlineId(parent.where)})`,
            )
          ).rows[0].n,
        );
        if (!dangling) continue;
        if (!t.nullable.has(col)) {
          throw new Error(`${t.name}.${col}: ${dangling} rows point to ${fk.refTable} rows outside this group and the column is mandatory — cannot move this group cleanly.`);
        }
        manifest.nulledReferences.push({ table: t.name, column: col, rows: dangling });
      }
      const sql = `select ${select} from ${q(t.name)}${t.where ? ` where ${t.where}` : ''} order by ${orderBy(t)}`;
      // server-side cursor: big tables never sit in memory. DECLARE cannot take bind parameters,
      // so the group id (already looked up in the database) is inlined, escaped.
      const inlined = sql.replace(/\$1/g, `'${group.id.replace(/'/g, "''")}'`);
      await c.query(`declare cur no scroll cursor for select row_to_json(x)::text as j from (${inlined}) x`);
      for (;;) {
        const r = await c.query('fetch 2000 from cur');
        if (!r.rowCount) break;
        let chunk = '';
        for (const { j } of r.rows) {
          const line: string = j;
          for (const m of line.matchAll(/https:\/\/res\.cloudinary\.com\/[^"\\\s]+/g)) cloudUrls.add(m[0]);
          chunk += line + '\n';
          rows++;
        }
        hash.update(chunk);
        fs.writeSync(fd, chunk);
      }
      await c.query('close cur');
      fs.closeSync(fd);
      manifest.tables.push({ name: t.name, kind: t.kind, rows, sha256: hash.digest('hex') });
    }
    manifest.ledger = await ledgerTotals(c, true, group.id);
    fs.writeFileSync(path.join(outDir, 'cloudinary-assets.txt'), [...cloudUrls].sort().join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return manifest;
  } finally {
    await c.query('rollback');
  }
}

// ─── import ───────────────────────────────────────────────────────────────────
function readLines(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  return text.length ? text.split('\n').filter(Boolean) : [];
}

export async function importGroup(
  c: Client,
  dir: string,
  opts: { wipe: boolean; rewriteCloud?: string },
) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (!opts.wipe) throw new Error('Refusing to run without --wipe: the import replaces everything in the target database.');

  const target = await lastMigration(c);
  if (target !== manifest.lastMigration) {
    throw new Error(
      `Schema mismatch: export was taken at migration "${manifest.lastMigration}", the target is at "${target}". ` +
        `Run the same build on the target (it migrates on start), then import again.`,
    );
  }
  const entities = Number((await c.query(`select count(*) n from "Entity"`)).rows[0].n);
  const groups = Number((await c.query(`select count(*) n from "Group"`)).rows[0].n);
  if (entities > 0 || groups > 1) {
    throw new Error(`The target already holds data (${groups} groups, ${entities} entities). Import only into a brand-new standalone database.`);
  }

  // files intact?
  for (const t of manifest.tables) {
    const h = createHash('sha256').update(fs.readFileSync(path.join(dir, 'data', `${t.name}.ndjson`))).digest('hex');
    if (h !== t.sha256) throw new Error(`Export file for ${t.name} is damaged (checksum differs). Re-copy the export.`);
  }

  let rewrite: [string, string] | null = null;
  if (opts.rewriteCloud) {
    const [from, to] = opts.rewriteCloud.split('=');
    if (!from || !to) throw new Error('--rewrite-cloud needs oldCloud=newCloud');
    rewrite = [`res.cloudinary.com/${from}/`, `res.cloudinary.com/${to}/`];
  }

  const report: any = { importedAt: new Date().toISOString(), tables: [] as any[] };
  await c.query('begin');
  try {
    await c.query(`set local session_replication_role = replica`); // needs a superuser (the postgres container user is)
    const all = (
      await c.query(
        `select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' and table_name <> '_prisma_migrations'`,
      )
    ).rows.map((r) => q(r.table_name));
    if (all.length) await c.query(`truncate ${all.join(', ')} cascade`);

    for (const t of manifest.tables) {
      let lines = readLines(path.join(dir, 'data', `${t.name}.ndjson`));
      if (rewrite) lines = lines.map((l) => l.split(rewrite![0]).join(rewrite![1]));
      const hash = createHash('sha256');
      for (let i = 0; i < lines.length; i += 500) {
        const batch = lines.slice(i, i + 500);
        hash.update(batch.map((l) => l + '\n').join(''));
        await c.query(`insert into ${q(t.name)} select * from json_populate_recordset(null::${q(t.name)}, $1::json)`, [
          '[' + batch.join(',') + ']',
        ]);
      }
      report.tables.push({ name: t.name, rows: lines.length, sha256: hash.digest('hex') });
    }

    // serial/sequence columns (if any) continue after the highest imported value
    const seqs = await c.query(
      `select table_name, column_name, pg_get_serial_sequence(quote_ident(table_name), column_name) seq
       from information_schema.columns where table_schema='public' and column_default like 'nextval%'`,
    );
    for (const s of seqs.rows) {
      if (s.seq) await c.query(`select setval($1, greatest(coalesce((select max(${q(s.column_name)}) from ${q(s.table_name)}),0),1))`, [s.seq]);
    }
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw e;
  }
  fs.writeFileSync(path.join(dir, 'import-report.json'), JSON.stringify(report, null, 2));
  return report;
}

// ─── verify ───────────────────────────────────────────────────────────────────
export async function verifyGroup(c: Client, dir: string) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const reportFile = path.join(dir, 'import-report.json');
  const imported = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  const problems: string[] = [];
  const tables = await introspect(c);
  const cls = classify(tables);
  const rows: any[] = [];

  for (const t of manifest.tables) {
    const info = tables.get(t.name);
    if (!info) {
      problems.push(`${t.name}: table missing in target`);
      continue;
    }
    if (t.kind === 'reference' && info.pk.length === 1) {
      // Shared reference data may legitimately grow or be refreshed by the standalone's own seeders after a
      // restart, so check that every exported row is still there instead of comparing the whole table.
      const ids = readLines(path.join(dir, 'data', `${t.name}.ndjson`)).map((l) => JSON.parse(l)[info.pk[0]]);
      const present = ids.length ? Number((await c.query(`select count(*) n from ${q(t.name)} where ${q(info.pk[0])} = any($1)`, [ids])).rows[0].n) : 0;
      if (present !== ids.length) problems.push(`${t.name}: ${ids.length - present} exported rows are missing in the target`);
      rows.push({ table: t.name, rows: present, ok: present === ids.length });
      continue;
    }
    const expected = imported?.tables.find((x: any) => x.name === t.name) ?? t;
    const hash = createHash('sha256');
    let n = 0;
    // Same selection the export used (this group's rows only), so rows the standalone server adds on its
    // own after a restart (e.g. the global admin role template) do not count as differences.
    const cl = cls.get(t.name);
    const where = cl?.where ? ` where ${cl.where.replace(/\$1/g, `'${String(manifest.source.id).replace(/'/g, "''")}'`)}` : '';
    await c.query('begin');
    await c.query(`declare cur no scroll cursor for select row_to_json(x)::text as j from (select * from ${q(t.name)}${where} order by ${orderBy(info)}) x`);
    for (;;) {
      const r = await c.query('fetch 2000 from cur');
      if (!r.rowCount) break;
      hash.update(r.rows.map((x) => x.j + '\n').join(''));
      n += r.rowCount!;
    }
    await c.query('rollback');
    const ok = n === t.rows && hash.digest('hex') === expected.sha256;
    if (n !== t.rows) problems.push(`${t.name}: ${n} rows in target, ${t.rows} in export`);
    else if (!ok) problems.push(`${t.name}: content differs from what was exported`);
    rows.push({ table: t.name, rows: n, ok });
  }

  // every foreign key must resolve
  let orphanCount = 0;
  for (const info of tables.values()) {
    for (const f of info.fks) {
      const r = await c.query(
        `select count(*)::int n from ${q(info.name)} c left join ${q(f.refTable)} p on c.${q(f.col)} = p.${q(f.refCol)}
         where c.${q(f.col)} is not null and p.${q(f.refCol)} is null`,
      );
      if (r.rows[0].n) {
        orphanCount += r.rows[0].n;
        problems.push(`${info.name}.${f.col}: ${r.rows[0].n} rows point to a missing ${f.refTable}`);
      }
    }
  }

  // ledger totals equal the source's
  const now = await ledgerTotals(c, false);
  for (const k of ['accountTransactions', 'accounts'] as const) {
    if (JSON.stringify(now[k]) !== JSON.stringify(manifest.ledger?.[k])) {
      problems.push(`ledger totals (${k}) differ: source ${JSON.stringify(manifest.ledger?.[k])} vs target ${JSON.stringify(now[k])}`);
    }
  }

  const report = { verifiedAt: new Date().toISOString(), ok: problems.length === 0, tables: rows, orphanCount, ledger: now, problems };
  fs.writeFileSync(path.join(dir, 'verify-report.json'), JSON.stringify(report, null, 2));
  return report;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (n: string) => {
    const i = rest.indexOf(`--${n}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const flag = (n: string) => rest.includes(`--${n}`);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    if (cmd === 'plan') console.log((await plan(c)).text);
    else if (cmd === 'export') {
      const group = arg('group');
      const out = arg('out');
      if (!group || !out) throw new Error('export needs --group <subdomain|id> --out <dir>');
      const m = await exportGroup(c, group, out);
      console.log(`Exported "${m.source.name}" at migration ${m.lastMigration}`);
      for (const t of m.tables) console.log(`  ${t.kind.padEnd(9)} ${t.name.padEnd(32)} ${t.rows}`);
      console.log(`\nWritten to ${out} (manifest.json, data/, cloudinary-assets.txt)`);
    } else if (cmd === 'import') {
      const dir = arg('dir');
      if (!dir) throw new Error('import needs --dir <export dir>');
      const r = await importGroup(c, dir, { wipe: flag('wipe'), rewriteCloud: arg('rewrite-cloud') });
      console.log(`Imported ${r.tables.length} tables (${r.tables.reduce((s: number, t: any) => s + t.rows, 0)} rows). Now run: verify --dir ${dir}`);
    } else if (cmd === 'verify') {
      const dir = arg('dir');
      if (!dir) throw new Error('verify needs --dir <export dir>');
      const r = await verifyGroup(c, dir);
      console.log(r.ok ? `VERIFIED: ${r.tables.length} tables identical, 0 broken links, ledger totals equal.` : `PROBLEMS:\n- ${r.problems.join('\n- ')}`);
      process.exitCode = r.ok ? 0 : 1;
    } else {
      console.log('Usage: group-migration <plan|export|import|verify> ...  (see the header of scripts/group-migration.ts)');
      process.exitCode = 1;
    }
  } finally {
    await c.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
