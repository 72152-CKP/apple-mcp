/**
 * claw patch 004 — direct SQLite reads of Apple Notes' NoteStore.sqlite.
 * claw patch 005 — F2 (encrypted-title heuristic), F3 (ZSNIPPET preview),
 *                  F4 (date-range filter).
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
	creationDate: Date | null;
	encrypted: boolean;
	folderName: string | null;
	noteDataPk: number | null;
	snippet: string | null;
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
// This is documented Apple behavior (CFAbsoluteTime / NSDate reference date).
// To convert: unix_ms = (coreData_seconds * 1000) + Date.UTC(2001, 0, 1).
// Cross-check via the bridge:
//   sqlite3 NoteStore.sqlite "SELECT datetime(ZMODIFICATIONDATE1+978307200, 'unixepoch') ..."
// where 978307200 = Date.UTC(2001,0,1)/1000.
export const COREDATA_EPOCH_OFFSET_MS = Date.UTC(2001, 0, 1);

export function coreDataToDate(seconds: number | null | undefined): Date | null {
	if (seconds === null || seconds === undefined) return null;
	const ms = COREDATA_EPOCH_OFFSET_MS + seconds * 1000;
	const d = new Date(ms);
	return isFinite(d.getTime()) ? d : null;
}

/** Inverse of coreDataToDate — convert a JS Date to Core Data seconds. */
export function dateToCoreData(d: Date): number {
	return (d.getTime() - COREDATA_EPOCH_OFFSET_MS) / 1000;
}

// ---------------------------------------------------------------------------
// F2: Encrypted-title heuristic
// ---------------------------------------------------------------------------
//
// Today (macOS 15.7, Z_VERSION=1, tier 15) ZTITLE1 is cleartext for ALL
// notes including password-protected ones. This heuristic is forward-compat:
// if Apple ever encrypts titles, ZTITLE1 will likely be NULL or contain
// binary garbage for those rows. We detect that condition and substitute
// a privacy-preserving sentinel.
//
// Threshold: a string with >30% non-printable bytes is treated as encrypted.
// Justification:
//   - Legitimate titles (English, Polish, Chinese, Japanese, Arabic, emoji)
//     contain UTF-8 multi-byte sequences whose individual bytes ARE >= 0x80
//     and DON'T match printable ASCII. So we cannot use "isn't printable
//     ASCII" as the test — that would false-positive every non-Latin title.
//   - INSTEAD: we count C0 control bytes (< 0x20) excluding tab/newline/CR,
//     plus the DEL byte (0x7F). UTF-8 NEVER contains those bytes in the
//     middle of a multi-byte sequence (continuation bytes are 0x80-0xBF).
//     So C0-control density is a clean signal for "this isn't text."
//   - Empirically on our corpus (1555 notes incl Polish, English, links,
//     emoji): max C0-control density observed in any title = 0%. Even
//     RTL marks and combining accents don't hit C0.
//   - Threshold 30% gives 30× safety margin while still catching binary
//     payloads (where >70% bytes are typically C0/DEL/0xFF).
//   - Binary headers also caught: \x00 (NULL), \xff\xfe (UTF-16 LE BOM),
//     \x02\x00 (CFData/keyed-archive marker). These get a direct check.

/** Count C0-control + DEL bytes in a UTF-8 string's raw byte sequence. */
function countControlBytes(s: string): number {
	const buf = Buffer.from(s, "utf8");
	let n = 0;
	for (let i = 0; i < buf.length; i++) {
		const b = buf[i];
		// Allow tab (0x09), LF (0x0A), CR (0x0D) — these legitimately appear
		// in pasted titles. Reject everything else < 0x20, plus DEL (0x7F).
		if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) {
			n++;
		}
	}
	return n;
}

/**
 * Count Unicode replacement chars (U+FFFD). bun:sqlite returns VARCHAR
 * columns as UTF-8 strings; if the underlying bytes are NOT valid UTF-8
 * (e.g. raw ciphertext, UTF-16 with NUL padding) each invalid byte gets
 * mapped to U+FFFD. High U+FFFD density is a strong "this wasn't a text
 * column" signal.
 */
function countReplacements(s: string): number {
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		if (s.charCodeAt(i) === 0xfffd) n++;
	}
	return n;
}

/**
 * Heuristic: does this title look like ciphertext / binary garbage?
 *
 * Inputs are the raw title AND the row's `ZISPASSWORDPROTECTED` flag. We
 * intentionally do NOT trip on NULL/empty title alone — empirically (macOS
 * 15.7 corpus), 6/1555 notes have NULL ZTITLE1 with ZISPASSWORDPROTECTED=0;
 * those are legitimately-untitled notes, not encryption casualties.
 *
 * - non-string (other than null) → true (unexpected column type, fail safe).
 * - null/empty AND encryptedFlag=1 → true (Apple shipped title encryption,
 *   the cleartext is gone — assume encrypted-title).
 * - null/empty AND encryptedFlag=0 → false (genuinely untitled note).
 * - binary header bytes (\x00, \xff\xfe, \x02\x00) at start → true (always,
 *   regardless of flag — no legitimate title starts with these).
 * - >30% C0-control + DEL bytes → true.
 * - else → false.
 *
 * Density threshold: 30% of bytes being C0 control or DEL is empirically
 * derived. UTF-8 continuation bytes are 0x80-0xBF (NOT C0), so non-Latin
 * scripts (CJK, Polish diacritics, Arabic, emoji) hit 0% control density.
 * Even RTL marks and combining characters stay in the 0x0300+ range. The
 * only way to hit even 10% control density legitimately would be a title
 * containing many embedded tabs/newlines (which we already exclude).
 */
export function looksEncryptedTitle(rawTitle: unknown, encryptedFlag = false): boolean {
	if (rawTitle === null || rawTitle === undefined) {
		return encryptedFlag === true;
	}
	if (typeof rawTitle !== "string") return true;
	if (rawTitle.length === 0) return encryptedFlag === true;
	const buf = Buffer.from(rawTitle, "utf8");
	// Binary header sniff — independent of flag.
	if (buf.length >= 1 && buf[0] === 0x00) return true;
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return true;
	if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return true;
	if (buf.length >= 2 && buf[0] === 0x02 && buf[1] === 0x00) return true;
	// Density signal: combine U+FFFD replacement density (bun:sqlite maps
	// invalid UTF-8 bytes to U+FFFD) with C0-control + DEL byte density.
	// A title that is mostly valid text scores 0 on both; ciphertext or
	// UTF-16-decoded-as-UTF-8 scores high on at least one.
	const buflen = buf.length || 1;
	const slen = rawTitle.length || 1;
	const replacements = countReplacements(rawTitle);
	const controls = countControlBytes(rawTitle);
	const replDensity = replacements / slen;
	const ctrlDensity = controls / buflen;
	// Trip if either alone is high, OR their sum is high (catches the
	// UTF-16-as-UTF-8 case where each is ~25% but together they cover
	// most of the title).
	if (replDensity > 0.3) return true;
	if (ctrlDensity > 0.3) return true;
	if (replDensity + ctrlDensity > 0.4) return true;
	return false;
}

// One-time warning flag — fire console.error once per process if encrypted-
// looking titles are seen on the first listNotes() scan.
let encryptedTitleWarningFired = false;
export function _resetEncryptedTitleWarning(): void {
	encryptedTitleWarningFired = false;
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

interface RawNoteRow {
	ZIDENTIFIER: string;
	ZTITLE1: string | null;
	ZMODIFICATIONDATE1: number | null;
	ZCREATIONDATE3: number | null;
	ZISPASSWORDPROTECTED: number | null;
	ZNOTEDATA: number | null;
	ZSNIPPET: string | null;
	folderName: string | null;
}

const COMMON_SELECT = `
	SELECT
		obj.ZIDENTIFIER, obj.ZTITLE1, obj.ZMODIFICATIONDATE1, obj.ZCREATIONDATE3,
		obj.ZISPASSWORDPROTECTED, obj.ZNOTEDATA, obj.ZSNIPPET,
		folder.ZTITLE2 AS folderName
	FROM ZICCLOUDSYNCINGOBJECT obj
	LEFT JOIN ZICCLOUDSYNCINGOBJECT folder
		ON folder.Z_PK = obj.ZFOLDER
	WHERE obj.Z_ENT = ${SQLITE_NOTE_ENT}
	  AND obj.ZMARKEDFORDELETION = 0
`;

function rawToRow(r: RawNoteRow): SqliteNoteRow {
	const encryptedByFlag = !!r.ZISPASSWORDPROTECTED;
	const titleEncrypted = looksEncryptedTitle(r.ZTITLE1, encryptedByFlag);
	// F2: if title looks encrypted but the flag isn't set, we still treat the
	// row as encrypted (defense-in-depth — the row's body is also unsafe to
	// surface in that case). When the flag IS set, ZTITLE1 today is still
	// cleartext, so we keep it.
	const encrypted = encryptedByFlag || titleEncrypted;
	let title: string;
	if (titleEncrypted) {
		title = "[encrypted-title]";
	} else {
		title = r.ZTITLE1 && r.ZTITLE1.length > 0 ? r.ZTITLE1 : "Untitled Note";
	}
	return {
		zid: r.ZIDENTIFIER,
		title,
		modificationDate: coreDataToDate(r.ZMODIFICATIONDATE1),
		creationDate: coreDataToDate(r.ZCREATIONDATE3),
		encrypted,
		folderName: r.folderName ?? null,
		noteDataPk: r.ZNOTEDATA ?? null,
		snippet: r.ZSNIPPET ?? null,
	};
}

function maybeWarnEncryptedTitles(rows: SqliteNoteRow[]): void {
	if (encryptedTitleWarningFired) return;
	const n = rows.filter((r) => r.title === "[encrypted-title]").length;
	if (n > 0) {
		encryptedTitleWarningFired = true;
		console.error(
			`[notes] WARNING: found ${n} notes with encrypted-looking titles — forward-compat heuristic triggered, please report`,
		);
	}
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
	const rows = db
		.query<RawNoteRow, typeof params>(sql)
		.all(params)
		.map(rawToRow);
	maybeWarnEncryptedTitles(rows);
	return rows;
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
	// getNoteByZId is the "give me everything" path — always full content.
	return { ...meta, content: getContentForRow(db, meta) };
}

/**
 * Resolve full content for a row (decoded body). Encrypted → sentinel.
 * No noteData → empty.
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
 * F3: Resolve a body PREVIEW for a row using ZSNIPPET when possible.
 * - Encrypted → sentinel.
 * - No snippet present → fall back to a decoded ZDATA preview (full decode).
 *   This is rare on macOS 15.7 (~10% of notes have NULL snippet, typically
 *   empty/skeleton notes — for which the decoded body is also empty/short).
 *
 * Snippet semantics (empirically verified on macOS 15.7 corpus):
 * - Stored on ZICCLOUDSYNCINGOBJECT.ZSNIPPET (VARCHAR).
 * - Apple-computed plain-text preview of the BODY (NOT title); typically
 *   0-256 chars, mean ~30 chars.
 * - Encrypted-note rows have empty (length 0) snippets, so the encrypted-
 *   sentinel path above takes over before we read snippet.
 */
export function getPreviewForRow(db: Database, row: SqliteNoteRow): string {
	if (row.encrypted) return "[password-protected]";
	if (row.snippet !== null && row.snippet.length > 0) return row.snippet;
	// Fall back to decoded body for empty/skeleton notes — these are short
	// anyway, so the decode cost is negligible.
	return getContentForRow(db, row);
}

/**
 * Body-search fallback: walk note bodies looking for `needle` (NOCASE).
 * Bounded by `limit` matches AND `maxScan` blobs inspected. Returns
 * matches in modification-date-desc order (the order we scan in).
 *
 * F3 optimisation: try ZSNIPPET first (no protobuf decode required, no
 * zlib inflate). If the snippet contains the needle we have a definitive
 * match. If it doesn't, we MUST still decode ZDATA — snippets only cover
 * the first ~150-256 chars of the body, so a miss in the snippet is NOT
 * a definitive miss in the body. The fallback decode path preserves the
 * pre-F3 semantics for body-search misses.
 *
 * `preview` option:
 * - "snippet" (default): returned matches have `.content = snippet` (fast).
 * - "full": returned matches have `.content = decoded body` (slower).
 */
export function searchBodies(
	db: Database,
	needle: string,
	opts: {
		limit?: number;
		maxScan?: number;
		folder?: string;
		preview?: "snippet" | "full";
	} = {},
): SqliteNote[] {
	const limit = opts.limit ?? 50;
	const maxScan = opts.maxScan ?? 500;
	const preview = opts.preview ?? "snippet";
	const lowerNeedle = needle.toLowerCase();
	const rows = listNotes(db, { folder: opts.folder, limit: maxScan });
	const out: SqliteNote[] = [];
	for (const row of rows) {
		if (out.length >= limit) break;
		if (row.encrypted) continue;
		// Pass 1: cheap snippet check. ~5-10ms total for 500 rows on the
		// current corpus, no zlib/protobuf cost.
		if (row.snippet && row.snippet.toLowerCase().includes(lowerNeedle)) {
			const content = preview === "snippet" ? row.snippet : getContentForRow(db, row);
			out.push({ ...row, content });
			continue;
		}
		// Pass 2: snippet missed (or NULL). Decode body to be sure.
		// This preserves pre-F3 correctness for matches outside the snippet
		// window. Empirically: of body-only matches that don't hit title,
		// many DO live in the snippet (first ~150 chars), but we cannot
		// rely on it — must decode.
		const decoded = getContentForRow(db, row);
		if (decoded && decoded.toLowerCase().includes(lowerNeedle)) {
			out.push({ ...row, content: preview === "snippet" ? (row.snippet ?? decoded.slice(0, 256)) : decoded });
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// F4: Date-range filter
// ---------------------------------------------------------------------------

export type DateField = "creation" | "modification";

/**
 * Return notes within an inclusive date range.
 *
 * - `dateField` selects which Core Data column to filter on. Default:
 *   "modification" (ZMODIFICATIONDATE1). "creation" → ZCREATIONDATE3.
 * - `startDate` / `endDate` are JS `Date` objects in any timezone; we
 *   convert to Core Data seconds (seconds since 2001-01-01 UTC) for the
 *   SQL comparison, which is timezone-agnostic.
 * - Bounds are INCLUSIVE on both ends. SQL `BETWEEN` is inclusive.
 * - Both omitted → matches everything (same as legacy noop behavior).
 * - Only startDate → `>= startDate`.
 * - Only endDate → `<= endDate`.
 * - ORDER BY the chosen date column DESC, LIMIT MAX_NOTES (or opts.limit).
 *
 * Returns SqliteNoteRow (no content). Caller can hydrate via
 * `getContentForRow` or `getPreviewForRow`.
 */
export function getNotesByDateRange(
	db: Database,
	opts: {
		startDate?: Date;
		endDate?: Date;
		dateField?: DateField;
		folder?: string;
		limit?: number;
	} = {},
): SqliteNoteRow[] {
	const dateField: DateField = opts.dateField ?? "modification";
	const col = dateField === "creation" ? "ZCREATIONDATE3" : "ZMODIFICATIONDATE1";

	const params: Record<string, string | number> = {};
	let sql = COMMON_SELECT;
	if (opts.startDate && opts.endDate) {
		sql += ` AND obj.${col} BETWEEN $start AND $end`;
		params.$start = dateToCoreData(opts.startDate);
		params.$end = dateToCoreData(opts.endDate);
	} else if (opts.startDate) {
		sql += ` AND obj.${col} >= $start`;
		params.$start = dateToCoreData(opts.startDate);
	} else if (opts.endDate) {
		sql += ` AND obj.${col} <= $end`;
		params.$end = dateToCoreData(opts.endDate);
	}
	if (opts.folder) {
		sql += " AND folder.ZTITLE2 = $folder";
		params.$folder = opts.folder;
	}
	sql += ` ORDER BY obj.${col} DESC`;
	if (opts.limit && opts.limit > 0) {
		sql += ` LIMIT ${Math.floor(opts.limit)}`;
	}
	const rows = db
		.query<RawNoteRow, typeof params>(sql)
		.all(params)
		.map(rawToRow);
	maybeWarnEncryptedTitles(rows);
	return rows;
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
