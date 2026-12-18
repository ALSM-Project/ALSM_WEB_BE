// Unique COBOL programs cloned from the CardDemo sources that the engine converts.
import { files } from './lib.mjs';
const KNOWN_FAILURES = /^(CBIMPORT|CBSTM03A|COACTUPC)\./i;
const base = files('/fx/cbl', /\.cbl$/i).filter((f) => !KNOWN_FAILURES.test(f.name));
export const copybooks = () => files('/fx/cpy', /\.cpy$/i);
export function programs(count, prefix) {
  return Array.from({ length: count }, (_, i) => {
    const id = prefix + String(i).padStart(8 - prefix.length, '0');
    const text = base[i % base.length].content.toString('latin1').replace(/(PROGRAM-ID\.\s*)[A-Z0-9-]+/i, (_, p) => p + id);
    return { name: id + '.cbl', content: Buffer.from(text, 'latin1') };
  });
}
