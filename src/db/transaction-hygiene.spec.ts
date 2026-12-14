import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/**
 * A query that runs on the pool while its caller is inside `db.transaction` commits outside the
 * rollback, so a failed transaction leaves half-written money rows behind. Catching that by reading
 * diffs does not scale, and the brace-counting script that tried it reported every column named
 * `query`. These rules work on the syntax tree instead: the handle is whichever identifier the
 * transaction callback was given, so `searchHistory.query` (a column) cannot be mistaken for
 * `db.query` (a statement).
 */
const SRC_ROOT = path.resolve(__dirname, '..');
const QUERY_VERBS = /^(select|insert|update|delete|query|execute)$/;

export interface Finding {
  file: string;
  line: number;
  call: string;
}

interface Unit {
  file: string;
  text: ts.SourceFile;
}

const isTransactionCall = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.name.text === 'transaction';

/** A statement built on the injected pool rather than on a transaction handle. */
const outerHandle = (node: ts.Node): string | null => {
  if (!ts.isPropertyAccessExpression(node) || !QUERY_VERBS.test(node.name.text)) return null;
  const receiver = node.expression;
  if (ts.isIdentifier(receiver) && receiver.text === 'db') return 'db';
  if (
    ts.isPropertyAccessExpression(receiver) &&
    receiver.expression.kind === ts.SyntaxKind.ThisKeyword &&
    receiver.name.text === 'db'
  ) {
    return 'this.db';
  }
  return null;
};

const lineOf = (unit: Unit, node: ts.Node): number =>
  unit.text.getLineAndCharacterOfPosition(node.getStart()).line + 1;

/** Methods that run a statement on the pool, ignoring the ones already inside a transaction. */
const outerDbMethods = (unit: Unit): Map<string, Set<string>> => {
  const byClass = new Map<string, Set<string>>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      const methods = byClass.get(node.name.text) ?? new Set<string>();
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.body || !ts.isIdentifier(member.name)) continue;
        let txDepth = 0;
        let touches = false;
        const inner = (child: ts.Node): void => {
          const enters = isTransactionCall(child);
          if (enters) txDepth += 1;
          if (txDepth === 0 && outerHandle(child)) touches = true;
          ts.forEachChild(child, inner);
          if (enters) txDepth -= 1;
        };
        inner(member.body);
        if (touches) methods.add(member.name.text);
      }
      byClass.set(node.name.text, methods);
    }
    ts.forEachChild(node, visit);
  };
  visit(unit.text);
  return byClass;
};

const stripSuffix = (value: string): string => value.toLowerCase().replace(/service$/, '');

const analyse = (units: Unit[]): { txBodies: number; direct: Finding[]; sameClass: Finding[]; crossClass: Finding[] } => {
  const classes = new Map<string, { file: string; methods: Set<string> }>();
  for (const unit of units) {
    for (const [name, methods] of outerDbMethods(unit)) {
      const known = classes.get(stripSuffix(name)) ?? { file: unit.file, methods: new Set<string>() };
      for (const method of methods) known.methods.add(method);
      classes.set(stripSuffix(name), known);
    }
  }

  const direct: Finding[] = [];
  const sameClass: Finding[] = [];
  const crossClass: Finding[] = [];
  let txBodies = 0;

  for (const unit of units) {
    const own = outerDbMethods(unit);
    const scan = (node: ts.Node, insideTx: string | null, className: string | null): void => {
      if (isTransactionCall(node) && node.arguments.length > 0) {
        const callback = node.arguments[0];
        if (
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
          callback.parameters.length > 0 &&
          ts.isIdentifier(callback.parameters[0].name) &&
          callback.body
        ) {
          txBodies += 1;
          scan(callback.body, callback.parameters[0].name.text, className);
          return;
        }
      }
      if (insideTx) {
        if (ts.isPropertyAccessExpression(node)) {
          const statement = outerHandle(node);
          if (statement) direct.push({ file: unit.file, line: lineOf(unit, node), call: `${statement}.${node.name.text}` });
        }        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          const receiver = node.expression.expression;
          if (receiver.kind === ts.SyntaxKind.ThisKeyword && own.get(className ?? '')?.has(method)) {
            sameClass.push({ file: unit.file, line: lineOf(unit, node), call: `this.${method}()` });
          }
          if (ts.isPropertyAccessExpression(receiver) && receiver.expression.kind === ts.SyntaxKind.ThisKeyword) {
            const owner = classes.get(stripSuffix(receiver.name.text));
            if (owner?.methods.has(method)) {
              crossClass.push({
                file: unit.file,
                line: lineOf(unit, node),
                call: `${receiver.name.text}.${method}() (${owner.file})`,
              });
            }
          }
        }
      }
      const named =
        (ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name ? node.name.text : className;
      ts.forEachChild(node, (child) => scan(child, insideTx, named));
    };
    scan(unit.text, null, null);
  }

  return { txBodies, direct, sameClass, crossClass };
};

const sourceUnits = (root: string): Unit[] => {
  const out: Unit[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (full.endsWith('.ts') && !full.endsWith('.spec.ts') && !full.includes(`${path.sep}migrations${path.sep}`)) {
        out.push({ file: path.relative(root, full), text: ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.ESNext, true) });
      }
    }
  };
  walk(root);
  return out;
};

const fixture = (name: string, source: string): Unit => ({
  file: name,
  text: ts.createSourceFile(name, source, ts.ScriptTarget.ESNext, true),
});

const LEAKY = `
@Injectable()
export class LedgerWriter {
  async credit(id: string) { await this.db.update(ledger).set({ x: 1 }); }
}
@Injectable()
export class WithdrawalService {
  constructor(private readonly ledgerWriter: LedgerWriter) {}
  private burn(id: string) { return this.db.delete(ledger).where(eq(ledger.id, id)); }
  async withdraw(id: string) {
    return this.db.transaction(async (tx) => {
      await tx.insert(ledger).values({ id });
      await db.select().from(wallet);
      await this.burn(id);
      await this.ledgerWriter.credit(id);
      return tx.query.holdings.findMany();
    });
  }
}
`;

const HYGIENIC = `
@Injectable()
export class LedgerReader {
  async sum(id: string) { return this.db.select().from(ledger); }
}
@Injectable()
export class SettlementService {
  constructor(private readonly ledgerReader: LedgerReader) {}
  private mapRow(row: any) { return { id: row.id }; }
  async settle(id: string) {
    return this.db.transaction(async (tx) => {
      await tx.insert(ledger).values({ id });
      await tx.execute(sql\`select 1\`);
      const rows = await tx.query.holdings.findMany();
      return rows.map((row) => this.mapRow(row));
    });
  }
  async outsideTransaction(id: string) {
    const held = await this.db.transaction(async (tx) => tx.delete(hold).where(eq(hold.id, id)));
    const total = await this.ledgerReader.sum(id);
    return { held, total };
  }
}
`;

describe('transaction hygiene', () => {
  const units = sourceUnits(SRC_ROOT);
  const result = analyse(units);

  it('reads every service file and finds the transactions in them', () => {
    expect(units.length).toBeGreaterThan(100);
    // Without this floor the suite would still pass if `transaction` were renamed and the walk went blind.
    expect(result.txBodies).toBeGreaterThanOrEqual(30);
  });

  it('runs no statement on the pool inside a transaction body', () => {
    expect(result.direct).toEqual([]);
  });

  it('calls no pool-using method of the same class from inside a transaction', () => {
    expect(result.sameClass).toEqual([]);
  });

  it('calls no pool-using method of another service from inside a transaction', () => {
    expect(result.crossClass).toEqual([]);
  });

  it('flags all three shapes when a transaction leaks to the pool', () => {
    const leaked = analyse([fixture('leaky.ts', LEAKY)]);
    expect(leaked.direct).toEqual([{ file: 'leaky.ts', line: 13, call: 'db.select' }]);
    expect(leaked.sameClass).toEqual([{ file: 'leaky.ts', line: 14, call: 'this.burn()' }]);
    expect(leaked.crossClass).toEqual([
      { file: 'leaky.ts', line: 15, call: 'ledgerWriter.credit() (leaky.ts)' },
    ]);
  });

  it('stays quiet on a transaction that only uses its own handle', () => {
    const clean = analyse([fixture('clean.ts', HYGIENIC)]);
    expect(clean.txBodies).toBe(2);
    expect(clean.direct).toEqual([]);
    expect(clean.sameClass).toEqual([]);
    expect(clean.crossClass).toEqual([]);
  });
});
