import { runAppleScript } from "run-applescript";

// Configuration
const CONFIG = {
	// Maximum contacts to process (increased to handle larger contact lists)
	MAX_CONTACTS: 1000,
	// Timeout for operations
	TIMEOUT_MS: 10000,
};

async function checkContactsAccess(): Promise<boolean> {
	try {
		// Simple test to check Contacts access
		const script = `
tell application "Contacts"
    return name
end tell`;

		await runAppleScript(script);
		return true;
	} catch (error) {
		console.error(
			`Cannot access Contacts app: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

async function requestContactsAccess(): Promise<{ hasAccess: boolean; message: string }> {
	try {
		// First check if we already have access
		const hasAccess = await checkContactsAccess();
		if (hasAccess) {
			return {
				hasAccess: true,
				message: "Contacts access is already granted."
			};
		}

		// If no access, provide clear instructions
		return {
			hasAccess: false,
			message: "Contacts access is required but not granted. Please:\n1. Open System Settings > Privacy & Security > Automation\n2. Find your terminal/app in the list and enable 'Contacts'\n3. Alternatively, open System Settings > Privacy & Security > Contacts\n4. Add your terminal/app to the allowed applications\n5. Restart your terminal and try again"
		};
	} catch (error) {
		return {
			hasAccess: false,
			message: `Error checking Contacts access: ${error instanceof Error ? error.message : String(error)}`
		};
	}
}

async function getAllNumbers(): Promise<{ [key: string]: string[] }> {
	try {
		const accessResult = await requestContactsAccess();
		if (!accessResult.hasAccess) {
			throw new Error(accessResult.message);
		}

		// claw patch (003-contacts-perf): single bulk fetch instead of
		// per-item iteration. Per-item `item i of allPeople` is O(N) in
		// AppleScript list semantics, so the old loop was O(N^2) and took
		// 28s on the bridge -- past the gateway's 25s timeout, so the JS
		// handler reported "no contacts" even though Contacts.app had 264.
		// run-applescript returns a string; we use ASCII unit (US, 0x1f) and
		// record (RS, 0x1e) separators since they cannot appear in contact
		// names or phone values.
		const script = `
tell application "Contacts"
    set US to ASCII character 31
    set RS to ASCII character 30
    set allNames to name of every person
    set allPhoneLists to value of phones of every person
    set total to count of allNames
    if total > ${CONFIG.MAX_CONTACTS} then set total to ${CONFIG.MAX_CONTACTS}
    set output to ""
    set firstLine to true
    repeat with i from 1 to total
        set phs to item i of allPhoneLists
        -- Defensive: a single-person address book with one phone has been
        -- historically known to flatten phones-of-every-person from
        -- list-of-lists to a single-level list. Re-wrap if so.
        if class of phs is not list then set phs to {phs}
        if (count of phs) > 0 then
            set joined to ""
            set firstPhone to true
            repeat with ph in phs
                try
                    set pv to (contents of ph) as string
                    if pv is not "" then
                        if firstPhone then
                            set joined to pv
                            set firstPhone to false
                        else
                            set joined to joined & US & pv
                        end if
                    end if
                on error
                    -- Skip problematic phone entries
                end try
            end repeat
            if joined is not "" then
                if firstLine then
                    set output to (item i of allNames) & US & joined
                    set firstLine to false
                else
                    set output to output & RS & (item i of allNames) & US & joined
                end if
            end if
        end if
    end repeat
    return output
end tell`;

		const result = (await runAppleScript(script)) as string;
		const phoneNumbers: { [key: string]: string[] } = {};
		if (!result) return phoneNumbers;
		const US = "\u001f";
		const RS = "\u001e";
		for (const line of result.split(RS)) {
			const idx = line.indexOf(US);
			if (idx < 0) continue;
			const name = line.slice(0, idx);
			const phones = line.slice(idx + 1).split(US).filter((p) => p !== "");
			if (phones.length > 0) phoneNumbers[name] = phones;
		}

		return phoneNumbers;
	} catch (error) {
		console.error(
			`Error getting all contacts: ${error instanceof Error ? error.message : String(error)}`,
		);
		return {};
	}
}

async function findNumber(name: string): Promise<string[]> {
	try {
		const accessResult = await requestContactsAccess();
		if (!accessResult.hasAccess) {
			throw new Error(accessResult.message);
		}

		if (!name || name.trim() === "") {
			return [];
		}

		const searchName = name.toLowerCase().trim();

		// First try exact and partial matching with AppleScript
		const script = `
tell application "Contacts"
    set matchedPhones to {}
    set searchText to "${searchName}"

    -- Get a limited number of people to search through
    set allPeople to people
    set foundExact to false
    set partialMatches to {}

    repeat with i from 1 to (count of allPeople)
        if i > ${CONFIG.MAX_CONTACTS} then exit repeat

        try
            set currentPerson to item i of allPeople
            set personName to name of currentPerson
            set lowerPersonName to (do shell script "echo " & quoted form of personName & " | tr '[:upper:]' '[:lower:]'")

            -- Check for exact match first (highest priority)
            if lowerPersonName is searchText then
                try
                    set phonesList to phones of currentPerson
                    repeat with phoneItem in phonesList
                        try
                            set phoneValue to value of phoneItem
                            if phoneValue is not "" then
                                set matchedPhones to matchedPhones & {phoneValue}
                                set foundExact to true
                            end if
                        on error
                            -- Skip problematic phone entries
                        end try
                    end repeat
                    if foundExact then exit repeat
                on error
                    -- Skip if no phones
                end try
            -- Check if search term is contained in name (partial match)
            else if lowerPersonName contains searchText or searchText contains lowerPersonName then
                try
                    set phonesList to phones of currentPerson
                    repeat with phoneItem in phonesList
                        try
                            set phoneValue to value of phoneItem
                            if phoneValue is not "" then
                                set partialMatches to partialMatches & {phoneValue}
                            end if
                        on error
                            -- Skip problematic phone entries
                        end try
                    end repeat
                on error
                    -- Skip if no phones
                end try
            end if
        on error
            -- Skip problematic contacts
        end try
    end repeat

    -- Return exact matches if found, otherwise partial matches
    if foundExact then
        return matchedPhones
    else
        return partialMatches
    end if
end tell`;

		const result = (await runAppleScript(script)) as any;
		const resultArray = Array.isArray(result) ? result : result ? [result] : [];

		// If no matches found with AppleScript, try comprehensive fuzzy matching
		if (resultArray.length === 0) {
			console.error(
				`No AppleScript matches for "${name}", trying comprehensive search...`,
			);
			const allNumbers = await getAllNumbers();

			// Helper function to clean name for better matching (remove emojis, extra chars)
			const cleanName = (name: string) => {
				return (
					name
						.toLowerCase()
						// Remove emojis and special characters
						.replace(
							/[\u{1F600}-\u{1F64F}]|[\u{1F300}-\u{1F5FF}]|[\u{1F680}-\u{1F6FF}]|[\u{1F1E0}-\u{1F1FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]/gu,
							"",
						)
						// Remove hearts and other symbols
						.replace(/[♥️❤️💙💚💛💜🧡🖤🤍🤎]/g, "")
						// Remove extra whitespace
						.replace(/\s+/g, " ")
						.trim()
				);
			};

			// Try multiple fuzzy matching strategies
			const strategies = [
				// Exact match (case insensitive)
				(personName: string) => cleanName(personName) === searchName,
				// Exact match with cleaned name vs cleaned search
				(personName: string) => {
					const cleanedPerson = cleanName(personName);
					const cleanedSearch = cleanName(name);
					return cleanedPerson === cleanedSearch;
				},
				// Starts with search term (cleaned)
				(personName: string) => cleanName(personName).startsWith(searchName),
				// Contains search term (cleaned)
				(personName: string) => cleanName(personName).includes(searchName),
				// Search term contains person name (for nicknames, cleaned)
				(personName: string) => searchName.includes(cleanName(personName)),
				// First name match (handle variations)
				(personName: string) => {
					const cleanedName = cleanName(personName);
					const firstWord = cleanedName.split(" ")[0];
					return (
						firstWord === searchName ||
						firstWord.startsWith(searchName) ||
						searchName.startsWith(firstWord) ||
						// Handle repeated)
						firstWord.replace(/(.)\1+/g, "$1") === searchName ||
						searchName.replace(/(.)\1+/g, "$1") === firstWord
					);
				},
				// Last name match
				(personName: string) => {
					const cleanedName = cleanName(personName);
					const nameParts = cleanedName.split(" ");
					const lastName = nameParts[nameParts.length - 1];
					return lastName === searchName || lastName.startsWith(searchName);
				},
				// Substring match in any word
				(personName: string) => {
					const cleanedName = cleanName(personName);
					const words = cleanedName.split(" ");
					return words.some(
						(word) =>
							word.includes(searchName) ||
							searchName.includes(word) ||
							word.replace(/(.)\1+/g, "$1") === searchName,
					);
				},
			];

			// Try each strategy until we find matches
			for (const strategy of strategies) {
				const matches = Object.keys(allNumbers).filter(strategy);
				if (matches.length > 0) {
					console.error(
						`Found ${matches.length} matches using fuzzy strategy for "${name}": ${matches.join(", ")}`,
					);
					// Return numbers from the first match for consistency
					return allNumbers[matches[0]] || [];
				}
			}
		}

		return resultArray.filter((phone: any) => phone && phone.trim() !== "");
	} catch (error) {
		console.error(
			`Error finding contact: ${error instanceof Error ? error.message : String(error)}`,
		);
		// Final fallback - try simple fuzzy matching
		try {
			const allNumbers = await getAllNumbers();
			const searchName = name.toLowerCase().trim();
			const closestMatch = Object.keys(allNumbers).find(
				(personName) =>
					personName.toLowerCase().includes(searchName) ||
					searchName.includes(personName.toLowerCase()),
			);
			if (closestMatch) {
				console.error(`Fallback found match for "${name}": ${closestMatch}`);
				return allNumbers[closestMatch];
			}
		} catch (fallbackError) {
			console.error(`Fallback search also failed: ${fallbackError}`);
		}
		return [];
	}
}

async function findContactByPhone(phoneNumber: string): Promise<string | null> {
	try {
		const accessResult = await requestContactsAccess();
		if (!accessResult.hasAccess) {
			throw new Error(accessResult.message);
		}

		if (!phoneNumber || phoneNumber.trim() === "") {
			return null;
		}

		// claw patch (003-contacts-perf): drop the per-item AppleScript
		// scan; same O(N^2) bug as getAllNumbers. Reuse the bulk path:
		// one Contacts IPC, then an in-memory normalised compare. The
		// match semantics below match the prior JS fallback exactly.
		const searchNumber = phoneNumber.replace(/[^0-9+]/g, "");
		const allContacts = await getAllNumbers();

		for (const [contactName, numbers] of Object.entries(allContacts)) {
			for (const num of numbers) {
				const normalized = num.replace(/[^0-9+]/g, "");
				if (
					normalized === searchNumber ||
					normalized === `+${searchNumber}` ||
					normalized === `+1${searchNumber}` ||
					`+1${normalized}` === searchNumber ||
					(normalized !== "" &&
						(searchNumber.includes(normalized) ||
							normalized.includes(searchNumber)))
				) {
					return contactName;
				}
			}
		}

		return null;
	} catch (error) {
		console.error(
			`Error finding contact by phone: ${error instanceof Error ? error.message : String(error)}`,
		);
		return null;
	}
}

export default { getAllNumbers, findNumber, findContactByPhone, requestContactsAccess };
