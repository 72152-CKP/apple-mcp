/**
 * claw patch 004 — direct SQLite reads of Apple Notes' NoteStore.sqlite.
 *
 * Why: under sustained agent load the Notes.app AppleEvent listener wedges
 * (see TROUBLESHOOTING.md K-notes-wedge). All read paths route through this
 * module so the AppleScript bridge is never driven by repeated reads.
 *
 * Reference protobuf schema (threeplanetssoftware/apple_cloud_notes_parser
 * and Yogesh Khatri swiftforensics.com 2018):
 *   NoteStoreProto { Document document = 2 (LEN); ... }
 *   Document { int32 version = 2 (VARINT); AttributedString note = 3 (LEN); }
 *   AttributedString { string string = 2 (LEN); repeated AttributeRun attribute_run = 5 (LEN); }
 *
 * Writes (createNote) stay on AppleScript by design — they're low-frequency
 * and a single IPC tolerates the bridge fine.
 */

import { Database } from "bun:sqlite";
import { gunzipSync } from "zlib";
import { existsSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export const NOTESTORE_PATH = join(
	homedir(),
	"Library",
	"Group Containers",
	"group.com.apple.notes",
	"NoteStore.sqlite",
);

export const SQLITE_NOTE_ENT = 11; // ICNote, per Z_PRIMARYKEY (stable since iOS 9)

// Core Data internal version. Z_VERSION=1 covers every macOS Notes release
// we have evidence for from El Capitan onward; if Apple ever bumps the
// Core Data store version this will trip and we fall back to AppleScript.
export const KNOWN_Z_VERSIONS = new Set([1]);

// ZMINIMUMSUPPORTEDNOTESVERSION advertises the Notes feature-set tier. The
// agent corpus (macOS 15.7) shows tier 15. We accept the documented range.
// Drift outside this triggers the fallback warning. Refs: threeplanetssoftware
// schema notes — tiers 1-3 = legacy, 6+ = modern protobuf body, 10+ = pinned
// notes, 12+ = collaboration, 14+ = activity feed. Anything ≥6 should decode
// with our schema; we accept ≤20 to leave headroom.
export const KNOWN_MIN_NOTES_VERSION_RANGE: [number, number] = [6, 20];

export interface SqliteNoteRow {
	zid: string;
	title: string;
	modificationDate: Date | null;
	encrypted: boolean;
	folderName: string | null;
	noteDataPk: number | null;
}

export interface SqliteNote extends SqliteNoteRow {
	content: string;
}

export interface SchemaProbeResult {
	ok: boolean;
	zVersion: number | null;
	maxMinNotesVersion: number | null;
	reason?: string;
}

// ---------------------------------------------------------------------------
// DB handle
// ---------------------------------------------------------------------------

/**
 * Open the NoteStore read-only. We use bun:sqlite's `readonly: true` flag
 * (the supported semantic; bun:sqlite does NOT honor a URI-string `?mode=ro`
 * the way sqlite3 native does — verified empirically in bun 1.3.x). This
 * opens with SQLITE_OPEN_READONLY which:
 *   - Cannot acquire write locks → safe to use concurrently with Notes.app.
 *   - Still consults the WAL if present, so recently-committed writes ARE
 *     visible (verified by writing a note via AppleScript and re-querying).
 *
 * `immutable=1` in the URI would skip the WAL entirely (good for forensics,
 * bad for us — we want fresh writes visible to subsequent reads), so we
 * deliberately do NOT pass it. The trade-off is that bun:sqlite holds a
 * shared read lock for the lifetime of the handle; that's fine for our
 * short-lived per-call handles.
 *
 * Caller owns the returned handle and MUST call `.close()` when done.
 */
export function openDb(path: string = NOTESTORE_PATH): Database {
	if (!existsSync(path)) {
		throw new Error(`NoteStore not found at ${path}`);
	}
	return new Database(path, { readonly: true });
}

// ---------------------------------------------------------------------------
// Schema probe
// ---------------------------------------------------------------------------

/**
 * Probe schema fingerprint. Returns {ok: true} if version markers fall in
 * our known-good range; {ok: false, reason} otherwise. Callers should fall
 * back to the AppleScript path on `ok: false`.
 */
export function probeSchema(path: string = NOTESTORE_PATH): SchemaProbeResult {
	let db: Database | null = null;
	try {
		db = openDb(path);
		const zVerRow = db
			.query<{ Z_VERSION: number }, []>("SELECT Z_VERSION FROM Z_METADATA LIMIT 1")
			.get();
		const zVersion = zVerRow?.Z_VERSION ?? null;

		const minVerRow = db
			.query<{ mx: number | null }, []>(
				"SELECT MAX(ZMINIMUMSUPPORTEDNOTESVERSION) AS mx FROM ZICCLOUDSYNCINGOBJECT",
			)
			.get();
		const maxMinNotesVersion = minVerRow?.mx ?? null;

		if (zVersion === null || !KNOWN_Z_VERSIONS.has(zVersion)) {
			return {
				ok: false,
				zVersion,
				maxMinNotesVersion,
				reason: `Z_METADATA.Z_VERSION=${zVersion} not in known set {${[...KNOWN_Z_VERSIONS].join(",")}}`,
			};
		}
		if (
			maxMinNotesVersion !== null &&
			(maxMinNotesVersion < KNOWN_MIN_NOTES_VERSION_RANGE[0] ||
				maxMinNotesVersion > KNOWN_MIN_NOTES_VERSION_RANGE[1])
		) {
			return {
				ok: false,
				zVersion,
				maxMinNotesVersion,
				reason: `ZMINIMUMSUPPORTEDNOTESVERSION max=${maxMinNotesVersion} outside known range [${KNOWN_MIN_NOTES_VERSION_RANGE.join(",")}]`,
			};
		}
		return { ok: true, zVersion, maxMinNotesVersion };
	} catch (e) {
		return {
			ok: false,
			zVersion: null,
			maxMinNotesVersion: null,
			reason: `probe failed: ${e instanceof Error ? e.message : String(e)}`,
		};
	} finally {
		if (db) {
			try {
				db.close();
			} catch {
				/* noop */
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Protobuf decoder (minimal, only what we need)
// ---------------------------------------------------------------------------

function readVarint(buf: Uint8Array, p: number): [bigint, number] {
	let v = 0n;
	let s = 0n;
	let b: number;
	while (true) {
		if (p >= buf.length) throw new Error("varint past end of buffer");
		b = buf[p++];
		v |= BigInt(b & 0x7f) << s;
		if ((b & 0x80) === 0) break;
		s += 7n;
		if (s > 70n) throw new Error("varint overflow");
	}
	return [v, p];
}

function readField(buf: Uint8Array, p: number): [number, number, number] {
	const [tag, np] = readVarint(buf, p);
	return [Number(tag >> 3n), Number(tag & 7n), np];
}

function skipField(buf: Uint8Array, wire: number, p: number): number {
	if (wire === 0) {
		const [, np] = readVarint(buf, p);
		return np;
	}
	if (wire === 2) {
		const [len, np] = readVarint(buf, p);
		return np + Number(len);
	}
	if (wire === 1) return p + 8;
	if (wire === 5) return p + 4;
	throw new Error(`unsupported wire type ${wire}`);
}

/**
 * Decode the gzipped ZICNOTEDATA.ZDATA blob to plain text.
 * Returns null if the blob's protobuf shape doesn't match the documented
 * schema (e.g. AttributedString.string field is absent — happens for
 * empty/skeleton notes; treat as empty body).
 */
export function decodeZData(blob: Uint8Array | Buffer): string | null {
	let inflated: Buffer;
	try {
		inflated = gunzipSync(blob);
	} catch {
		return null;
	}
	const buf = new Uint8Array(inflated);

	// Walk: top.field2 (Document) -> doc.field3 (AttributedString) -> attr.field2 (string)
	let p = 0;
	while (p < buf.length) {
		const [fn, w, np] = readField(buf, p);
		if (fn === 2 && w === 2) {
			const [len, np2] = readVarint(buf, np);
			const docEnd = np2 + Number(len);
			let q = np2;
			while (q < docEnd) {
				const [fn2, w2, nq] = readField(buf, q);
				if (fn2 === 3 && w2 === 2) {
					const [len2, nq2] = readVarint(buf, nq);
					const attrEnd = nq2 + Number(len2);
					let r = nq2;
					while (r < attrEnd) {
						const [fn3, w3, nr] = readField(buf, r);
						if (fn3 === 2 && w3 === 2) {
							const [len3, nr2] = readVarint(buf, nr);
							return Buffer.from(buf.slice(nr2, nr2 + Number(len3))).toString("utf8");
						}
						r = skipField(buf, w3, nr);
					}
					q = attrEnd;
				} else {
					q = skipField(buf, w2, nq);
				}
			}
			p = docEnd;
		} else {
			p = skipField(buf, w, np);
		}
	}
	return null; // schema didn't yield a string — treat as empty
}

// ---------------------------------------------------------------------------
// Core Data timestamp conversion
// ---------------------------------------------------------------------------

// Apple Core Data stores REAL timestamps as seconds since 2001-01-01 UTC.
const COREDATA_EPOCH_OFFSET_MS = Date.UTC(2001, 0, 1);

function coreDataToDate(seconds: number | null | undefined): Date | null {
	if (seconds === null || seconds === undefined) return null;
	const ms = COREDATA_EPOCH_OFFSET_MS + seconds * 1000;
	const d = new Date(ms);
	return isFinite(d.getTime()) ? d : null;
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

interface RawNoteRow {
	ZIDENTIFIER: string;
	ZTITLE1: string | null;
	ZMODIFICATIONDATE1: number | null;
	ZISPASSWORDPROTECTED: number | null;
	ZNOTEDATA: number | null;
	folderName: string | null;
}

const COMMON_SELECT = `
	SELECT
		obj.ZIDENTIFIER, obj.ZTITLE1, obj.ZMODIFICATIONDATE1,
		obj.ZISPASSWORDPROTECTED, obj.ZNOTEDATA,
		folder.ZTITLE2 AS folderName
	FROM ZICCLOUDSYNCINGOBJECT obj
	LEFT JOIN ZICCLOUDSYNCINGOBJECT folder
		ON folder.Z_PK = obj.ZFOLDER
	WHERE obj.Z_ENT = ${SQLITE_NOTE_ENT}
	  AND obj.ZMARKEDFORDELETION = 0
`;

function rawToRow(r: RawNoteRow): SqliteNoteRow {
	return {
		zid: r.ZIDENTIFIER,
		title: r.ZTITLE1 ?? "Untitled Note",
		modificationDate: coreDataToDate(r.ZMODIFICATIONDATE1),
		encrypted: !!r.ZISPASSWORDPROTECTED,
		folderName: r.folderName ?? null,
		noteDataPk: r.ZNOTEDATA ?? null,
	};
}

/**
 * List notes with optional title-substring filter (NOCASE).
 * Trash filtered out. Encrypted notes ARE included (caller decides how to
 * surface them). Ordered by modification date desc.
 */
export function listNotes(
	db: Database,
	opts: { titleLike?: string; folder?: string; limit?: number } = {},
): SqliteNoteRow[] {
	const params: Record<string, string | number> = {};
	let sql = COMMON_SELECT;
	if (opts.titleLike) {
		sql += " AND obj.ZTITLE1 LIKE $titleLike COLLATE NOCASE";
		params.$titleLike = `%${opts.titleLike}%`;
	}
	if (opts.folder) {
		sql += " AND folder.ZTITLE2 = $folder";
		params.$folder = opts.folder;
	}
	sql += " ORDER BY obj.ZMODIFICATIONDATE1 DESC";
	if (opts.limit && opts.limit > 0) {
		sql += ` LIMIT ${Math.floor(opts.limit)}`;
	}
	return db
		.query<RawNoteRow, typeof params>(sql)
		.all(params)
		.map(rawToRow);
}

/**
 * Fetch a single note's body by ZIDENTIFIER. Returns null if missing or
 * if the note is encrypted (caller checks `.encrypted` first).
 */
export function getNoteByZId(db: Database, zid: string): SqliteNote | null {
	const sql = COMMON_SELECT + " AND obj.ZIDENTIFIER = $zid LIMIT 1";
	const row = db
		.query<RawNoteRow, { $zid: string }>(sql)
		.get({ $zid: zid });
	if (!row) return null;
	const meta = rawToRow(row);
	return { ...meta, content: getContentForRow(db, meta) };
}

/**
 * Resolve content for a row. Encrypted → sentinel. No noteData → empty.
 */
export function getContentForRow(db: Database, row: SqliteNoteRow): string {
	if (row.encrypted) return "[password-protected]";
	if (row.noteDataPk === null) return "";
	const blob = db
		.query<{ ZDATA: Buffer | null }, { $pk: number }>(
			"SELECT ZDATA FROM ZICNOTEDATA WHERE Z_PK = $pk LIMIT 1",
		)
		.get({ $pk: row.noteDataPk });
	if (!blob?.ZDATA) return "";
	return decodeZData(blob.ZDATA) ?? "";
}

/**
 * Body-search fallback: walk note bodies looking for `needle` (NOCASE).
 * Bounded by `limit` matches AND `maxScan` blobs inspected. Returns
 * matches in modification-date-desc order (the order we scan in).
 */
export function searchBodies(
	db: Database,
	needle: string,
	opts: { limit?: number; maxScan?: number; folder?: string } = {},
): SqliteNote[] {
	const limit = opts.limit ?? 50;
	const maxScan = opts.maxScan ?? 500;
	const lowerNeedle = needle.toLowerCase();
	const rows = listNotes(db, { folder: opts.folder, limit: maxScan });
	const out: SqliteNote[] = [];
	for (const row of rows) {
		if (out.length >= limit) break;
		if (row.encrypted) continue;
		const content = getContentForRow(db, row);
		if (content && content.toLowerCase().includes(lowerNeedle)) {
			out.push({ ...row, content });
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// WAL freshness probe (informational only — never blocks reads)
// ---------------------------------------------------------------------------

/**
 * Returns a one-line warning string if the WAL is significantly newer than
 * the main DB file (indicating uncommitted writes the reader will see only
 * once Notes.app checkpoints). Returns null if no staleness concern.
 *
 * Note: with `readonly: true` (no immutable), bun:sqlite DOES read the WAL,
 * so this is informational. We keep it for diagnostics in case behavior
 * changes between bun versions.
 */
export function walStalenessNote(path: string = NOTESTORE_PATH): string | null {
	try {
		const main = statSync(path);
		const wal = statSync(path + "-wal");
		const delta = (wal.mtimeMs - main.mtimeMs) / 1000;
		if (delta > 30) {
			return `WAL newer than main by ${delta.toFixed(1)}s; very recent writes may lag until checkpoint`;
		}
		return null;
	} catch {
		return null;
	}
}
