import { existsSync } from 'node:fs';

/**
 * How to start another copy of THIS program with different arguments.
 *
 * Two shapes, and getting it wrong starts the wrong thing:
 *  - the shipped binary (`bun build --compile`): `process.execPath` IS the bridge, and the script
 *    path in argv[1] is a virtual one inside it (`/$bunfs/root/…`, `B:/~BUN/root/…`);
 *  - `node --import tsx src/index.ts` (dev, tests, the systemd unit on `dist/index.js`): the
 *    runtime, its own flags, then the script.
 */
export function selfCommand(args: string[]): { command: string; args: string[] } {
  const script = process.argv[1];
  const compiled = !script || /\$bunfs|~BUN/.test(script) || !existsSync(script);
  return compiled
    ? { command: process.execPath, args }
    : { command: process.execPath, args: [...process.execArgv, script, ...args] };
}
