/**
 * Copy a migrated group's files from the SaaS Cloudinary account into the client's own account,
 * keeping every public id (so the URLs the import rewrote keep working).
 *
 *   CLOUDINARY_CLOUD_NAME=<client cloud> CLOUDINARY_API_KEY=... CLOUDINARY_API_SECRET=... \
 *     npm run copy:cloudinary -- --list <export dir>/cloudinary-assets.txt            # preview (default)
 *     npm run copy:cloudinary -- --list <export dir>/cloudinary-assets.txt --apply     # copy
 *
 * The three CLOUDINARY_* values are the CLIENT's (the destination). The source files are read from
 * their public URLs, so nothing of ours is needed. Re-running skips files already copied.
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';

export interface Asset {
  url: string;
  resourceType: 'image' | 'video' | 'raw';
  publicId: string;
}

/** https://res.cloudinary.com/<cloud>/<type>/upload/[transforms/][v123/]<public_id>[.<ext>] */
export function parseAssetUrl(url: string): Asset | null {
  const m = url.match(/^https:\/\/res\.cloudinary\.com\/[^/]+\/(image|video|raw)\/upload\/(.+)$/);
  if (!m) return null;
  const resourceType = m[1] as Asset['resourceType'];
  let rest = decodeURIComponent(m[2].split('?')[0]);
  rest = rest.replace(/^v\d+\//, '');
  // images/videos: the extension is a delivery format, not part of the public id; raw files keep theirs
  if (resourceType !== 'raw') rest = rest.replace(/\.[A-Za-z0-9]{2,5}$/, '');
  return { url, resourceType, publicId: rest };
}

async function main() {
  const rest = process.argv.slice(2);
  const arg = (n: string) => {
    const i = rest.indexOf(`--${n}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const listFile = arg('list');
  const apply = rest.includes('--apply');
  if (!listFile) throw new Error('--list <cloudinary-assets.txt> is required');

  const assets: Asset[] = [];
  const skipped: string[] = [];
  for (const line of fs.readFileSync(listFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const a = parseAssetUrl(line);
    if (a) assets.push(a);
    else skipped.push(line);
  }
  console.log(`${assets.length} files to copy${skipped.length ? `, ${skipped.length} unrecognised URLs skipped` : ''}.`);
  if (!apply) {
    for (const a of assets.slice(0, 20)) console.log(`  ${a.resourceType.padEnd(5)} ${a.publicId}`);
    if (assets.length > 20) console.log(`  … and ${assets.length - 20} more`);
    console.log('\nPreview only. Add --apply to copy.');
    return;
  }

  const { v2: cloudinary } = await import('cloudinary');
  for (const k of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']) {
    if (!process.env[k]) throw new Error(`${k} (the client's Cloudinary account) is not set`);
  }
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });

  const report: { copied: number; alreadyThere: number; failed: { publicId: string; error: string }[] } = { copied: 0, alreadyThere: 0, failed: [] };
  const queue = [...assets];
  const worker = async () => {
    for (let a = queue.shift(); a; a = queue.shift()) {
      try {
        const exists = await cloudinary.api.resource(a.publicId, { resource_type: a.resourceType }).then(() => true, () => false);
        if (exists) {
          report.alreadyThere++;
          continue;
        }
        await cloudinary.uploader.upload(a.url, { public_id: a.publicId, resource_type: a.resourceType, overwrite: false });
        report.copied++;
      } catch (e: any) {
        report.failed.push({ publicId: a.publicId, error: e?.message ?? String(e) });
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  fs.writeFileSync(path.join(path.dirname(listFile), 'cloudinary-copy-report.json'), JSON.stringify(report, null, 2));
  console.log(`Copied ${report.copied}, already there ${report.alreadyThere}, failed ${report.failed.length}.`);
  if (report.failed.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
