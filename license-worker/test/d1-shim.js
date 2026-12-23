// Minimal Cloudflare D1 stand-in over node:sqlite, enough for these tests:
// prepare().bind().first()/all()/run() and atomic batch().
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

class Stmt {
    constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
    bind(...params) { return new Stmt(this.db, this.sql, params); }
    _exec() {
        const s = this.db.prepare(this.sql);
        const isRead = /^\s*(SELECT|WITH)/i.test(this.sql);
        if (isRead) return { rows: s.all(...this.params), changes: 0 };
        const r = s.run(...this.params);
        return { rows: [], changes: Number(r.changes), lastRowId: Number(r.lastInsertRowid) };
    }
    async first(col) {
        const row = this.db.prepare(this.sql).get(...this.params) ?? null;
        if (row && col) return row[col];
        return row ? { ...row } : null;
    }
    async all() { const r = this._exec(); return { results: r.rows.map(x => ({ ...x })), success: true, meta: {} }; }
    async run() { const r = this._exec(); return { success: true, meta: { changes: r.changes, last_row_id: r.lastRowId } }; }
}

export function createD1() {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    const dir = new URL('../migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
        db.exec(readFileSync(new URL(f, dir), 'utf8'));
    }
    return {
        _db: db,
        prepare(sql) { return new Stmt(db, sql); },
        async batch(stmts) {
            db.exec('BEGIN');
            try {
                const out = stmts.map(s => s._exec());
                db.exec('COMMIT');
                return out.map(r => ({ success: true, results: r.rows, meta: { changes: r.changes } }));
            } catch (e) { db.exec('ROLLBACK'); throw e; }
        },
    };
}
