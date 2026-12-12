import { env } from "@lib/env";
import type {
	MylarComic,
	MylarComicWithIssues,
	MylarHistoryItem,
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
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new MylarRequestError(command, `timed out after ${timeoutMs} ms`));
			controller.abort();
		}, timeoutMs);
	});

	try {
		return await Promise.race([fetchAndRead(), timeout]);
	} finally {
		clearTimeout(timer);
	}

	async function fetchAndRead(): Promise<T> {
		let response: Response;
		try {
			const url = new URL(`${MYLAR_URL.replace(/\/+$/, "")}/api`);
			url.search = new URLSearchParams({
				cmd: command,
				...params,
				apikey: MYLAR_API_KEY ?? "",
			}).toString();
			response = await fetch(url, {
				signal: controller.signal,
				redirect: "manual",
			});
		} catch {
			throw new MylarRequestError(command, "request failed");
		}

		if (!response.ok) {
			controller.abort();
			throw new MylarRequestError(command, `HTTP ${response.status}`);
		}

		try {
			return await readResponse(response);
		} catch (error) {
			if (error instanceof MylarRequestError) throw error;
			const reason =
				error instanceof SyntaxError
					? "returned invalid JSON"
					: "could not read the response body";
			throw new MylarRequestError(command, reason);
		}
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readEnvelope(command: MylarCommand, payload: unknown) {
	const invalidEnvelope = () =>
		new MylarRequestError(command, "invalid response envelope");
	if (!isObject(payload)) throw invalidEnvelope();

	let successful: boolean | undefined;
	if ("result" in payload) {
		const result =
			typeof payload.result === "string" && payload.result.toLowerCase();
		if (result === "success") {
			successful = true;
		} else if (
			result === "error" ||
			result === "failed" ||
			result === "failure"
		) {
			successful = false;
		} else {
			throw invalidEnvelope();
		}
	}

	if ("success" in payload) {
		if (
			typeof payload.success !== "boolean" ||
			(successful !== undefined && successful !== payload.success)
		) {
			throw invalidEnvelope();
		}
		successful = payload.success;
	}

	if (
		successful === undefined ||
		(successful && (payload.data === undefined || payload.error != null))
	) {
		throw invalidEnvelope();
	}
	return { successful, payload };
}

function requestData<T>(
	command: MylarCommand,
	isValidData: (data: unknown) => data is T,
	params?: Record<string, string>,
): Promise<MylarResponse<T>> {
	return request(
		command,
		async (response) => {
			const json: unknown = await response.json();
			// Mylar's getUpcoming command also returns a bare array.
			if (command === "getUpcoming" && isValidData(json)) {
				return { result: "success", data: json };
			}
			const { successful, payload } = readEnvelope(command, json);
			if (!successful)
				throw new MylarRequestError(command, "upstream rejected the request");
			if (!isValidData(payload.data))
				throw new MylarRequestError(command, "invalid response data");
			return { result: "success", data: payload.data };
		},
		params,
	);
}

function isComicWithIssues(data: unknown): data is MylarComicWithIssues {
	return (
		isObject(data) && Array.isArray(data.comic) && Array.isArray(data.issues)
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
	return requestData<MylarComic[]>("getIndex", Array.isArray);
}

export function mylarGetSeries(id: string) {
	return requestData<MylarComicWithIssues>(
		"getComic",
		(data): data is MylarComicWithIssues =>
			isComicWithIssues(data) && isObject(data.comic[0]),
		{ id },
	);
}

export function mylarGetUpcoming() {
	return requestData<MylarComic[]>("getUpcoming", Array.isArray, {
		include_downloaded_issues: "Y",
	});
}

export function mylarAddSeries(
	id: string,
): Promise<"accepted" | "already-added"> {
	const command = "addComic";
	return request(
		command,
		async (response) => {
			const { successful, payload } = readEnvelope(
				command,
				await response.json(),
			);
			if (isAlreadyAdded(payload)) return "already-added";
			if (!successful)
				throw new MylarRequestError(command, "upstream rejected the request");

			const { data } = payload;
			const queuedId =
				typeof data === "string"
					? /^Successfully queued up addd?ing id: (.+)$/.exec(data)?.[1]
					: undefined;
			if (!isComicWithIssues(data) && queuedId !== id) {
				throw new MylarRequestError(command, "invalid response data");
			}
			return "accepted";
		},
		{ id },
	);
}

export function mylarGetHistory() {
	return requestData<MylarHistoryItem[]>("getHistory", Array.isArray);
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
				void response.body?.cancel().catch(() => {});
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

		// ZIP (CBZ) starts with "PK", RAR (CBR) starts with "Rar!".
		const isZip = data[0] === 0x50 && data[1] === 0x4b;
		const isRar =
			data[0] === 0x52 &&
			data[1] === 0x61 &&
			data[2] === 0x72 &&
			data[3] === 0x21;

		if (isRar) {
			console.warn(
				`Issue ${issueId} is CBR (RAR format): ${(data.length / 1024 / 1024).toFixed(2)} MB - ` +
					`RAR extraction not supported, will use fallback cover`,
			);
			return data;
		}

		if (!isZip) {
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
