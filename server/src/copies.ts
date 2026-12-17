// The nightly copy: the whole database, written out to a separate store every night and kept for 30 nights.
// It goes into Workers KV, next to the sign-ins, because that needs no card and can forget things by itself after a set
// time. So something Sophia burned is gone from the copies too, once the last copy made before the fire is 30 nights old.
//
// A copy is made in small parts, and how far it got is written down after each one. If a run is cut short, the next one
// (ten minutes later) carries on from there. The finished copy reads back as one file the app's "Restore" understands.
import { ensureSchema } from "./db";

type Store = { DB: D1Database; OAUTH_KV: KVNamespace };
export const NIGHTS = 30, DB_ROOM = 500_000_000, COPY_ROOM = 600_000_000;   // the free plan's 500 MB database; 600 MB of its 1 GB store
const ROWS = 200, PARTS_PER_RUN = 20;
const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export const nightOf = (ms: number) => day.format(new Date(ms));

// What gets copied, in order. `k` is the key each part carries on from; `line` writes one row.
const q = JSON.stringify;
const docs = (col: string) => ({ name: col, map: true, sql: `SELECT rowid AS k, id, data FROM docs WHERE col = '${col}' AND deleted = 0 AND rowid > ?1 ORDER BY rowid LIMIT ?2`, line: (r: any) => `${q(r.id)}:${r.data}` });
const SECTIONS: { name: string; map: boolean; sql: string; line: (r: any) => string }[] = [
  docs("items"), docs("projects"), docs("meta"),
  { name: "versions", map: false, sql: "SELECT n AS k, col, id, at, who, data FROM versions WHERE n > ?1 ORDER BY n LIMIT ?2", line: r => `{"col":${q(r.col)},"id":${q(r.id)},"at":${r.at},"who":${q(r.who)},"data":${r.data}}` },
  { name: "events", map: false, sql: "SELECT id AS k, cid, at, type, who, ref, kind, area, project, bin, extra FROM events WHERE id > ?1 ORDER BY id LIMIT ?2", line: r => { const { k, ...e } = r; return q(e); } },
];
type State = { s: number; k: number; parts: number[]; rows: number[] };

export async function nightlyCopy(env: Store, now = Date.now()): Promise<{ night: string; done: boolean; parts: number }> {
  await ensureSchema(env.DB);
  const night = nightOf(now);
  await env.DB.prepare("INSERT OR IGNORE INTO copies (night, started) VALUES (?1, ?2)").bind(night, now).run();
  const row = (await env.DB.prepare("SELECT done, bytes, state FROM copies WHERE night = ?1").bind(night).first()) as any;
  if (row.done) return { night, done: true, parts: 0 };
  const st: State = { s: 0, k: 0, parts: SECTIONS.map(() => 0), rows: SECTIONS.map(() => 0), ...JSON.parse(row.state) };
  // Keep 30 nights, or fewer if the copies ever get big enough to crowd the store.
  const last = (await env.DB.prepare("SELECT bytes FROM copies WHERE done > 0 ORDER BY night DESC LIMIT 1").first()) as any;
  const keep = { expirationTtl: Math.max(1, Math.min(NIGHTS, last?.bytes ? Math.floor(COPY_ROOM / last.bytes) : NIGHTS)) * 86400 };
  let bytes = row.bytes as number, made = 0;
  while (st.s < SECTIONS.length && made < PARTS_PER_RUN) {
    const sec = SECTIONS[st.s], rows = (await env.DB.prepare(sec.sql).bind(st.k, ROWS).all()).results as any[];
    if (rows.length) {
      const text = rows.map(sec.line).join(",\n");
      await env.OAUTH_KV.put(`copy:${night}:${sec.name}:${st.parts[st.s]}`, text, keep);
      bytes += text.length; st.parts[st.s]++; st.rows[st.s] += rows.length; st.k = rows[rows.length - 1].k; made++;
    }
    if (rows.length < ROWS) { st.s++; st.k = 0; }
    await env.DB.prepare("UPDATE copies SET bytes = ?2, state = ?3 WHERE night = ?1").bind(night, bytes, q(st)).run();
  }
  if (st.s < SECTIONS.length) return { night, done: false, parts: made };
  // The label goes on last: a copy without one isn't finished, and is never offered.
  const label = { night, at: now, bytes, parts: st.parts, rows: st.rows };
  await env.OAUTH_KV.put(`copydone:${night}`, q(label), { ...keep, metadata: label });
  await env.DB.prepare("UPDATE copies SET done = ?2 WHERE night = ?1").bind(night, Date.now()).run();
  await env.DB.prepare("DELETE FROM copies WHERE night < ?1").bind(nightOf(now - (NIGHTS + 1) * 86400e3)).run();
  return { night, done: true, parts: made };
}

// The finished copies, newest first. Read from the store itself, so this works even if the database is empty.
export async function listCopies(env: Store): Promise<{ night: string; at: number; bytes: number; rows: number[] }[]> {
  const { keys } = await env.OAUTH_KV.list({ prefix: "copydone:" });
  return keys.map(k => k.metadata as any).filter(Boolean).sort((a, b) => (a.night < b.night ? 1 : -1));
}
// One copy as a single file, in the same shape as the app's own backup, read out piece by piece.
export async function openCopy(env: Store, night: string): Promise<ReadableStream | null> {
  const label = (await env.OAUTH_KV.get(`copydone:${night}`, "json")) as any; if (!label) return null;
  const enc = new TextEncoder();
  const pieces = (async function* () {
    yield `{"app":"the-cottage","version":4,"exported":${q(new Date(label.at).toISOString())}`;
    for (const [s, sec] of SECTIONS.entries()) {
      yield `,\n"${sec.name}":${sec.map ? "{" : "["}`;
      for (let p = 0; p < label.parts[s]; p++) {
        const text = await env.OAUTH_KV.get(`copy:${night}:${sec.name}:${p}`);
        if (text === null) throw new Error(`The copy from ${night} is missing a piece (${sec.name} ${p}).`);
        yield (p ? ",\n" : "") + text;
      }
      yield sec.map ? "}" : "]";
    }
    yield "}";
  })();
  return new ReadableStream({ async pull(c) { const { value, done } = await pieces.next(); if (done) c.close(); else c.enqueue(enc.encode(value)); } });
}

// The gauge: how full the database is, how much it remembers, and when it was last copied.
export async function gauge(env: Store) {
  await ensureSchema(env.DB);
  const [v, c] = await env.DB.batch([env.DB.prepare("SELECT COUNT(*) AS n FROM versions"), env.DB.prepare("SELECT night, done, bytes FROM copies WHERE done > 0 ORDER BY night DESC LIMIT 1")]);
  const size = Number((v.meta as any)?.size_after) || 0, last = (c.results as any[])[0] || null;
  return { size, room: DB_ROOM, versions: (v.results as any[])[0].n as number, lastCopy: last ? { night: last.night as string, at: last.done as number, bytes: last.bytes as number } : null };
}
