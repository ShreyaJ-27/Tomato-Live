// Makes a .br and .gz copy of each text file in /web, so the server never compresses anything itself.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

for (const entry of await readdir('web', { recursive: true })) {
  if (!/\.(html|css|js|svg)$/.test(entry)) continue;
  const file = path.join('web', entry);
  const content = await readFile(file);
  await writeFile(`${file}.br`, brotliCompressSync(content, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  }));
  await writeFile(`${file}.gz`, gzipSync(content, { level: 9 }));
}
