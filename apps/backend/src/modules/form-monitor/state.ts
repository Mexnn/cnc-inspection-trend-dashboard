import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { evidenceSchema as evidence, payloadLimit, snapshotSchema } from './metadata.js';

const defaultPath = fileURLToPath(new URL('../../../../../.secrets/form-monitor.json', import.meta.url));
const source = z.enum(['metadata', 'direct-sync']);
const state = z.object({
  status: z.object({
    state: z.enum(['waiting', 'verified', 'deferred', 'stale']),
    observedAt: z.iso.datetime().nullable(), attemptedAt: z.iso.datetime().nullable(),
    source: source.nullable(), reason: z.string().regex(/^FORM_MONITOR_[A-Z_]+$/).nullable(),
  }),
  pending: z.object({ snapshot: snapshotSchema, source,
    evidence: z.object({ ARM: evidence.optional(), BOOM: evidence.optional(), CENTER: evidence.optional() }),
  }).optional(),
});
const envelope = z.object({ version: z.literal(1), target: z.string().regex(/^[a-f0-9]{64}$/), state });
const maxSize = payloadLimit + 512 * 1024;
export type FormMonitorState = z.infer<typeof state>;

export function formMonitorState(target: string, path = defaultPath) {
  return {
    async load(): Promise<FormMonitorState | undefined> {
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size > maxSize) throw Error('FORM_MONITOR_STATE_INVALID');
        const data = await readFile(path);
        if (data.length > maxSize) throw Error('FORM_MONITOR_STATE_INVALID');
        const parsed = envelope.parse(JSON.parse(data.toString('utf8')));
        if (parsed.target !== target) throw Error('FORM_MONITOR_STATE_IDENTITY_CHANGED');
        return parsed.state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async save(value: FormMonitorState) {
      const content = JSON.stringify(envelope.parse({ version: 1, target, state: value }));
      if (Buffer.byteLength(content) > maxSize) throw Error('FORM_MONITOR_STATE_INVALID');
      const directory = dirname(path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw Error('FORM_MONITOR_STATE_INVALID');
      const temporary = path + '.' + randomUUID() + '.tmp';
      const file = await open(temporary, 'wx', 0o600);
      try {
        try { await file.writeFile(content); await file.sync(); }
        finally { await file.close(); }
        await rename(temporary, path);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
    },
  };
}
