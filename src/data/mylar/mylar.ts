import { env } from "@lib/env";
import { archiveType } from "@util/comicArchive";
import type {
	MylarComicWithIssues,
	MylarHistoryItem,
	MylarRecord,
} from "./mylar.types";

const MYLAR_API_KEY = env("MYLAR_API_KEY");
const MYLAR_URL = env("MYLAR_URL") ?? "http://192.168.50.190:8090";
const REQUEST_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

type MylarCommand =
	| "addComic"
	| "downloadIssue"
	| "getArt"
	| "getComic"
	| "getHistory"
	| "getIndex"
	| "getUpcoming";

type MylarResponse<T> = {
	result: "success";
	data: T;
};

class MylarRequestError extends Error {
	constructor(command: MylarCommand, reason: string) {
		super(`Mylar ${command}: ${reason}`);
		this.name = "MylarRequestError";
	}
}

async function request<T>(
	command: MylarCommand,
	readResponse: (response: Response) => Promise<T>,
	params: Record<string, string> = {},
	timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
	const signal = AbortSignal.timeout(timeoutMs);
	let response: Response | undefined;
	try {
		const url = new URL(`${MYLAR_URL.replace(/\/+$/, "")}/api`);
		url.search = new URLSearchParams({
			cmd: command,
			...params,
			apikey: MYLAR_API_KEY ?? "",
		}).toString();
		response = await fetch(url, { signal, redirect: "manual" });
		if (!response.ok) {
			throw new MylarRequestError(command, `HTTP ${response.status}`);
		}
		return await readResponse(response);
	} catch (error) {
		if (!response?.bodyUsed) void response?.body?.cancel().catch(() => {});
		if (error instanceof MylarRequestError) throw error;
		if (signal.aborted)
			throw new MylarRequestError(command, `timed out after ${timeoutMs} ms`);
		if (!response) throw new MylarRequestError(command, "request failed");
		throw new MylarRequestError(
			command,
			error instanceof SyntaxError
				? "returned invalid JSON"
				: "could not read the response body",
		);
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function requestJson(
	command: MylarCommand,
	params?: Record<string, string>,
	timeoutMs?: number,
) {
	const payload = await request<unknown>(
		command,
		(response) => response.json(),
		params,
		timeoutMs,
	);
	// getUpcoming can return a bare list instead of a response envelope.
	if (command === "getUpcoming" && Array.isArray(payload)) {
		return { successful: true, payload: { data: payload } };
	}
	const invalid = () =>
		new MylarRequestError(command, "invalid response envelope");
	if (!isObject(payload)) throw invalid();

	// If both formats are present, their outcomes must agree.
	let successful = payload.success;
	if ("result" in payload) {
		if (typeof payload.result !== "string") throw invalid();
		const result = payload.result.toLowerCase();
		if (!["success", "error", "failed", "failure"].includes(result))
			throw invalid();
		const legacySuccess = result === "success";
		if ("success" in payload && successful !== legacySuccess) throw invalid();
		successful = legacySuccess;
	}
	if (
		typeof successful !== "boolean" ||
		(successful && (payload.data === undefined || payload.error != null))
	)
		throw invalid();
	return { successful, payload };
}

async function requestData<T>(
	command: MylarCommand,
	isValidData: (data: unknown) => data is T,
	params?: Record<string, string>,
	timeoutMs?: number,
): Promise<MylarResponse<T>> {
	const { successful, payload } = await requestJson(command, params, timeoutMs);
	if (!successful)
		throw new MylarRequestError(command, "upstream rejected the request");
	if (!isValidData(payload.data))
		throw new MylarRequestError(command, "invalid response data");
	return { result: "success", data: payload.data };
}

function isNonBlank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function hasRecordIds(data: unknown): data is MylarRecord[] {
	return (
		Array.isArray(data) &&
		data.every((entry) => isObject(entry) && isNonBlank(entry.id))
	);
}

function isRequestedComic(
	data: unknown,
	id: string,
): data is { comic: [MylarRecord]; issues: MylarRecord[] } {
	return (
		isObject(data) &&
		hasRecordIds(data.comic) &&
		data.comic.length === 1 &&
		data.comic[0].id === id &&
		hasRecordIds(data.issues)
	);
}

/** Mylar's comic payload for an id it does not track. */
function isEmptyComic(data: unknown): data is { comic: [] } {
	return isObject(data) && Array.isArray(data.comic) && data.comic.length === 0;
}

function isHistory(data: unknown): data is MylarHistoryItem[] {
	return (
		Array.isArray(data) &&
		data.every(
			(entry) =>
				isObject(entry) &&
				isNonBlank(entry.IssueID) &&
				isNonBlank(entry.Status) &&
				isNonBlank(entry.DateAdded),
		)
	);
}

function isAlreadyAdded(payload: Record<string, unknown>): boolean {
	const { data, error, message } = payload;
	const messages = [
		message,
		isObject(error) ? error.message : error,
		isObject(data) ? data.message : data,
	];
	return messages.some(
		(value) =>
			typeof value === "string" &&
			/^(?:(?:comic |series )?already (?:added|exists)|comic exists)[.!]?$/i.test(
				value.trim(),
			),
	);
}

export function mylarGetAllSeries() {
	return requestData("getIndex", hasRecordIds);
}

/** The `getComic` payload the sync can index: every issue has a number. */
function isComicWithIssues(
	data: unknown,
	id: string,
): data is MylarComicWithIssues {
	return (
		isRequestedComic(data, id) &&
		data.issues.every((issue) => isNonBlank(issue.number))
	);
}

export function mylarGetSeries(id: string) {
	return requestData<MylarComicWithIssues>(
		"getComic",
		(data): data is MylarComicWithIssues => isComicWithIssues(data, id),
		{ id },
	);
}

/**
 * Reports whether Mylar tracks a series with issues the sync can index,
 * without adding it.
 *
 * @param id - Comic Vine volume id used as Mylar's ComicID.
 * @param timeoutMs - Request timeout; page renders pass a short one.
 * @returns `false` when Mylar has no such comic, or has it without issues
 *   (the sync would never index it, so the add action stays available).
 */
export async function mylarHasSeriesIssues(
	id: string,
	timeoutMs?: number,
): Promise<boolean> {
	const { data } = await requestData(
		"getComic",
		(data): data is unknown =>
			isComicWithIssues(data, id) || isEmptyComic(data),
		{ id },
		timeoutMs,
	);
	return isComicWithIssues(data, id) && data.issues.length > 0;
}

export function mylarGetUpcoming() {
	return requestData<unknown[]>("getUpcoming", Array.isArray, {
		include_downloaded_issues: "Y",
	});
}

export async function mylarAddSeries(
	id: string,
): Promise<"accepted" | "already-added"> {
	const command = "addComic";
	const { successful, payload } = await requestJson(command, { id });
	const { data } = payload;
	const structured = isObject(data) && ("comic" in data || "issues" in data);
	if (structured) {
		// Legacy queue acknowledgements can contain two empty lists.
		const empty =
			Array.isArray(data.comic) &&
			data.comic.length === 0 &&
			Array.isArray(data.issues) &&
			data.issues.length === 0;
		if (!empty && !isRequestedComic(data, id))
			throw new MylarRequestError(command, "invalid response data");
	}
	if (isAlreadyAdded(payload)) return "already-added";
	if (!successful)
		throw new MylarRequestError(command, "upstream rejected the request");

	// Mylar spells “adding” with three d's in its queue acknowledgement.
	if (
		structured ||
		data === `Successfully queued up addding id: ${id}` ||
		data === `Successfully queued up adding id: ${id}`
	)
		return "accepted";
	throw new MylarRequestError(command, "invalid response data");
}

export function mylarGetHistory() {
	return requestData("getHistory", isHistory);
}

function requestBytes(
	command: "downloadIssue" | "getArt",
	id: string,
	timeoutMs?: number,
): Promise<Uint8Array> {
	return request(
		command,
		async (response) => {
			const contentType = response.headers.get("content-type") ?? "";
			if (contentType.toLowerCase().includes("application/json")) {
				throw new MylarRequestError(command, "returned JSON instead of a file");
			}
			return new Uint8Array(await response.arrayBuffer());
		},
		{ id },
		timeoutMs,
	);
}

/** Downloads an issue archive, or returns null so callers can fall back. */
export async function mylarDownloadIssue(
	issueId: string,
): Promise<Uint8Array | null> {
	try {
		const data = await requestBytes(
			"downloadIssue",
			issueId,
			DOWNLOAD_TIMEOUT_MS,
		);

		const format = archiveType(data);
		if (format === "rar") {
			console.warn(
				`Issue ${issueId} is CBR (RAR format): ${(data.length / 1024 / 1024).toFixed(2)} MB - ` +
					`RAR extraction not supported, will use fallback cover`,
			);
			return data;
		}

		if (format !== "zip") {
			console.error("Mylar downloadIssue: invalid archive");
			return null;
		}

		console.info(
			`Downloaded issue ${issueId} (CBZ): ${(data.length / 1024 / 1024).toFixed(2)} MB`,
		);
		return data;
	} catch (error) {
		console.error(error);
		return null;
	}
}

/** Downloads series cover art, or returns null if it is unavailable. */
export async function mylarGetSeriesArt(
	seriesId: string,
): Promise<Uint8Array | null> {
	try {
		return await requestBytes("getArt", seriesId);
	} catch (error) {
		console.error(error);
		return null;
	}
}
