// The database: reading and writing documents, and keeping every device in sync.
import schema from "../schema.sql";

export type Col = "items" | "projects" | "meta";
export const COLS: Col[] = ["items", "projects", "meta"];
export type Doc = Record<string, any>;
const ID = /^[\w.~:@+-]{1,180}$/;
export const validId = (id: string) => ID.test(id);

let ready: Promise<void> | null = null;
// Create the tables the first time the Worker runs (safe to repeat).
export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) ready = (async () => {
    const statements = schema.split(/;\s*(?:\n|$)/).map(s => s.replace(/--.*$/gm, "").trim()).filter(Boolean);
    await db.batch(statements.map(s => db.prepare(s)));
    await startVersions(db);
  })().catch(e => { ready = null; throw e; });
  return ready;
}

// ---- every version of everything (see schema.sql)
// What a version leaves out: the old in-page history, and marks that aren't changes.
const slim = (json: string) => `json_remove(${json}, '$.history', '$.seen', '$.readAt', '$.understood', '$.updated')`;
const keepsVersions = (col: Col, id: string) => col !== "meta" || id === "road";
// The first run only: everything that's here now gets its first version, after the older ones pages already carried.
// Each step checks the same flag, and they all run as one transaction, so it can't happen twice or stop halfway.
async function startVersions(db: D1Database) {
  if (await db.prepare("SELECT 1 FROM counters WHERE name = 'versions_started'").first()) return;
  const once = "NOT EXISTS (SELECT 1 FROM counters WHERE name = 'versions_started')";
  await db.batch([
    db.prepare(`INSERT INTO versions (col, id, at, who, data)
      SELECT d.col, d.id, COALESCE(json_extract(h.value, '$.at'), 0), COALESCE(NULLIF(json_extract(h.value, '$.by'), ''), 'Sophia'),
             json_object('title', json_extract(h.value, '$.title'), 'body', json_extract(h.value, '$.body'), 'kind', d.kind)
      FROM docs d, json_each(d.data, '$.history') h WHERE d.deleted = 0 AND d.col = 'items' AND ${once} ORDER BY d.id, h.key DESC`),
    db.prepare(`INSERT INTO versions (col, id, at, who, data)
      SELECT col, id, COALESCE(updated, json_extract(data, '$.created'), ?1), CASE WHEN json_extract(data, '$.by') = 'Claude' THEN 'Claude' ELSE 'Sophia' END, ${slim("data")}
      FROM docs WHERE deleted = 0 AND (col != 'meta' OR id = 'road') AND ${once} ORDER BY rev`).bind(Date.now()),
    db.prepare("INSERT OR IGNORE INTO counters (name, value) VALUES ('versions_started', ?1)").bind(Date.now()),
  ]);
}

// Write one or more documents in a single transaction. data = null deletes (kept as a tombstone so other devices learn).
// This is the only door into the database, so this is where versions are kept: each save adds one, in the same
// transaction as the save itself. Burning something burns its versions too.
export async function writeDocs(db: D1Database, ops: { col: Col; id: string; data: Doc | null }[], who: "Sophia" | "Claude" = "Sophia"): Promise<number> {
  await ensureSchema(db);
  const stmts: D1PreparedStatement[] = [];
  for (const { col, id, data } of ops) {
    if (!COLS.includes(col) || !validId(id)) throw new Error("bad document address: " + col + "/" + id);
    stmts.push(db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'rev'"));
    stmts.push(db.prepare(
      `INSERT INTO docs (col, id, data, rev, deleted) VALUES (?1, ?2, ?3, (SELECT value FROM counters WHERE name = 'rev'), ?4)
       ON CONFLICT (col, id) DO UPDATE SET data = excluded.data, rev = excluded.rev, deleted = excluded.deleted`
    ).bind(col, id, JSON.stringify(data ?? {}), data ? 0 : 1));
    if (!data) stmts.push(db.prepare("DELETE FROM versions WHERE col = ?1 AND id = ?2").bind(col, id));
    else if (keepsVersions(col, id)) {
      const at = Number(data.updated), now = Date.now();
      stmts.push(db.prepare(
        `INSERT INTO versions (col, id, at, who, data) SELECT ?1, ?2, ?3, ?4, ${slim("?5")}
         WHERE ${slim("?5")} IS NOT (SELECT data FROM versions WHERE col = ?1 AND id = ?2 ORDER BY n DESC LIMIT 1)`
      ).bind(col, id, at > 0 && at <= now ? Math.round(at) : now, who, JSON.stringify(data)));
    }
  }
  stmts.push(db.prepare("SELECT value FROM counters WHERE name = 'rev'"));
  const res = await db.batch(stmts);
  return (res[res.length - 1].results[0] as any).value as number;
}
export const writeDoc = (db: D1Database, col: Col, id: string, data: Doc | null, who: "Sophia" | "Claude" = "Sophia") => writeDocs(db, [{ col, id, data }], who);

// The versions of one thing, newest first: when, who, and enough to say what changed. `same` means its words didn't change.
export async function versionsOf(db: D1Database, col: Col, id: string, limit = 500) {
  await ensureSchema(db);
  const rows = await db.prepare(
    `SELECT n, at, who, json_extract(data, '$.title') AS title, json_extract(data, '$.name') AS name, json_extract(data, '$.area') AS area, json_extract(data, '$.project') AS project,
            json_extract(data, '$.done') AS done, json_extract(data, '$.wood') AS wood, substr(json_extract(data, '$.body'), 1, 100) AS start,
            (json_extract(data, '$.body') IS LAG(json_extract(data, '$.body')) OVER (ORDER BY n)) AS same
     FROM versions WHERE col = ?1 AND id = ?2 ORDER BY n DESC LIMIT ?3`).bind(col, id, limit).all();
  return (rows.results as any[]).map(r => ({ ...r, same: !!r.same }));
}
export async function oneVersion(db: D1Database, col: Col, id: string, n: number) {
  await ensureSchema(db);
  const r = (await db.prepare("SELECT n, at, who, data FROM versions WHERE col = ?1 AND id = ?2 AND n = ?3").bind(col, id, n).first()) as any;
  return r ? { n: r.n as number, at: r.at as number, who: r.who as string, data: JSON.parse(r.data) as Doc } : null;
}
// Versions from a backup file: only the ones that aren't here already.
export async function addVersions(db: D1Database, list: any[]) {
  await ensureSchema(db);
  const ok = list.filter(v => v && COLS.includes(v.col) && validId(String(v.id)) && Number(v.at) > 0 && v.data && typeof v.data === "object").slice(0, 200);
  if (!ok.length) return 0;
  const res = await db.batch(ok.map(v => db.prepare(
    "INSERT INTO versions (col, id, at, who, data) SELECT ?1, ?2, ?3, ?4, json(?5) WHERE NOT EXISTS (SELECT 1 FROM versions WHERE col = ?1 AND id = ?2 AND at = ?3 AND data = json(?5))"
  ).bind(v.col, String(v.id), Math.round(Number(v.at)), v.who === "Claude" ? "Claude" : "Sophia", JSON.stringify(v.data))));
  return res.reduce((n, r) => n + ((r.meta as any)?.changes || 0), 0);
}

// Everything that changed after `since` (0 = everything that exists).
export async function changesSince(db: D1Database, since: number) {
  await ensureSchema(db);
  const rows = since > 0
    ? await db.prepare("SELECT col, id, data, deleted, rev FROM docs WHERE rev > ?1 ORDER BY rev").bind(since).all()
    : await db.prepare("SELECT col, id, data, deleted, rev FROM docs WHERE deleted = 0 ORDER BY rev").all();
  const rev = ((await db.prepare("SELECT value FROM counters WHERE name = 'rev'").first()) as any)?.value ?? 0;
  return { rev, docs: (rows.results as any[]).map(r => ({ col: r.col as Col, id: r.id as string, deleted: !!r.deleted, data: r.deleted ? null : JSON.parse(r.data) })) };
}

export async function getDoc(db: D1Database, col: Col, id: string): Promise<Doc | null> {
  await ensureSchema(db);
  const r = (await db.prepare("SELECT data FROM docs WHERE col = ?1 AND id = ?2 AND deleted = 0").bind(col, id).first()) as any;
  return r ? JSON.parse(r.data) : null;
}

// The whole cottage in memory: small enough (a few hundred documents) to load at once for Munin's tools.
export async function loadAll(db: D1Database) {
  const { docs } = await changesSince(db, 0);
  const S = { items: {} as Record<string, Doc>, projects: {} as Record<string, Doc>, meta: {} as Record<string, Doc> };
  for (const d of docs) S[d.col][d.id] = { ...d.data, id: d.id };
  return S;
}

// ---- the event log (see schema.sql): append-only, no note text
export const EVENT_TYPES = ["capture", "sort", "pick", "finish", "reopen", "settle", "hex", "unhex", "burn", "focus", "close", "create", "edit", "waystone", "read", "understood"];
export type CottageEvent = { cid?: string; at?: number; type: string; who?: string; ref?: string; kind?: string; area?: string; project?: string; bin?: string; extra?: Record<string, unknown> };
const short = (v: unknown, n = 80) => (typeof v === "string" && v ? v.slice(0, n) : null);
export async function logEvents(db: D1Database, evs: CottageEvent[]): Promise<number> {
  await ensureSchema(db);
  const ok = evs.filter(e => e && EVENT_TYPES.includes(e.type)).slice(0, 200);
  if (!ok.length) return 0;
  const res = await db.batch(ok.map(e => db.prepare(
    "INSERT OR IGNORE INTO events (cid, at, type, who, ref, kind, area, project, bin, extra) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
  ).bind(short(e.cid, 60), Number(e.at) > 0 ? Math.round(Number(e.at)) : Date.now(), e.type, e.who === "Claude" ? "Claude" : "Sophia", short(e.ref, 190), short(e.kind, 20), short(e.area, 20), short(e.project, 180), short(e.bin, 10),
    e.extra && typeof e.extra === "object" ? JSON.stringify(e.extra).slice(0, 500) : null)));
  return res.reduce((n, r) => n + ((r.meta as any)?.changes || 0), 0);   // how many were new (resends are skipped)
}
export const logEvent = (db: D1Database, e: CottageEvent) => logEvents(db, [e]).catch(() => 0);   // never let logging break a write
export async function eventsSince(db: D1Database, sinceId: number, limit: number) {
  await ensureSchema(db);
  const rows = await db.prepare("SELECT id, at, type, who, ref, kind, area, project, bin, extra FROM events WHERE id > ?1 ORDER BY id LIMIT ?2").bind(sinceId, limit).all();
  return (rows.results as any[]).map(r => ({ ...r, extra: r.extra ? JSON.parse(r.extra) : null }));
}
// Events from a moment onward, oldest first (for "what happened since...").
export async function eventsFrom(db: D1Database, fromMs: number, limit = 500) {
  await ensureSchema(db);
  const rows = await db.prepare("SELECT id, at, type, who, ref, kind, area, project, bin, extra FROM events WHERE at >= ?1 ORDER BY at LIMIT ?2").bind(fromMs, limit).all();
  return (rows.results as any[]).map(r => ({ ...r, extra: r.extra ? JSON.parse(r.extra) : null }));
}
