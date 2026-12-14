// US safety voting map — standalone backend.
// Node.js + Express. Postgres when DATABASE_URL is set (Railway one-click
// Postgres), otherwise a local SQLite file, so it runs locally with no setup.
// Paired voting: one platform account can cast TWO ballots — one 'safe'
// and one 'danger' — either together in one submit or separately (one now,
// the other later). Each category is locked independently by
// UNIQUE(platform, account_key, choice); there is deliberately no edit /
// withdraw endpoint. The same state cannot be voted both safest and most
// dangerous by the same account.
//
// Local SQLite is tried in this order, so the app starts anywhere:
//   1. better-sqlite3 (optional; only tried if installed locally — it is NOT
//      a declared dependency, because its native build fails on Railway)
//   2. Node's built-in node:sqlite (Node >= 22.5)
//   3. a plain JSON file (data/votes.json) with the same unique-key rule
//      — only used when no SQLite engine is available at all.
//
// Facebook: the App Secret is read ONLY from env FACEBOOK_APP_SECRET and is
// never hardcoded, never logged, and never sent anywhere except to
// graph.facebook.com itself (the token issuer) for debug_token verification.
//
// Google (public version): YouTube votes use Google Sign-In. The browser
// sends a Google ID token; the server checks it with Google's tokeninfo
// endpoint (audience must be this app's GOOGLE_CLIENT_ID). Only the client
// ID is needed and it is public — there is no client secret in this flow.
// Google login needs no company: with only openid/email/profile
// (non-sensitive) scopes, the OAuth app can be published for everyone
// without verification review.

// City voting: inside ONE state, one platform account can cast TWO city
// ballots — one 'safe' city and one 'danger' city — with the same
// paired/locked rules as state voting. One account may only ever vote
// for cities in a single state: the first city vote locks the state for
// that account, keyed by UNIQUE(platform, account_key, choice) plus an
// app-level same-state check (a pair in one request is one state by
// construction). City votes are stored separately and never change state
// totals or the state map. City names are validated against
// public/cities.json (US Census Bureau places; English only), so a vote
// can only name a real place in that state.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');

const PORT = process.env.PORT || 3000;
const FACEBOOK_APP_ID = process.env.FACEBOOK_APP_ID || '1177882588071498';
const FACEBOOK_APP_SECRET = process.env.FACEBOOK_APP_SECRET || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const TIKTOK_CLIENT_KEY = process.env.TIKTOK_CLIENT_KEY || '';
const TIKTOK_CLIENT_SECRET = process.env.TIKTOK_CLIENT_SECRET || '';
const DATABASE_URL = process.env.DATABASE_URL || '';

const PLATFORMS = ['tiktok', 'x', 'facebook', 'youtube'];
const PUBLIC_PLATFORMS = ['tiktok', 'youtube'];
// Platforms open to public voting in the UI. X and Facebook are hidden
// (Facebook public login needs registered-company verification; X login is
// pay-per-verification), but their backend routes and stored votes are kept
// for internal testing, so they can be re-enabled without rewriting code.
// The combined ('all') results below count only these public platforms,
// so hidden test votes do not colour the public map or totals.

// 50 states + DC. Code is the stable key; names shown in the UI.
const STATES = [
  ['AL', 'Alabama', '阿拉巴马'], ['AK', 'Alaska', '阿拉斯加'], ['AZ', 'Arizona', '亚利桑那'],
  ['AR', 'Arkansas', '阿肯色'], ['CA', 'California', '加利福尼亚'], ['CO', 'Colorado', '科罗拉多'],
  ['CT', 'Connecticut', '康涅狄格'], ['DE', 'Delaware', '特拉华'], ['DC', 'District of Columbia', '华盛顿特区'],
  ['FL', 'Florida', '佛罗里达'], ['GA', 'Georgia', '佐治亚'], ['HI', 'Hawaii', '夏威夷'],
  ['ID', 'Idaho', '爱达荷'], ['IL', 'Illinois', '伊利诺伊'], ['IN', 'Indiana', '印第安纳'],
  ['IA', 'Iowa', '艾奥瓦'], ['KS', 'Kansas', '堪萨斯'], ['KY', 'Kentucky', '肯塔基'],
  ['LA', 'Louisiana', '路易斯安那'], ['ME', 'Maine', '缅因'], ['MD', 'Maryland', '马里兰'],
  ['MA', 'Massachusetts', '马萨诸塞'], ['MI', 'Michigan', '密歇根'], ['MN', 'Minnesota', '明尼苏达'],
  ['MS', 'Mississippi', '密西西比'], ['MO', 'Missouri', '密苏里'], ['MT', 'Montana', '蒙大拿'],
  ['NE', 'Nebraska', '内布拉斯加'], ['NV', 'Nevada', '内华达'], ['NH', 'New Hampshire', '新罕布什尔'],
  ['NJ', 'New Jersey', '新泽西'], ['NM', 'New Mexico', '新墨西哥'], ['NY', 'New York', '纽约'],
  ['NC', 'North Carolina', '北卡罗来纳'], ['ND', 'North Dakota', '北达科他'], ['OH', 'Ohio', '俄亥俄'],
  ['OK', 'Oklahoma', '俄克拉何马'], ['OR', 'Oregon', '俄勒冈'], ['PA', 'Pennsylvania', '宾夕法尼亚'],
  ['RI', 'Rhode Island', '罗得岛'], ['SC', 'South Carolina', '南卡罗来纳'], ['SD', 'South Dakota', '南达科他'],
  ['TN', 'Tennessee', '田纳西'], ['TX', 'Texas', '得克萨斯'], ['UT', 'Utah', '犹他'],
  ['VT', 'Vermont', '佛蒙特'], ['VA', 'Virginia', '弗吉尼亚'], ['WA', 'Washington', '华盛顿'],
  ['WV', 'West Virginia', '西弗吉尼亚'], ['WI', 'Wisconsin', '威斯康星'], ['WY', 'Wyoming', '怀俄明'],
].map(([code, name, zh]) => ({ code, name, zh }));

const STATE_BY_CODE = Object.fromEntries(STATES.map((s) => [s.code, s]));

// City dataset (public/cities.json): { top10: {CA: [...]}, all: {CA: [...]}, ... }
// Loaded once at startup; if it is missing the server still starts, but
// city votes are rejected until the file is present.
let CITY_DATA = { top10: {}, all: {} };
try {
  CITY_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'cities.json'), 'utf8'));
} catch (e) {
  console.error('cities.json not loaded:', e.message);
}
const CITY_SET = {}; // state_code -> Map(lowercase name -> canonical name)
for (const [code, names] of Object.entries(CITY_DATA.all || {})) {
  const m = new Map();
  for (const n of names || []) m.set(String(n).toLowerCase(), n);
  CITY_SET[code] = m;
}
function canonicalCity(stateCode, city) {
  const m = CITY_SET[stateCode];
  if (!m) return null;
  return m.get(String(city || '').trim().toLowerCase()) || null;
}

// ---------------------------------------------------------------- DB layer
let dbKind = DATABASE_URL ? 'postgres' : 'sqlite';
let pgPool = null;
let sqlite = null;   // { exec, prepare } adapter, or null
let jsonStore = null; // { rows, save } fallback, or null
let cityJsonStore = null; // city-votes fallback store (JSON-file mode only)

// Open a local SQLite file with whichever engine is available.
// Returns { exec(sql), prepare(sql) -> {get,all,run} } or null.
function openSqlite(file) {
  try {
    const Database = require('better-sqlite3');
    const db = new Database(file);
    return { exec: (s) => db.exec(s), prepare: (s) => db.prepare(s), engine: 'better-sqlite3' };
  } catch (e) { /* binary unavailable in this environment; try built-in */ }
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file);
    return {
      engine: 'node:sqlite',
      exec: (s) => db.exec(s),
      prepare: (s) => {
        const st = db.prepare(s);
        return {
          get: (...a) => st.get(...a),
          all: (...a) => st.all(...a),
          run: (...a) => {
            const r = st.run(...a);
            return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.changes };
          },
        };
      },
    };
  } catch (e) { return null; }
}

function openJsonStore(file) {
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); if (!Array.isArray(rows)) rows = []; } catch (e) { rows = []; }
  return {
    rows,
    save() { fs.writeFileSync(file, JSON.stringify(rows)); },
  };
}

async function dbInit() {
  if (dbKind === 'postgres') {
    const { Pool } = require('pg');
    pgPool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS votes (
        id SERIAL PRIMARY KEY,
        platform TEXT NOT NULL,
        account_key TEXT NOT NULL,
        state_code TEXT NOT NULL,
        state_name TEXT NOT NULL,
        choice TEXT NOT NULL CHECK (choice IN ('safe','danger')),
        verified BOOLEAN NOT NULL DEFAULT FALSE,
        display_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (platform, account_key, choice)
      )`);
    // Migration from the old one-ballot rule UNIQUE(platform, account_key):
    // drop the old constraint if it still exists, add the per-choice one.
    // This preserves the existing production vote (e.g. huang's CA safe).
    await pgPool.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'votes_platform_account_key_key') THEN
          ALTER TABLE votes DROP CONSTRAINT votes_platform_account_key_key;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'votes_platform_account_key_choice_key') THEN
          ALTER TABLE votes ADD CONSTRAINT votes_platform_account_key_choice_key UNIQUE (platform, account_key, choice);
        END IF;
      END $$`);
    // Indexes for the results aggregation (GROUP BY state_code, choice,
    // with and without a platform filter). Without these the tally is a
    // full-table scan on every page load; with them it stays an index scan
    // as the vote table grows.
    await pgPool.query(`
      CREATE INDEX IF NOT EXISTS votes_results_idx ON votes (state_code, choice);
      CREATE INDEX IF NOT EXISTS votes_platform_results_idx ON votes (platform, state_code, choice);`);
    // City votes: same paired/locked shape, scoped to ONE state per
    // account — UNIQUE(platform, account_key, choice) so an account gets
    // at most one safe city and one danger city, both in the same state.
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS city_votes (
        id SERIAL PRIMARY KEY,
        platform TEXT NOT NULL,
        account_key TEXT NOT NULL,
        state_code TEXT NOT NULL,
        city TEXT NOT NULL,
        choice TEXT NOT NULL CHECK (choice IN ('safe','danger')),
        verified BOOLEAN NOT NULL DEFAULT FALSE,
        display_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (platform, account_key, choice)
      );
      CREATE INDEX IF NOT EXISTS city_votes_results_idx ON city_votes (state_code, city, choice);
      CREATE INDEX IF NOT EXISTS city_votes_platform_results_idx ON city_votes (platform, state_code, city, choice);`);
    // Migration from the old per-state rule
    // UNIQUE(platform, account_key, state_code, choice), which let one
    // account vote in every state: drop it and keep the one-state rule.
    // Production has no city votes yet, so this cannot conflict.
    await pgPool.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'city_votes_platform_account_key_state_code_choice_key') THEN
          ALTER TABLE city_votes DROP CONSTRAINT city_votes_platform_account_key_state_code_choice_key;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'city_votes_platform_account_key_choice_key') THEN
          ALTER TABLE city_votes ADD CONSTRAINT city_votes_platform_account_key_choice_key UNIQUE (platform, account_key, choice);
        END IF;
      END $$`);
    return;
  }
  const dataDir = path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  sqlite = openSqlite(path.join(dataDir, 'votes.db'));
  if (sqlite) {
    dbKind = `sqlite (${sqlite.engine})`;
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS votes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        account_key TEXT NOT NULL,
        state_code TEXT NOT NULL,
        state_name TEXT NOT NULL,
        choice TEXT NOT NULL CHECK (choice IN ('safe','danger')),
        verified INTEGER NOT NULL DEFAULT 0,
        display_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (platform, account_key, choice)
      )`);
    // Migration from the old UNIQUE(platform, account_key): SQLite cannot
    // drop a constraint, so rebuild the table if the old shape is present.
    try {
      const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='votes'").get();
      if (row && row.sql && /UNIQUE\s*\(\s*platform\s*,\s*account_key\s*\)/i.test(row.sql)) {
        sqlite.exec(`
          CREATE TABLE votes_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            platform TEXT NOT NULL, account_key TEXT NOT NULL,
            state_code TEXT NOT NULL, state_name TEXT NOT NULL,
            choice TEXT NOT NULL CHECK (choice IN ('safe','danger')),
            verified INTEGER NOT NULL DEFAULT 0, display_name TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE (platform, account_key, choice)
          );
          INSERT INTO votes_new (id, platform, account_key, state_code, state_name, choice, verified, display_name, created_at)
            SELECT id, platform, account_key, state_code, state_name, choice, verified, display_name, created_at FROM votes;
          DROP TABLE votes;
          ALTER TABLE votes_new RENAME TO votes;`);
      }
    } catch (e) { /* fresh table already has the new shape; nothing to migrate */ }
    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS votes_results_idx ON votes (state_code, choice);
      CREATE INDEX IF NOT EXISTS votes_platform_results_idx ON votes (platform, state_code, choice);`);
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS city_votes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        account_key TEXT NOT NULL,
        state_code TEXT NOT NULL,
        city TEXT NOT NULL,
        choice TEXT NOT NULL CHECK (choice IN ('safe','danger')),
        verified INTEGER NOT NULL DEFAULT 0,
        display_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (platform, account_key, choice)
      );
      CREATE INDEX IF NOT EXISTS city_votes_results_idx ON city_votes (state_code, city, choice);
      CREATE INDEX IF NOT EXISTS city_votes_platform_results_idx ON city_votes (platform, state_code, city, choice);`);
    // Migration from the old per-state UNIQUE(platform, account_key,
    // state_code, choice): rebuild the table if the old shape is present.
    // If existing rows conflict with the one-state rule the rebuild
    // fails and the old table stays — the app-level check below still
    // enforces one state per account.
    try {
      const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='city_votes'").get();
      if (row && row.sql && /UNIQUE\s*\(\s*platform\s*,\s*account_key\s*,\s*state_code\s*,\s*choice\s*\)/i.test(row.sql)) {
        sqlite.exec(`
          CREATE TABLE city_votes_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            platform TEXT NOT NULL, account_key TEXT NOT NULL,
            state_code TEXT NOT NULL, city TEXT NOT NULL,
            choice TEXT NOT NULL CHECK (choice IN ('safe','danger')),
            verified INTEGER NOT NULL DEFAULT 0, display_name TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE (platform, account_key, choice)
          );
          INSERT INTO city_votes_new (id, platform, account_key, state_code, city, choice, verified, display_name, created_at)
            SELECT id, platform, account_key, state_code, city, choice, verified, display_name, created_at FROM city_votes;
          DROP TABLE city_votes;
          ALTER TABLE city_votes_new RENAME TO city_votes;`);
      }
    } catch (e) { /* old shape stays; app-level check still enforces the rule */ }
  } else {
    dbKind = 'json-file';
    jsonStore = openJsonStore(path.join(dataDir, 'votes.json'));
    cityJsonStore = openJsonStore(path.join(dataDir, 'city-votes.json'));
  }
}

function rowToBallot(r) {
  if (!r) return null;
  return {
    platform: r.platform,
    accountKey: r.account_key,
    stateCode: r.state_code,
    stateName: r.state_name,
    choice: r.choice,
    verified: !!r.verified,
    displayName: r.display_name || null,
    createdAt: r.created_at,
  };
}

async function dbGetBallots(platform, accountKey) {
  if (dbKind === 'postgres') {
    const { rows } = await pgPool.query(
      'SELECT * FROM votes WHERE platform = $1 AND account_key = $2 ORDER BY choice', [platform, accountKey]);
    return rows.map(rowToBallot);
  }
  if (jsonStore) {
    return jsonStore.rows.filter((r) => r.platform === platform && r.account_key === accountKey).map(rowToBallot);
  }
  const rows = sqlite.prepare(
    'SELECT * FROM votes WHERE platform = ? AND account_key = ? ORDER BY choice').all(platform, accountKey);
  return rows.map(rowToBallot);
}

async function dbGetBallot(platform, accountKey, choice) {
  const ballots = await dbGetBallots(platform, accountKey);
  if (choice) return ballots.find((b) => b.choice === choice) || null;
  return ballots[0] || null;
}

async function dbInsertVote(v) {
  // Returns {ballot} on success, {alreadyVoted:true, ballot} if this
  // category was already cast, or {sameState:true, ballot} if the same
  // account already voted this state in the opposite category.
  const existing = await dbGetBallots(v.platform, v.accountKey);
  const sameChoice = existing.find((b) => b.choice === v.choice);
  if (sameChoice) return { alreadyVoted: true, ballot: sameChoice };
  const oppositeSameState = existing.find((b) => b.choice !== v.choice && b.stateCode === v.stateCode);
  if (oppositeSameState) return { sameState: true, ballot: oppositeSameState };
  if (dbKind === 'postgres') {
    try {
      const { rows } = await pgPool.query(
        `INSERT INTO votes (platform, account_key, state_code, state_name, choice, verified, display_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [v.platform, v.accountKey, v.stateCode, v.stateName, v.choice, v.verified, v.displayName || null]);
      return { ballot: rowToBallot(rows[0]) };
    } catch (e) {
      if (e.code === '23505') return { alreadyVoted: true, ballot: await dbGetBallot(v.platform, v.accountKey, v.choice) };
      throw e;
    }
  }
  if (jsonStore) {
    const row = {
      id: jsonStore.rows.length + 1,
      platform: v.platform, account_key: v.accountKey, state_code: v.stateCode,
      state_name: v.stateName, choice: v.choice, verified: v.verified ? 1 : 0,
      display_name: v.displayName || null, created_at: new Date().toISOString(),
    };
    jsonStore.rows.push(row);
    jsonStore.save();
    return { ballot: rowToBallot(row) };
  }
  try {
    const info = sqlite.prepare(
      `INSERT INTO votes (platform, account_key, state_code, state_name, choice, verified, display_name)
       VALUES (?,?,?,?,?,?,?)`).run(
      v.platform, v.accountKey, v.stateCode, v.stateName, v.choice, v.verified ? 1 : 0, v.displayName || null);
    const row = sqlite.prepare('SELECT * FROM votes WHERE id = ?').get(info.lastInsertRowid);
    return { ballot: rowToBallot(row) };
  } catch (e) {
    if (String(e.code) === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/.test(String(e.message))) {
      return { alreadyVoted: true, ballot: await dbGetBallot(v.platform, v.accountKey, v.choice) };
    }
    throw e;
  }
}

async function dbInsertVotes(list) {
  // Insert a pair (or a single) after validating the whole request first,
  // so a same-state pair never leaves a half-cast ballot behind.
  const inserted = [], already = [], sameState = [];
  for (const v of list) {
    const r = await dbInsertVote(v);
    if (r.ballot && !r.alreadyVoted && !r.sameState) inserted.push(r.ballot);
    else if (r.alreadyVoted) already.push(r.ballot);
    else if (r.sameState) sameState.push(r.ballot);
  }
  return { inserted, already, sameState };
}

// ------------------------------------------------------- city votes (DB)
function rowToCityBallot(r) {
  if (!r) return null;
  return {
    platform: r.platform,
    accountKey: r.account_key,
    stateCode: r.state_code,
    city: r.city,
    choice: r.choice,
    verified: !!r.verified,
    displayName: r.display_name || null,
    createdAt: r.created_at,
  };
}

async function dbGetAllCityBallots(platform, accountKey) {
  // All city ballots for one account, across states. An account may only
  // ever vote in one state, so this is normally 0–2 rows, all in the
  // same state; it is what the one-state rule is checked against.
  if (dbKind === 'postgres') {
    const { rows } = await pgPool.query(
      'SELECT * FROM city_votes WHERE platform = $1 AND account_key = $2 ORDER BY choice',
      [platform, accountKey]);
    return rows.map(rowToCityBallot);
  }
  if (cityJsonStore) {
    return cityJsonStore.rows
      .filter((r) => r.platform === platform && r.account_key === accountKey)
      .map(rowToCityBallot);
  }
  const rows = sqlite.prepare(
    'SELECT * FROM city_votes WHERE platform = ? AND account_key = ? ORDER BY choice')
    .all(platform, accountKey);
  return rows.map(rowToCityBallot);
}

async function dbGetCityBallots(platform, accountKey, stateCode) {
  if (dbKind === 'postgres') {
    const { rows } = await pgPool.query(
      'SELECT * FROM city_votes WHERE platform = $1 AND account_key = $2 AND state_code = $3 ORDER BY choice',
      [platform, accountKey, stateCode]);
    return rows.map(rowToCityBallot);
  }
  if (cityJsonStore) {
    return cityJsonStore.rows
      .filter((r) => r.platform === platform && r.account_key === accountKey && r.state_code === stateCode)
      .map(rowToCityBallot);
  }
  const rows = sqlite.prepare(
    'SELECT * FROM city_votes WHERE platform = ? AND account_key = ? AND state_code = ? ORDER BY choice')
    .all(platform, accountKey, stateCode);
  return rows.map(rowToCityBallot);
}

async function dbInsertCityVote(v) {
  // Mirrors dbInsertVote, with the one-state rule: {ballot},
  // {alreadyVoted}, {sameCity} when the same city was already voted in
  // the other category, or {stateLocked} when the account already voted
  // for cities in a different state. The DB unique constraint
  // (platform, account_key, choice) is the backstop for the category
  // lock; the state check below is the backstop for the one-state rule.
  const existing = await dbGetAllCityBallots(v.platform, v.accountKey);
  const sameChoice = existing.find((b) => b.choice === v.choice);
  if (sameChoice) return { alreadyVoted: true, ballot: sameChoice };
  const otherState = existing.find((b) => b.stateCode !== v.stateCode);
  if (otherState) return { stateLocked: true, ballot: otherState };
  const oppositeSameCity = existing.find((b) => b.choice !== v.choice && b.city === v.city);
  if (oppositeSameCity) return { sameCity: true, ballot: oppositeSameCity };
  if (dbKind === 'postgres') {
    try {
      const { rows } = await pgPool.query(
        `INSERT INTO city_votes (platform, account_key, state_code, city, choice, verified, display_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [v.platform, v.accountKey, v.stateCode, v.city, v.choice, v.verified, v.displayName || null]);
      return { ballot: rowToCityBallot(rows[0]) };
    } catch (e) {
      if (e.code === '23505') {
        const b = (await dbGetCityBallots(v.platform, v.accountKey, v.stateCode)).find((x) => x.choice === v.choice);
        return { alreadyVoted: true, ballot: b || null };
      }
      throw e;
    }
  }
  if (cityJsonStore) {
    const row = {
      id: cityJsonStore.rows.length + 1,
      platform: v.platform, account_key: v.accountKey, state_code: v.stateCode,
      city: v.city, choice: v.choice, verified: v.verified ? 1 : 0,
      display_name: v.displayName || null, created_at: new Date().toISOString(),
    };
    cityJsonStore.rows.push(row);
    cityJsonStore.save();
    return { ballot: rowToCityBallot(row) };
  }
  try {
    const info = sqlite.prepare(
      `INSERT INTO city_votes (platform, account_key, state_code, city, choice, verified, display_name)
       VALUES (?,?,?,?,?,?,?)`).run(
      v.platform, v.accountKey, v.stateCode, v.city, v.choice, v.verified ? 1 : 0, v.displayName || null);
    const row = sqlite.prepare('SELECT * FROM city_votes WHERE id = ?').get(info.lastInsertRowid);
    return { ballot: rowToCityBallot(row) };
  } catch (e) {
    if (String(e.code) === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/.test(String(e.message))) {
      const b = (await dbGetCityBallots(v.platform, v.accountKey, v.stateCode)).find((x) => x.choice === v.choice);
      return { alreadyVoted: true, ballot: b || null };
    }
    throw e;
  }
}

async function dbInsertCityVotes(list) {
  const inserted = [], already = [], sameCity = [], stateLocked = [];
  for (const v of list) {
    const r = await dbInsertCityVote(v);
    if (r.ballot && !r.alreadyVoted && !r.sameCity && !r.stateLocked) inserted.push(r.ballot);
    else if (r.alreadyVoted) already.push(r.ballot);
    else if (r.sameCity) sameCity.push(r.ballot);
    else if (r.stateLocked) stateLocked.push(r.ballot);
  }
  return { inserted, already, sameCity, stateLocked };
}

async function dbCityResults(stateCode, view) {
  // Per-city tallies for one state. view 'all' counts PUBLIC_PLATFORMS only,
  // mirroring dbResults; a single-platform view counts that platform.
  let tallyRows, totals;
  if (dbKind === 'postgres') {
    let params, where;
    if (view === 'all') {
      params = [stateCode, PUBLIC_PLATFORMS];
      where = ' WHERE state_code = $1 AND platform = ANY($2)';
    } else {
      params = [stateCode, view];
      where = ' WHERE state_code = $1 AND platform = $2';
    }
    const r = await pgPool.query(
      `SELECT city, choice, COUNT(*)::int AS n FROM city_votes${where} GROUP BY city, choice`, params);
    tallyRows = r.rows;
    const t = await pgPool.query(
      'SELECT platform, COUNT(*)::int AS n FROM city_votes WHERE state_code = $1 AND platform = ANY($2) GROUP BY platform', [stateCode, PUBLIC_PLATFORMS]);
    totals = Object.fromEntries(PLATFORMS.map((p) => [p, 0]));
    for (const row of t.rows) totals[row.platform] = row.n;
  } else {
    const allRows = cityJsonStore
      ? cityJsonStore.rows
      : sqlite.prepare('SELECT * FROM city_votes').all();
    const inState = allRows.filter((r) => r.state_code === stateCode);
    const inView = view === 'all'
      ? inState.filter((r) => PUBLIC_PLATFORMS.includes(r.platform))
      : inState.filter((r) => r.platform === view);
    const tally = {};
    for (const r of inView) {
      const k = `${r.city}|${r.choice}`;
      tally[k] = (tally[k] || 0) + 1;
    }
    tallyRows = Object.entries(tally).map(([k, n]) => {
      const [city, choice] = k.split('|');
      return { city, choice, n };
    });
    totals = Object.fromEntries(PLATFORMS.map((p) => [p, 0]));
    for (const r of inState) if (PUBLIC_PLATFORMS.includes(r.platform)) totals[r.platform] = (totals[r.platform] || 0) + 1;
  }
  const cities = {};
  for (const r of tallyRows) {
    if (!cities[r.city]) cities[r.city] = { city: r.city, safe: 0, danger: 0 };
    if (r.choice === 'safe') cities[r.city].safe = Number(r.n);
    else if (r.choice === 'danger') cities[r.city].danger = Number(r.n);
  }
  totals.all = PUBLIC_PLATFORMS.reduce((a, p) => a + (totals[p] || 0), 0);
  return { state: stateCode, view, cities: Object.values(cities), totals };
}

async function dbResults(view) {
  // view = 'all' or one platform. Returns per-state tallies + per-platform totals.
  let tallyRows; // [{state_code, choice, n}]
  let totals;
  if (dbKind === 'postgres') {
    let params, where;
    if (view === 'all') {
      params = [PUBLIC_PLATFORMS];
      where = ' WHERE platform = ANY($1)';
    } else {
      params = [view];
      where = ' WHERE platform = $1';
    }
    const r = await pgPool.query(
      `SELECT state_code, choice, COUNT(*)::int AS n FROM votes${where} GROUP BY state_code, choice`, params);
    tallyRows = r.rows;
    const t = await pgPool.query('SELECT platform, COUNT(*)::int AS n FROM votes WHERE platform = ANY($1) GROUP BY platform', [PUBLIC_PLATFORMS]);
    totals = Object.fromEntries(PLATFORMS.map((p) => [p, 0]));
    for (const row of t.rows) totals[row.platform] = row.n;
  } else {
    const allRows = jsonStore
      ? jsonStore.rows
      : sqlite.prepare('SELECT * FROM votes').all();
    const inView = view === 'all'
      ? allRows.filter((r) => PUBLIC_PLATFORMS.includes(r.platform))
      : allRows.filter((r) => r.platform === view);
    const tally = {};
    for (const r of inView) {
      const k = `${r.state_code}|${r.choice}`;
      tally[k] = (tally[k] || 0) + 1;
    }
    tallyRows = Object.entries(tally).map(([k, n]) => {
      const [state_code, choice] = k.split('|');
      return { state_code, choice, n };
    });
    totals = Object.fromEntries(PLATFORMS.map((p) => [p, 0]));
    for (const r of allRows) if (PUBLIC_PLATFORMS.includes(r.platform)) totals[r.platform] = (totals[r.platform] || 0) + 1;
  }
  const states = {};
  for (const s of STATES) states[s.code] = { code: s.code, name: s.name, zh: s.zh, safe: 0, danger: 0 };
  for (const r of tallyRows) {
    if (!states[r.state_code]) continue;
    if (r.choice === 'safe') states[r.state_code].safe = Number(r.n);
    else if (r.choice === 'danger') states[r.state_code].danger = Number(r.n);
  }
  totals.all = PUBLIC_PLATFORMS.reduce((a, p) => a + (totals[p] || 0), 0);
  return { view, states: Object.values(states), totals };
}

// Results cache: the tally is the hot path (every page load, every view),
// while votes are comparatively rare. Cache each view for 30 seconds and
// clear the cache on any successful vote, so a spike of readers hits memory
// instead of the database. Trade-off, by design: counts can lag up to 30
// seconds behind the newest vote. Single-instance server, so an in-memory
// cache is enough; a multi-instance deployment would need a shared cache.
const RESULTS_TTL_MS = 30_000;
const resultsCache = new Map(); // view -> { at, data }
async function cachedResults(view) {
  const hit = resultsCache.get(view);
  if (hit && Date.now() - hit.at < RESULTS_TTL_MS) return hit.data;
  const data = await dbResults(view);
  resultsCache.set(view, { at: Date.now(), data });
  return data;
}
function clearResultsCache() { resultsCache.clear(); cityResultsCache.clear(); }

// City results cache, keyed by state+view, same 30s TTL as state results.
const cityResultsCache = new Map(); // `state:view` -> { at, data }
async function cachedCityResults(stateCode, view) {
  const key = `${stateCode}:${view}`;
  const hit = cityResultsCache.get(key);
  if (hit && Date.now() - hit.at < RESULTS_TTL_MS) return hit.data;
  const data = await dbCityResults(stateCode, view);
  cityResultsCache.set(key, { at: Date.now(), data });
  return data;
}

// Resolve a voter identity from a request body / query, exactly like
// /api/vote does (Facebook token, Google ID token, TikTok session, or a
// typed account name for platforms without a login). Shared by the city
// endpoints so city voting uses the same auth as state voting.
async function resolveAccount(platform, src) {
  if (platform === 'facebook') {
    const me = await verifyFacebookToken(src.accessToken);
    return { accountKey: `fb:${me.id}`, displayName: me.name, verified: true };
  }
  if (platform === 'youtube') {
    const me = await verifyGoogleToken(src.idToken);
    return { accountKey: `google:${me.id}`, displayName: me.name, verified: true };
  }
  if (platform === 'tiktok' && (src.sessionId || src.tiktokSessionId)) {
    const s = verifyTikTokSession(src.sessionId || src.tiktokSessionId);
    return { accountKey: `tiktok:${s.openId}`, displayName: s.displayName, verified: true };
  }
  if (platform === 'tiktok') {
    // TikTok votes REQUIRE a Login Kit session; a typed name is never
    // accepted. The name-only fallback used to exist before review, but it
    // let anyone invent TikTok names and pollute the public totals, so it
    // is closed. X keeps the typed-name fallback (no X login exists, and
    // X is hidden from the public UI and excluded from public totals).
    throw Object.assign(new Error('请先用 TikTok 登录再投票'), { status: 401 });
  }
  // X has no login integration and is hidden from the public UI; typed
  // names are not accepted for any platform anymore.
  throw Object.assign(new Error('该平台暂未开放投票'), { status: 403 });
  return { accountKey: name, displayName: String(src.accountName || src.account).trim(), verified: false };
}

// ------------------------------------------------------- Facebook verify
async function verifyFacebookToken(accessToken) {
  if (!accessToken) throw Object.assign(new Error('缺少 Facebook 登录凭证'), { status: 401 });
  if (!FACEBOOK_APP_SECRET) {
    throw Object.assign(new Error('服务器未配置 FACEBOOK_APP_SECRET，无法核对 Facebook 登录'), { status: 500 });
  }
  // debug_token: the access token is sent only to its issuer, graph.facebook.com.
  const appToken = `${FACEBOOK_APP_ID}|${FACEBOOK_APP_SECRET}`;
  const debugUrl = `https://graph.facebook.com/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(appToken)}`;
  const debugRes = await fetch(debugUrl);
  const debug = await debugRes.json();
  const d = debug && debug.data;
  if (!debugRes.ok || !d || !d.is_valid || d.app_id !== FACEBOOK_APP_ID || !d.user_id) {
    throw Object.assign(new Error('Facebook 凭证无效或不是本站应用签发的'), { status: 401 });
  }
  const meRes = await fetch(
    `https://graph.facebook.com/me?fields=id,name&access_token=${encodeURIComponent(accessToken)}`);
  const me = await meRes.json();
  if (!meRes.ok || !me.id || me.id !== d.user_id) {
    throw Object.assign(new Error('无法从 Facebook 取回账号身份'), { status: 401 });
  }
  return { id: me.id, name: me.name || '' };
}

function normalizeAccountName(name) {
  return String(name || '').trim().replace(/^@+/, '').replace(/\s+/g, ' ').toLowerCase();
}

// ------------------------------------------------------------------ Google
// Google Sign-In (public version): the browser gets a Google ID token via
// Google Identity Services and sends it here. We verify it with Google's
// tokeninfo endpoint: audience must be this app's client ID, issuer must be
// Google, and it must not be expired. Only the client ID is needed — there
// is no client secret in this flow, and the client ID is public.
async function verifyGoogleToken(idToken) {
  if (!idToken) throw Object.assign(new Error('缺少 Google 登录凭证'), { status: 401 });
  if (!GOOGLE_CLIENT_ID) {
    throw Object.assign(new Error('服务器未配置 GOOGLE_CLIENT_ID，无法核对 Google 登录'), { status: 500 });
  }
  const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  const info = await infoRes.json();
  if (!infoRes.ok || !info.sub || info.aud !== GOOGLE_CLIENT_ID) {
    throw Object.assign(new Error('Google 凭证无效或不是本站应用签发的'), { status: 401 });
  }
  if (info.iss !== 'https://accounts.google.com' && info.iss !== 'accounts.google.com') {
    throw Object.assign(new Error('Google 凭证签发方无效'), { status: 401 });
  }
  if (info.exp && Number(info.exp) * 1000 < Date.now()) {
    throw Object.assign(new Error('Google 凭证已过期'), { status: 401 });
  }
  return { id: info.sub, name: info.name || info.email || '' };
}

// ------------------------------------------------------------------ TikTok
// TikTok Login Kit (free — no per-call charge, unlike X's pay-per-use API):
// OAuth 2.0 authorization code flow. The browser is redirected to TikTok,
// TikTok redirects back to /auth/tiktok/callback with a code, the server
// exchanges it for an access token, then reads the user with the Display
// API (/v2/user/info/?fields=open_id,display_name). Identity is the
// app-scoped open_id. The server keeps a short-lived session (the TikTok
// access token is only used once, at login, to fetch the identity; the
// session id is what the browser then presents when voting, so a vote
// never re-calls TikTok). Sessions live in memory; a server restart logs
// TikTok users out and they simply log in again.
// Production use needs TikTok app review (Login Kit + Display API); before
// that, only sandbox/test users can log in.
const tiktokStates = new Map(); // state -> { createdAt }
const tiktokSessions = new Map(); // sessionId -> { openId, displayName, createdAt }
const TIKTOK_STATE_TTL_MS = 10 * 60 * 1000;
const TIKTOK_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
function tiktokBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  const proto = req.get('x-forwarded-proto') || req.protocol;
  return `${proto}://${req.get('host')}`;
}
function tiktokRedirectUri(req) {
  return `${tiktokBaseUrl(req)}/auth/tiktok/callback`;
}
function verifyTikTokSession(sessionId) {
  const s = sessionId && tiktokSessions.get(sessionId);
  if (!s) throw Object.assign(new Error('TikTok 登录已过期，请重新登录'), { status: 401 });
  if (Date.now() - s.createdAt > TIKTOK_SESSION_TTL_MS) {
    tiktokSessions.delete(sessionId);
    throw Object.assign(new Error('TikTok 登录已过期，请重新登录'), { status: 401 });
  }
  return s;
}
async function exchangeTikTokCode(req, code) {
  const tokenRes = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_key: TIKTOK_CLIENT_KEY,
      client_secret: TIKTOK_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: tiktokRedirectUri(req),
    }),
  });
  const token = await tokenRes.json();
  if (!tokenRes.ok || !token.access_token || !token.open_id) {
    throw Object.assign(new Error('TikTok 换取凭证失败：' + (token.error_description || token.error || '未知错误')), { status: 401 });
  }
  const meRes = await fetch(
    'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',
    { headers: { Authorization: `Bearer ${token.access_token}` } });
  const me = await meRes.json();
  const user = me && me.data && me.data.user;
  if (!meRes.ok || !user || !user.open_id || user.open_id !== token.open_id) {
    throw Object.assign(new Error('无法从 TikTok 取回账号身份'), { status: 401 });
  }
  return { openId: user.open_id, displayName: user.display_name || '' };
}

// ------------------------------------------------------------------ app
const app = express();
// Railway terminates TLS and forwards the real client IP in
// X-Forwarded-For; trust the first proxy hop so req.ip is the voter, not
// the Railway proxy. Without this, every visitor would share one bucket
// and the limiters below would block everyone at once.
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

// ------------------------------------------------------- rate limiting
// In-memory per-IP sliding-window limiters, no new dependency. This is
// the anti-script layer: one account can only cast one ballot per
// category anyway (DB unique constraint), but without a limit a script
// could fire unlimited attempts from one IP with many real accounts.
// Limits are per IP per rolling hour, deliberately generous for real
// users (a household behind one NAT can still vote), and tight enough
// to make scripted bulk voting slow:
//   state votes: 10/hr  (a person needs at most 2, plus retries)
//   city votes:  60/hr  (cities are per-state, so a keen voter may cast
//                        many pairs; 60 still caps a script)
//   verify:      30/hr  (each call hits Facebook/Google/TikTok)
//   TikTok auth start: 20/hr
//   ballot lookups: 60/hr (page loads and platform switches call these)
// Single-instance server, so in-memory state is enough — same caveat as
// the results cache and TikTok sessions: a restart clears the buckets.
// Reads (/api/results, /health) are NOT limited: the tally is cached and
// a viral spike of readers must not be throttled.
function rateLimit({ windowMs, max, message }) {
  const hits = new Map(); // ip -> [timestamps, oldest first]
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    let arr = hits.get(ip);
    if (!arr) { arr = []; hits.set(ip, arr); }
    while (arr.length && arr[0] <= now - windowMs) arr.shift();
    if (arr.length >= max) {
      const retryAfter = Math.ceil((arr[0] + windowMs - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: message, retryAfter });
    }
    arr.push(now);
    // Bound memory: drop the oldest IP bucket if the map grows too big.
    if (hits.size > 10000) hits.delete(hits.keys().next().value);
    next();
  };
}
const HOUR = 60 * 60 * 1000;
const TOO_MANY = '投票太频繁，请稍后再试';
const stateVoteLimiter = rateLimit({ windowMs: HOUR, max: 10, message: TOO_MANY });
const cityVoteLimiter = rateLimit({ windowMs: HOUR, max: 60, message: TOO_MANY });
const verifyLimiter = rateLimit({ windowMs: HOUR, max: 30, message: TOO_MANY });
const authStartLimiter = rateLimit({ windowMs: HOUR, max: 20, message: TOO_MANY });
const ballotLookupLimiter = rateLimit({ windowMs: HOUR, max: 60, message: TOO_MANY });

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(json)$/.test(filePath)) res.set('Cache-Control', 'public, max-age=86400');
    else if (/\.html$/.test(filePath)) res.set('Cache-Control', 'no-cache');
  },
}));

app.get('/health', (req, res) => res.json({ ok: true, db: dbKind }));

app.get('/api/auth-config', (req, res) => {
  res.json({
    facebookAppId: FACEBOOK_APP_ID,
    facebookReady: true,
    googleClientId: GOOGLE_CLIENT_ID,
    googleReady: !!GOOGLE_CLIENT_ID,
    tiktokReady: !!(TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET),
  });
});

app.post('/api/verify-facebook', verifyLimiter, async (req, res) => {
  try {
    const me = await verifyFacebookToken(req.body && req.body.accessToken);
    res.json({ id: me.id, name: me.name });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Facebook 验证失败' });
  }
});

app.post('/api/verify-google', verifyLimiter, async (req, res) => {
  try {
    const me = await verifyGoogleToken(req.body && req.body.idToken);
    res.json({ id: me.id, name: me.name });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Google 验证失败' });
  }
});

// TikTok Login Kit: redirect flow (TikTok has no JS SDK login like Facebook).
app.get('/auth/tiktok/start', authStartLimiter, (req, res) => {
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) {
    return res.status(500).send('服务器未配置 TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET，无法接 TikTok 登录');
  }
  const state = crypto.randomBytes(16).toString('hex');
  tiktokStates.set(state, { createdAt: Date.now() });
  const params = new URLSearchParams({
    client_key: TIKTOK_CLIENT_KEY,
    scope: 'user.info.basic',
    response_type: 'code',
    redirect_uri: tiktokRedirectUri(req),
    state,
  });
  res.redirect(`https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`);
});

app.get('/auth/tiktok/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  const fail = (message) => res.redirect(`/?tiktok_error=${encodeURIComponent(message)}`);
  if (error) return fail('TikTok 登录被拒绝：' + (error_description || error));
  if (!code || !state) return fail('TikTok 没有发回授权码');
  const saved = tiktokStates.get(state);
  tiktokStates.delete(state);
  if (!saved || Date.now() - saved.createdAt > TIKTOK_STATE_TTL_MS) return fail('TikTok 登录已超时，请重新登录');
  try {
    const me = await exchangeTikTokCode(req, code);
    const sessionId = crypto.randomBytes(16).toString('hex');
    tiktokSessions.set(sessionId, { openId: me.openId, displayName: me.displayName, createdAt: Date.now() });
    res.redirect(`/?tiktok_session=${sessionId}&platform=tiktok`);
  } catch (e) {
    fail(e.message || 'TikTok 登录失败');
  }
});

app.post('/api/verify-tiktok', verifyLimiter, async (req, res) => {
  try {
    const s = verifyTikTokSession(req.body && (req.body.sessionId || req.body.tiktokSessionId));
    res.json({ id: s.openId, name: s.displayName });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'TikTok 验证失败' });
  }
});

app.post('/api/vote', stateVoteLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const platform = String(b.platform || '').toLowerCase();
    if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: '平台无效' });
    // Accept three shapes (all mean the same ballots):
    //   single: { state, choice }
    //   pair:   { votes: [{ state, choice }, ...] }
    //   pair:   { safeState, dangerState }
    let requested = [];
    if (Array.isArray(b.votes) && b.votes.length) {
      requested = b.votes.map((x) => ({
        stateCode: String(x.state || x.stateCode || '').toUpperCase(),
        choice: String(x.choice || '').toLowerCase(),
      }));
    } else if (b.safeState || b.dangerState) {
      if (b.safeState) requested.push({ stateCode: String(b.safeState).toUpperCase(), choice: 'safe' });
      if (b.dangerState) requested.push({ stateCode: String(b.dangerState).toUpperCase(), choice: 'danger' });
    } else {
      requested = [{
        stateCode: String(b.state || b.stateCode || '').toUpperCase(),
        choice: String(b.choice || '').toLowerCase(),
      }];
    }
    for (const r of requested) {
      if (!STATE_BY_CODE[r.stateCode]) return res.status(400).json({ error: '州无效' });
      if (r.choice !== 'safe' && r.choice !== 'danger') return res.status(400).json({ error: '请选择 最安全 或 最危险' });
    }
    if (new Set(requested.map((r) => r.choice)).size !== requested.length) {
      return res.status(400).json({ error: '同一类票一次只能投一个州' });
    }
    const safeReq = requested.find((r) => r.choice === 'safe');
    const dangerReq = requested.find((r) => r.choice === 'danger');
    if (safeReq && dangerReq && safeReq.stateCode === dangerReq.stateCode) {
      return res.status(400).json({ error: 'same_state', message: '同一个州不能同时是最安全又是最危险，请换一个州' });
    }

    let accountKey, displayName, verified;
    if (platform === 'facebook') {
      // Facebook votes REQUIRE a token; a typed name is never accepted.
      const me = await verifyFacebookToken(b.accessToken);
      accountKey = `fb:${me.id}`;
      displayName = me.name;
      verified = true;
    } else if (platform === 'youtube') {
      // YouTube votes REQUIRE a Google ID token; a typed name is never accepted.
      // YouTube accounts are Google accounts, so Google Sign-In is the login.
      const me = await verifyGoogleToken(b.idToken);
      accountKey = `google:${me.id}`;
      displayName = me.name;
      verified = true;
    } else if (platform === 'tiktok' && (b.sessionId || b.tiktokSessionId)) {
      // TikTok votes with a Login Kit session are keyed by open_id.
      const s = verifyTikTokSession(b.sessionId || b.tiktokSessionId);
      accountKey = `tiktok:${s.openId}`;
      displayName = s.displayName;
      verified = true;
    } else if (platform === 'tiktok') {
      // TikTok votes REQUIRE a Login Kit session; a typed name is never
      // accepted (see resolveAccount). The UI already blocks this, but the
      // backend used to accept it, so anyone could invent TikTok names and
      // pollute the public totals — that hole is now closed.
      return res.status(401).json({ error: '请先用 TikTok 登录再投票' });
    } else {
      return res.status(403).json({ error: '该平台暂未开放投票' });
    }

    const result = await dbInsertVotes(requested.map((r) => ({
      platform, accountKey, stateCode: r.stateCode, stateName: STATE_BY_CODE[r.stateCode].name,
      choice: r.choice, verified, displayName,
    })));
    const ballots = await dbGetBallots(platform, accountKey);
    if (result.sameState.length && !result.inserted.length) {
      return res.status(400).json({ error: 'same_state', message: '同一个州不能同时是最安全又是最危险，请换一个州', ballots, ballot: result.sameState[0] });
    }
    if (!result.inserted.length && result.already.length) {
      return res.status(409).json({ error: 'already_voted', message: '该账号这一类已经投过，不能更改', ballots, ballot: result.already[0] });
    }
    res.set('Cache-Control', 'no-store');
    clearResultsCache();
    res.json({ ok: true, ballots, ballot: result.inserted[0] || result.already[0] || null, inserted: result.inserted, alreadyVoted: result.already });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '投票失败' });
  }
});

app.post('/api/my-ballot', ballotLookupLimiter, async (req, res) => {
  try {
    const q = req.body || {};
    const platform = String(q.platform || '').toLowerCase();
    if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: '平台无效' });
    let accountKey;
    if (platform === 'facebook') {
      const me = await verifyFacebookToken(q.accessToken);
      accountKey = `fb:${me.id}`;
    } else if (platform === 'youtube') {
      const me = await verifyGoogleToken(q.idToken);
      accountKey = `google:${me.id}`;
    } else if (platform === 'tiktok' && (q.sessionId || q.tiktokSessionId)) {
      const s = verifyTikTokSession(q.sessionId || q.tiktokSessionId);
      accountKey = `tiktok:${s.openId}`;
    } else if (platform === 'tiktok') {
      return res.status(401).json({ error: '请先用 TikTok 登录再投票' });
    } else {
      return res.status(403).json({ error: '该平台暂未开放投票' });
    }
    const ballots = await dbGetBallots(platform, accountKey);
    res.json({ ballots, ballot: ballots[0] || null });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '查询失败' });
  }
});

// ------------------------------------------------------- city voting APIs
app.get('/api/city-results', async (req, res) => {
  const stateCode = String(req.query.state || req.query.stateCode || '').toUpperCase();
  const view = String(req.query.view || 'all').toLowerCase();
  if (!STATE_BY_CODE[stateCode]) return res.status(400).json({ error: '州无效' });
  if (view !== 'all' && !PLATFORMS.includes(view)) return res.status(400).json({ error: 'view 无效' });
  res.set('Cache-Control', 'public, max-age=30');
  res.json(await cachedCityResults(stateCode, view));
});

app.post('/api/city-vote', cityVoteLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const platform = String(b.platform || '').toLowerCase();
    if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: '平台无效' });
    const stateCode = String(b.state || b.stateCode || '').toUpperCase();
    if (!STATE_BY_CODE[stateCode]) return res.status(400).json({ error: '州无效' });
    // Accept: { votes: [{ city, choice }, ...] } or { safeCity, dangerCity }
    // or a single { city, choice }.
    let requested = [];
    if (Array.isArray(b.votes) && b.votes.length) {
      requested = b.votes.map((x) => ({
        city: String(x.city || '').trim(),
        choice: String(x.choice || '').toLowerCase(),
      }));
    } else if (b.safeCity || b.dangerCity) {
      if (b.safeCity) requested.push({ city: String(b.safeCity).trim(), choice: 'safe' });
      if (b.dangerCity) requested.push({ city: String(b.dangerCity).trim(), choice: 'danger' });
    } else {
      requested = [{ city: String(b.city || '').trim(), choice: String(b.choice || '').toLowerCase() }];
    }
    // Canonicalise each city against the dataset for this state: a vote
    // can only name a real place in the state, spelled exactly as listed.
    for (const r of requested) {
      if (r.choice !== 'safe' && r.choice !== 'danger') return res.status(400).json({ error: '请选择 最安全 或 最危险' });
      const canon = canonicalCity(stateCode, r.city);
      if (!canon) return res.status(400).json({ error: '城市无效', message: `城市不在${STATE_BY_CODE[stateCode].name}的名单里，请从列表或搜索结果里选` });
      r.city = canon;
    }
    if (new Set(requested.map((r) => r.choice)).size !== requested.length) {
      return res.status(400).json({ error: '同一类票一次只能投一个城市' });
    }
    const safeReq = requested.find((r) => r.choice === 'safe');
    const dangerReq = requested.find((r) => r.choice === 'danger');
    if (safeReq && dangerReq && safeReq.city === dangerReq.city) {
      return res.status(400).json({ error: 'same_city', message: '同一个城市不能同时是最安全又是最危险，请换一个城市' });
    }
    const me = await resolveAccount(platform, b);
    const result = await dbInsertCityVotes(requested.map((r) => ({
      platform, accountKey: me.accountKey, stateCode, city: r.city,
      choice: r.choice, verified: me.verified, displayName: me.displayName,
    })));
    const ballots = await dbGetAllCityBallots(platform, me.accountKey);
    if (result.stateLocked.length && !result.inserted.length) {
      const locked = result.stateLocked[0];
      return res.status(400).json({ error: 'city_state_locked', message: `该账号已在${STATE_BY_CODE[locked.stateCode].name}投过城市票，城市票只能选一个州`, stateCode: locked.stateCode, ballots, ballot: locked });
    }
    if (result.sameCity.length && !result.inserted.length) {
      return res.status(400).json({ error: 'same_city', message: '同一个城市不能同时是最安全又是最危险，请换一个城市', ballots, ballot: result.sameCity[0] });
    }
    if (!result.inserted.length && result.already.length) {
      return res.status(409).json({ error: 'already_voted', message: '该账号这一类已经投过，不能更改', ballots, ballot: result.already[0] });
    }
    res.set('Cache-Control', 'no-store');
    clearResultsCache();
    res.json({ ok: true, ballots, ballot: result.inserted[0] || result.already[0] || null, inserted: result.inserted, alreadyVoted: result.already });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '投票失败' });
  }
});

app.post('/api/my-city-ballot', ballotLookupLimiter, async (req, res) => {
  try {
    const q = req.body || {};
    const platform = String(q.platform || '').toLowerCase();
    if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: '平台无效' });
    const stateCode = String(q.state || q.stateCode || '').toUpperCase();
    if (!STATE_BY_CODE[stateCode]) return res.status(400).json({ error: '州无效' });
    const me = await resolveAccount(platform, q);
    // Return ALL of the account's city ballots, not just this state's:
    // an account's city votes live in exactly one state, and the caller
    // needs to know which one (e.g. to show "locked to California"
    // when the user opens another state's city view).
    const ballots = await dbGetAllCityBallots(platform, me.accountKey);
    res.json({ ballots, ballot: ballots[0] || null });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '查询失败' });
  }
});

app.get('/api/results', async (req, res) => {
  const view = String(req.query.view || 'all').toLowerCase();
  if (view !== 'all' && !PLATFORMS.includes(view)) return res.status(400).json({ error: 'view 无效' });
  res.set('Cache-Control', 'public, max-age=30');
  res.json(await cachedResults(view));
});

// Back-compat alias used by the earlier Muse build's probe flow.
app.get('/api/getresults', async (req, res) => {
  const view = String(req.query.view || 'all').toLowerCase();
  if (view !== 'all' && !PLATFORMS.includes(view)) return res.status(400).json({ error: 'view 无效' });
  res.set('Cache-Control', 'public, max-age=30');
  res.json(await cachedResults(view));
});

app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));

app.use('/api/', (req, res) => res.status(404).json({ error: '接口不存在' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

dbInit().then(() => {
  app.listen(PORT, () => console.log(`us-safety-voting-map listening on ${PORT} (db=${dbKind})`));
}).catch((e) => {
  console.error('DB init failed:', e.message);
  process.exit(1);
});
