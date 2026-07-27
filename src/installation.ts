import { APP_DIR, INSTALLATION_ID_PATH } from "./constants.ts";
import { atomicWritePrivate, ensurePrivateDir, readTextIfExists } from "./fs.ts";

export async function installationId(): Promise<string> {
  await ensurePrivateDir(APP_DIR);
  const existing = await existingInstallationId();
  if (existing) return existing;
  const created = crypto.randomUUID();
  await atomicWritePrivate(INSTALLATION_ID_PATH, `${created}\n`);
  return created;
}

export async function existingInstallationId(): Promise<string | null> {
  const existing = (await readTextIfExists(INSTALLATION_ID_PATH))?.trim();
  return existing && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(existing)
    ? existing
    : null;
}
