import { runAppleScript } from "run-applescript";
import * as sqlite from "./notes-sqlite";

// Configuration
const CONFIG = {
	// Maximum notes to process (to avoid performance issues)
	MAX_NOTES: 50,
	// Maximum content length for previews
	MAX_CONTENT_PREVIEW: 200,
	// Timeout for operations
	TIMEOUT_MS: 8000,
};

type Note = {
	name: string;
	content: string;
	creationDate?: Date;
	modificationDate?: Date;
	encrypted?: boolean;
};

type CreateNoteResult = {
	success: boolean;
	note?: Note;
	message?: string;
	folderName?: string;
	usedDefaultFolder?: boolean;
};

// ---------------------------------------------------------------------------
// claw patch 004: SQLite-backed read path
//
// The AppleScript bridge wedges under sustained read load (see
// TROUBLESHOOTING.md K-notes-wedge). All read paths route through
// utils/notes-sqlite.ts; writes (createNote) stay on AppleScript because
// they're low-frequency and single-IPC.
//
// On module load we probe the SQLite schema fingerprint. If we don't
// recognize it (future macOS Notes schema bump), we set `useSqlite=false`
// and fall back to the legacy AppleScript reads. The fallback is a clean
// swap, not interleaved.
// ---------------------------------------------------------------------------

let useSqlite = false;
let probeLogged = false;

function ensureProbed(): void {
	if (probeLogged) return;
	probeLogged = true;
	try {
		const probe = sqlite.probeSchema();
		if (probe.ok) {
			useSqlite = true;
			console.error(
				`[notes] SQLite read path enabled (Z_VERSION=${probe.zVersion}, max ZMINIMUMSUPPORTEDNOTESVERSION=${probe.maxMinNotesVersion})`,
			);
			const walWarn = sqlite.walStalenessNote();
			if (walWarn) console.error(`[notes] ${walWarn}`);
		} else {
			useSqlite = false;
			console.error(
				`[notes] SQLite schema-version probe FAILED — falling back to AppleScript reads. ${probe.reason}`,
			);
		}
	} catch (e) {
		useSqlite = false;
		console.error(
			`[notes] SQLite probe threw — falling back to AppleScript. ${e instanceof Error ? e.message : String(e)}`,
		);
	}
}

/**
 * Optional override (used by the schema-drift fallback verification test).
 * If a path is provided, the SQLite layer is re-probed against that file.
 */
export function _setSqliteOverridePath(path: string | null): void {
	probeLogged = false;
	if (path === null) {
		ensureProbed();
		return;
	}
	probeLogged = true;
	try {
		const probe = sqlite.probeSchema(path);
		useSqlite = probe.ok;
		console.error(
			`[notes][override path=${path}] probe ok=${probe.ok} reason=${probe.reason ?? "ok"}`,
		);
	} catch (e) {
		useSqlite = false;
		console.error(`[notes][override path=${path}] probe threw: ${e}`);
	}
}

function truncatePreview(content: string): string {
	if (content.length <= CONFIG.MAX_CONTENT_PREVIEW) return content;
	return content.substring(0, CONFIG.MAX_CONTENT_PREVIEW) + "...";
}

function rowToNote(row: sqlite.SqliteNoteRow, content: string): Note {
	const note: Note = {
		name: row.title || "Untitled Note",
		content: truncatePreview(content),
		creationDate: row.creationDate ?? undefined,
		modificationDate: row.modificationDate ?? undefined,
	};
	if (row.encrypted) note.encrypted = true;
	return note;
}

/**
 * Check if Notes app is accessible (AppleScript only; used by createNote).
 */
async function checkNotesAccess(): Promise<boolean> {
	try {
		const script = `
tell application "Notes"
    return name
end tell`;

		await runAppleScript(script);
		return true;
	} catch (error) {
		console.error(
			`Cannot access Notes app: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/**
 * Request Notes app access and provide instructions if not available
 */
async function requestNotesAccess(): Promise<{ hasAccess: boolean; message: string }> {
	try {
		const hasAccess = await checkNotesAccess();
		if (hasAccess) {
			return {
				hasAccess: true,
				message: "Notes access is already granted.",
			};
		}
		return {
			hasAccess: false,
			message:
				"Notes access is required but not granted. Please:\n1. Open System Settings > Privacy & Security > Automation\n2. Find your terminal/app in the list and enable 'Notes'\n3. Restart your terminal and try again\n4. If the option is not available, run this command again to trigger the permission dialog",
		};
	} catch (error) {
		return {
			hasAccess: false,
			message: `Error checking Notes access: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

// ---------------------------------------------------------------------------
// AppleScript fallback implementations (kept verbatim from the D1+D2 patched
// version — only invoked if useSqlite=false).
// ---------------------------------------------------------------------------

async function getAllNotesAS(): Promise<Note[]> {
	try {
		const accessResult = await requestNotesAccess();
		if (!accessResult.hasAccess) throw new Error(accessResult.message);

		const script = `
tell application "Notes"
    set notesList to {}
    set noteCount to 0
    set allNotes to notes
    repeat with i from 1 to (count of allNotes)
        if noteCount >= ${CONFIG.MAX_NOTES} then exit repeat
        try
            set currentNote to item i of allNotes
            set noteName to name of currentNote
            set noteContent to plaintext of currentNote
            if (length of noteContent) > ${CONFIG.MAX_CONTENT_PREVIEW} then
                set noteContent to (characters 1 thru ${CONFIG.MAX_CONTENT_PREVIEW} of noteContent) as string
                set noteContent to noteContent & "..."
            end if
            set noteInfo to {name:noteName, content:noteContent}
            set notesList to notesList & {noteInfo}
            set noteCount to noteCount + 1
        on error
        end try
    end repeat
    return notesList
end tell`;

		const result = (await runAppleScript(script)) as any;
		const resultArray = Array.isArray(result) ? result : result ? [result] : [];
		return resultArray.map((noteData: any) => ({
			name: noteData.name || "Untitled Note",
			content: noteData.content || "",
		}));
	} catch (error) {
		console.error(
			`Error getting all notes (AppleScript fallback): ${error instanceof Error ? error.message : String(error)}`,
		);
		return [];
	}
}

async function findNoteAS(searchText: string): Promise<Note[]> {
	try {
		const accessResult = await requestNotesAccess();
		if (!accessResult.hasAccess) throw new Error(accessResult.message);
		if (!searchText || searchText.trim() === "") return [];

		const searchTerm = searchText
			.toLowerCase()
			.replace(/\\/g, "\\\\")
			.replace(/"/g, '\\"')
			.replace(/[\r\n]+/g, " ");

		const script = `
tell application "Notes"
    set matchedNotes to {}
    set noteCount to 0
    set searchTerm to "${searchTerm}"
    set allNames to name of every note
    set nameMatchIndexes to {}
    set totalNotes to count of allNames
    repeat with i from 1 to totalNotes
        if (item i of allNames) contains searchTerm then
            set end of nameMatchIndexes to i
        end if
    end repeat
    repeat with idx in nameMatchIndexes
        if noteCount >= ${CONFIG.MAX_NOTES} then exit repeat
        try
            set realIdx to (idx as integer)
            set currentNote to note realIdx
            set noteName to name of currentNote
            set noteContent to plaintext of currentNote
            if (length of noteContent) > ${CONFIG.MAX_CONTENT_PREVIEW} then
                set noteContent to (characters 1 thru ${CONFIG.MAX_CONTENT_PREVIEW} of noteContent) as string
                set noteContent to noteContent & "..."
            end if
            set end of matchedNotes to {name:noteName, content:noteContent}
            set noteCount to noteCount + 1
        on error
        end try
    end repeat
    if noteCount = 0 then
        set bodyScanned to 0
        repeat with i from 1 to totalNotes
            if noteCount >= ${CONFIG.MAX_NOTES} then exit repeat
            if bodyScanned >= ${CONFIG.MAX_NOTES} then exit repeat
            try
                set currentNote to note i
                set noteContent to plaintext of currentNote
                set bodyScanned to bodyScanned + 1
                if noteContent contains searchTerm then
                    set noteName to name of currentNote
                    if (length of noteContent) > ${CONFIG.MAX_CONTENT_PREVIEW} then
                        set noteContent to (characters 1 thru ${CONFIG.MAX_CONTENT_PREVIEW} of noteContent) as string
                        set noteContent to noteContent & "..."
                    end if
                    set end of matchedNotes to {name:noteName, content:noteContent}
                    set noteCount to noteCount + 1
                end if
            on error
            end try
        end repeat
    end if
    return matchedNotes
end tell`;

		const result = (await runAppleScript(script)) as any;
		const resultArray = Array.isArray(result) ? result : result ? [result] : [];
		return resultArray.map((noteData: any) => ({
			name: noteData.name || "Untitled Note",
			content: noteData.content || "",
		}));
	} catch (error) {
		console.error(
			`Error finding notes (AppleScript fallback): ${error instanceof Error ? error.message : String(error)}`,
		);
		return [];
	}
}

async function getNotesFromFolderAS(
	folderName: string,
): Promise<{ success: boolean; notes?: Note[]; message?: string }> {
	try {
		const accessResult = await requestNotesAccess();
		if (!accessResult.hasAccess) return { success: false, message: accessResult.message };

		const script = `
tell application "Notes"
    set notesList to {}
    set noteCount to 0
    set folderFound to false
    try
        set allFolders to folders
        repeat with currentFolder in allFolders
            if name of currentFolder is "${folderName}" then
                set folderFound to true
                set folderNotes to notes of currentFolder
                repeat with i from 1 to (count of folderNotes)
                    if noteCount >= ${CONFIG.MAX_NOTES} then exit repeat
                    try
                        set currentNote to item i of folderNotes
                        set noteName to name of currentNote
                        set noteContent to plaintext of currentNote
                        if (length of noteContent) > ${CONFIG.MAX_CONTENT_PREVIEW} then
                            set noteContent to (characters 1 thru ${CONFIG.MAX_CONTENT_PREVIEW} of noteContent) as string
                            set noteContent to noteContent & "..."
                        end if
                        set noteInfo to {name:noteName, content:noteContent}
                        set notesList to notesList & {noteInfo}
                        set noteCount to noteCount + 1
                    on error
                    end try
                end repeat
                exit repeat
            end if
        end repeat
    on error
    end try
    if not folderFound then return "ERROR:Folder not found"
    return "SUCCESS:" & (count of notesList)
end tell`;

		const result = (await runAppleScript(script)) as any;
		if (result && typeof result === "string") {
			if (result.startsWith("ERROR:")) {
				return { success: false, message: result.replace("ERROR:", "") };
			}
			if (result.startsWith("SUCCESS:")) {
				return { success: true, notes: [] };
			}
		}
		return { success: true, notes: [] };
	} catch (error) {
		return {
			success: false,
			message: `Failed to get notes from folder (AppleScript fallback): ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

// ---------------------------------------------------------------------------
// Public API — chooses SQLite vs AppleScript at call time based on probe.
// ---------------------------------------------------------------------------

/**
 * Get all notes (capped at CONFIG.MAX_NOTES). Routes through SQLite when
 * available; otherwise the legacy AppleScript path.
 */
async function getAllNotes(): Promise<Note[]> {
	ensureProbed();
	if (!useSqlite) return getAllNotesAS();

	let db: import("bun:sqlite").Database | null = null;
	try {
		db = sqlite.openDb();
		const rows = sqlite.listNotes(db, { limit: CONFIG.MAX_NOTES });
		const notes: Note[] = [];
		for (const row of rows) {
			// F3: snippet preview is sufficient for "list all" — agents
			// almost never want full bodies for a 50-row dump.
			const preview = sqlite.getPreviewForRow(db, row);
			notes.push(rowToNote(row, preview));
		}
		return notes;
	} catch (error) {
		console.error(
			`Error getting all notes (SQLite): ${error instanceof Error ? error.message : String(error)}`,
		);
		return [];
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

/**
 * Find notes by search text. SQLite path: title-first (LIKE %term% NOCASE),
 * body-fallback only if title pass returns zero — preserves the D1 UX
 * (agent looking up a known note by name).
 *
 * F3: returns ZSNIPPET as the preview by default. This avoids the gzip
 * inflate + protobuf decode on the title-hit path (where the agent
 * typically only needs a preview), dropping findNote("the") from ~30ms
 * to under 10ms. Callers that need the full body must use
 * `getNoteByZId` via the underlying sqlite module.
 */
async function findNote(searchText: string): Promise<Note[]> {
	ensureProbed();
	if (!useSqlite) return findNoteAS(searchText);
	if (!searchText || searchText.trim() === "") return [];

	let db: import("bun:sqlite").Database | null = null;
	try {
		db = sqlite.openDb();
		const titleHits = sqlite.listNotes(db, {
			titleLike: searchText,
			limit: CONFIG.MAX_NOTES,
		});
		if (titleHits.length > 0) {
			return titleHits.map((row) => {
				// F3: snippet preview — no decode on the hot path.
				const preview = sqlite.getPreviewForRow(db!, row);
				return rowToNote(row, preview);
			});
		}
		// Body-search fallback. Bounded by MAX_NOTES for both matches & scan.
		// searchBodies uses snippet-first matching with full-body fallback
		// for snippet misses; result content defaults to the snippet too.
		const bodyHits = sqlite.searchBodies(db, searchText, {
			limit: CONFIG.MAX_NOTES,
			maxScan: 500,
			preview: "snippet",
		});
		return bodyHits.map((n) => rowToNote(n, n.content));
	} catch (error) {
		console.error(
			`Error finding notes (SQLite): ${error instanceof Error ? error.message : String(error)}`,
		);
		return [];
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

/**
 * Get notes from a specific folder. SQLite path returns actual note data
 * (previous AppleScript impl returned an empty array on success — see
 * line in the original "// For now, just return success - the actual
 * notes are complex to parse from AppleScript". The SQLite path lifts
 * that historical limitation; the AppleScript fallback retains the old
 * behavior to preserve semantics under fallback.)
 */
async function getNotesFromFolder(
	folderName: string,
): Promise<{ success: boolean; notes?: Note[]; message?: string }> {
	ensureProbed();
	if (!useSqlite) return getNotesFromFolderAS(folderName);

	let db: import("bun:sqlite").Database | null = null;
	try {
		db = sqlite.openDb();
		const rows = sqlite.listNotes(db, { folder: folderName, limit: CONFIG.MAX_NOTES });
		// If the folder name has zero notes, it might not exist OR it really is
		// empty; check existence cheaply.
		if (rows.length === 0) {
			const folderRow = db
				.query<{ n: number }, { $name: string }>(
					"SELECT COUNT(*) AS n FROM ZICCLOUDSYNCINGOBJECT WHERE ZTITLE2 = $name",
				)
				.get({ $name: folderName });
			if (!folderRow || folderRow.n === 0) {
				return { success: false, message: "Folder not found" };
			}
		}
		// F3: snippet preview for the list path.
		const notes = rows.map((row) => rowToNote(row, sqlite.getPreviewForRow(db!, row)));
		return { success: true, notes };
	} catch (error) {
		return {
			success: false,
			message: `Failed to get notes from folder (SQLite): ${error instanceof Error ? error.message : String(error)}`,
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

/**
 * Create a new note. ALWAYS uses AppleScript — writes don't route through
 * SQLite (no new write paths through the DB by design; see review brief
 * point (h)).
 */
async function createNote(
	title: string,
	body: string,
	folderName: string = "Claude",
): Promise<CreateNoteResult> {
	try {
		const accessResult = await requestNotesAccess();
		if (!accessResult.hasAccess) {
			return { success: false, message: accessResult.message };
		}

		if (!title || title.trim() === "") {
			return { success: false, message: "Note title cannot be empty" };
		}

		const formattedBody = body.trim();
		const tmpFile = `/tmp/note-content-${Date.now()}.txt`;
		const fs = require("fs");
		fs.writeFileSync(tmpFile, formattedBody, "utf8");

		const script = `
tell application "Notes"
    set targetFolder to null
    set folderFound to false
    set actualFolderName to "${folderName}"
    try
        set allFolders to folders
        repeat with currentFolder in allFolders
            if name of currentFolder is "${folderName}" then
                set targetFolder to currentFolder
                set folderFound to true
                exit repeat
            end if
        end repeat
    on error
    end try
    if not folderFound and ("${folderName}" is "Claude" or "${folderName}" is "Test-Claude") then
        try
            make new folder with properties {name:"${folderName}"}
            set allFolders to folders
            repeat with currentFolder in allFolders
                if name of currentFolder is "${folderName}" then
                    set targetFolder to currentFolder
                    set folderFound to true
                    set actualFolderName to "${folderName}"
                    exit repeat
                end if
            end repeat
        on error
            set actualFolderName to "Notes"
        end try
    end if
    set noteContent to read file POSIX file "${tmpFile}" as «class utf8»
    if folderFound and targetFolder is not null then
        make new note at targetFolder with properties {name:"${title.replace(/"/g, '\\"')}", body:noteContent}
        return "SUCCESS:" & actualFolderName & ":false"
    else
        make new note with properties {name:"${title.replace(/"/g, '\\"')}", body:noteContent}
        return "SUCCESS:Notes:true"
    end if
end tell`;

		const result = (await runAppleScript(script)) as string;

		try {
			fs.unlinkSync(tmpFile);
		} catch {
			/* ignore */
		}

		if (result && typeof result === "string" && result.startsWith("SUCCESS:")) {
			const parts = result.split(":");
			const folder = parts[1] || "Notes";
			const usedDefaultFolder = parts[2] === "true";
			return {
				success: true,
				note: { name: title, content: formattedBody },
				folderName: folder,
				usedDefaultFolder,
			};
		}
		return {
			success: false,
			message: `Failed to create note: ${result || "No result from AppleScript"}`,
		};
	} catch (error) {
		return {
			success: false,
			message: `Failed to create note: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * Get recent notes from a specific folder
 */
async function getRecentNotesFromFolder(
	folderName: string,
	limit: number = 5,
): Promise<{ success: boolean; notes?: Note[]; message?: string }> {
	try {
		const result = await getNotesFromFolder(folderName);
		if (result.success && result.notes) {
			return {
				success: true,
				notes: result.notes.slice(0, Math.min(limit, result.notes.length)),
			};
		}
		return result;
	} catch (error) {
		return {
			success: false,
			message: `Failed to get recent notes from folder: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * F4: Get notes by date range.
 *
 * SQLite path filters on ZMODIFICATIONDATE1 (default) or ZCREATIONDATE1
 * using Core Data seconds-since-2001-01-01-UTC. Inclusive bounds.
 *
 * - `folderName`: optional folder filter (pass empty string to skip).
 * - `fromDate`/`toDate`: ISO-8601 strings OR `Date.toISOString()` output.
 *   Invalid strings are treated as "omit" so callers don't blow up.
 *   Both omitted → no date filter (matches legacy behavior).
 * - `dateField`: "creation" or "modification" (default).
 *
 * AppleScript fallback retains legacy folder-only behavior (date args
 * were always ignored there — the AppleScript path can't filter on dates
 * efficiently).
 */
async function getNotesByDateRange(
	folderName: string,
	fromDate?: string,
	toDate?: string,
	limit: number = 20,
	dateField: "creation" | "modification" = "modification",
): Promise<{ success: boolean; notes?: Note[]; message?: string }> {
	ensureProbed();
	if (!useSqlite) {
		// Legacy fallback — same behavior as pre-F4.
		try {
			const result = await getNotesFromFolder(folderName);
			if (result.success && result.notes) {
				return {
					success: true,
					notes: result.notes.slice(0, Math.min(limit, result.notes.length)),
				};
			}
			return result;
		} catch (error) {
			return {
				success: false,
				message: `Failed to get notes by date range (AS fallback): ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	const parseDate = (s: string | undefined): Date | undefined => {
		if (!s) return undefined;
		const d = new Date(s);
		return isFinite(d.getTime()) ? d : undefined;
	};
	const startDate = parseDate(fromDate);
	const endDate = parseDate(toDate);

	let db: import("bun:sqlite").Database | null = null;
	try {
		db = sqlite.openDb();
		const rows = sqlite.getNotesByDateRange(db, {
			startDate,
			endDate,
			dateField,
			folder: folderName && folderName.length > 0 ? folderName : undefined,
			limit: Math.max(1, Math.floor(limit)),
		});
		const notes = rows.map((row) => rowToNote(row, sqlite.getPreviewForRow(db!, row)));
		return { success: true, notes };
	} catch (error) {
		return {
			success: false,
			message: `Failed to get notes by date range (SQLite): ${error instanceof Error ? error.message : String(error)}`,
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

export default {
	getAllNotes,
	findNote,
	createNote,
	getNotesFromFolder,
	getRecentNotesFromFolder,
	getNotesByDateRange,
	requestNotesAccess,
	_setSqliteOverridePath,
};
