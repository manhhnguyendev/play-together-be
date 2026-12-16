import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ORDER_STATUS_GROUPS } from './schema/orders';

/**
 * The demo audit is a plain script reading a database snapshot, so every status set and every route shape
 * it compares against is a copy of something the TypeScript already knows. Two false alarms this release
 * came from exactly that: an escrow check that forgot `DISPUTED` (a session under objection still holds
 * its money), and a notification check that only knew `/orders/<id>` and so flagged a donation thank-you
 * pointing at its charity. Both were the audit being wrong, not the data.
 *
 * These tests hold the copies against the originals, so the next person who widens a group in the schema
 * finds out here rather than from a red `npm run db:audit` they have to decode.
 */

const auditScript = readFileSync(join(__dirname, '..', '..', 'scripts', 'audit-demo-data.mjs'), 'utf8');

const walkSources = (dir: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkSources(full, found);
    else if (entry.endsWith('.ts') && !entry.includes('.spec.') && !entry.includes('e2e')) found.push(full);
  }
  return found;
};

/** `'SETTLED','ENDED_EARLY'` in any quoting, as the script writes them. */
const sqlTuple = (sql: string): string[] =>
  [...sql.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]);

const ALL_STATUSES: string[] = Object.values(ORDER_STATUS_GROUPS).flat();

/** Every `('A','B')` style tuple of status names the script compares against. */
const statusTuples = (sql: string): string[][] =>
  [...sql.matchAll(/\((\s*'[A-Z_]+'(?:\s*,\s*'[A-Z_]+')+\s*)\)/g)]
    .map((match) => sqlTuple(match[1]).sort())
    // A tuple of enum members is a group; a tuple of anything else is not ours to police.
    .filter((tuple) => tuple.every((value) => ALL_STATUSES.includes(value)));

/** True when the tuple is exactly the union of one or more named groups. */
const isUnionOfGroups = (tuple: string[]): boolean => {
  const groups = Object.values(ORDER_STATUS_GROUPS).map((group) => [...group]);
  const hit = (mask: number): string[] => {
    const out: string[] = [];
    groups.forEach((group, index) => {
      if (mask & (1 << index)) out.push(...group);
    });
    return [...new Set(out)].sort();
  };
  for (let mask = 1; mask < 1 << groups.length; mask += 1) {
    if (hit(mask).join() === tuple.join()) return true;
  }
  return false;
};

describe('the demo audit copies the schema honestly', () => {
  it('names only status sets that are unions of the groups orders.ts defines', () => {
    // A check is allowed to widen past one group — the hold/`escrow` rule needs the open session states
    // plus PROPOSED — but it may not invent a set nobody maintains.
    const used = statusTuples(auditScript);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((tuple) => !isUnionOfGroups(tuple))).toEqual([]);
  });

  it('escrow covers the statuses that still hold money', () => {
    // The bug this replaces counted only SCHEDULED/LIVE, so a DISPUTED session read as refunded.
    expect(statusTuples(auditScript)).toContainEqual([...ORDER_STATUS_GROUPS.escrowed].sort());
  });

  it('a finished session is the same pair the stats service counts', () => {
    expect(statusTuples(auditScript)).toContainEqual([...ORDER_STATUS_GROUPS.finished].sort());
  });
});

describe('the notification check knows every route the services write', () => {
  const allowListed = /reference_url in \(([^)]*)\)/.exec(auditScript)?.[1] ?? '';
  const screens = [...allowListed.matchAll(/'([^']+)'/g)].map((match) => match[1]);

  it('finds the link shapes from the module sources, not from memory', () => {
    const shapes = new Set<string>();
    for (const file of walkSources(join(__dirname, '..', 'modules'))) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/referenceUrl:\s*('|`)(\/[^'`]*)\1/g)) {
        shapes.add(match[2].replace(/\$\{[^}]*\}/g, '{id}'));
      }
    }
    // Id-shaped links are proven by a join to their table; the constant screens need the allow list.
    const joined = [...shapes].filter((shape) => shape.endsWith('{id}'));
    const constants = [...shapes].filter((shape) => !shape.endsWith('{id}'));

    expect(joined.length).toBeGreaterThan(0);
    for (const shape of joined) {
      const table = shape.split('/')[1];
      expect(auditScript).toContain(`'/${table}/' ||`);
    }
    expect(constants.sort()).toEqual(screens.sort());
  });

  it('treats a missing link as legal, because the column is nullable', () => {
    expect(auditScript).toContain('nt.reference_url is not null');
  });
});
