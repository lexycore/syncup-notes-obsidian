import { CHUNK_BYTES } from "./chunks.ts";
import { MAX_UPLOAD_BYTES, transferKey, type Action, type BaselineEntry } from "./plan.ts";
import { AuthError, ConflictError, QuotaError, TooLargeError } from "./webdav.ts";

import type { NoteRevisions } from "./revisions.ts";

export interface SyncIO {
	revisions?: NoteRevisions;
	assertCurrent?(path: string): Promise<void>;
	read(path: string): Promise<Uint8Array>;
	write(path: string, body: Uint8Array): Promise<{ size: number; mtime: number }>;
	removeLocal(path: string): Promise<void>;
	put(path: string, body: Uint8Array, match?: string): Promise<{ etag: string }>;
	get(path: string): Promise<{ body: Uint8Array; etag: string; revision?: string }>;
	streamPut?(path: string, match?: string): Promise<{ etag: string }>;
	streamGet?(path: string, file: { etag: string; size: number }): Promise<{ size: number; mtime: number; etag: string }>;
	pull?(path: string, file: { etag: string; size: number }): Promise<{ size: number; mtime: number; etag: string }>;
	removeRemote(path: string): Promise<void>;
	move(from: string, to: string): Promise<void>;
	stat(path: string): Promise<{ size: number; mtime: number }>;
}

export interface SyncProgress {
	done: number;
	total: number;
	action: Action;
}

const SAVED = new Set<Action["type"]>(["upload", "download", "conflict", "delete-local", "delete-remote", "move", "forget"]);

export class SyncYield extends Error {
	constructor() {
		super("yield");
		this.name = "SyncYield";
	}
}

export async function execute(
	actions: Action[],
	io: SyncIO,
	baseline: Record<string, BaselineEntry>,
	progress?: (update: SyncProgress) => void,
	checkpoint?: (baseline: Record<string, BaselineEntry>) => Promise<void>,
	pause?: () => boolean,
): Promise<{
	baseline: Record<string, BaselineEntry>;
	skipped: string[];
	errors: string[];
	failed: { path: string; key: string }[];
	transferred: string[];
	fileLimit?: number;
	conflicts: string[];
	abort?: "auth" | "quota";
	yielded?: boolean;
}> {
	const next = { ...baseline };
	const skipped: string[] = [];
	const errors: string[] = [];
	const failed: { path: string; key: string }[] = [];
	const transferred: string[] = [];
	const conflicts: string[] = [];
	let fileLimit: number | undefined;
	const work = actions.filter((action) => action.type !== "unchanged" && action.type !== "forget" && action.type !== "paused" && action.type !== "parked");
	let done = 0;
	for (const action of actions) {
		if (action.type === "unchanged") {
			next[action.path] = { ...(action.revision && { revision: action.revision }), size: action.size, mtime: action.mtime, etag: action.etag };
			continue;
		}
		if (action.type === "forget") {
			delete next[action.path];
			if (checkpoint) await checkpoint(next);
			continue;
		}
		if (action.type === "paused" || action.type === "parked") continue;
		if (pause?.()) return { baseline: next, skipped, errors, failed, transferred, fileLimit, conflicts, yielded: true };
		done += 1;
		progress?.({ done, total: work.length, action });
		await yieldToUI();
		try {
			await apply(action, io, next, conflicts);
			if (action.type === "upload" || action.type === "download") transferred.push(action.path);
			if (action.type === "skip-large") skipped.push(action.path);
			if (SAVED.has(action.type) && checkpoint) await checkpoint(next);
		} catch (error) {
			if (error instanceof SyncYield) return { baseline: next, skipped, errors, failed, transferred, fileLimit, conflicts, yielded: true };
			if (error instanceof AuthError) return { baseline: next, skipped, errors, failed, transferred, fileLimit, conflicts, abort: "auth" };
			if (error instanceof QuotaError) return { baseline: next, skipped, errors, failed, transferred, fileLimit, conflicts, abort: "quota" };
			if (error instanceof TooLargeError && error.limit > 0) {
				skipped.push(action.path);
				fileLimit = error.limit;
				continue;
			}
			errors.push(`${action.type} ${action.path}: ${error instanceof Error ? error.message : "failed"}`);
			if (action.type === "upload" || action.type === "download") failed.push({ path: action.path, key: transferKey(action.type, action) });
		}
	}
	return { baseline: next, skipped, errors, failed, transferred, fileLimit, conflicts };
}

async function apply(action: Action, io: SyncIO, baseline: Record<string, BaselineEntry>, conflicts: string[]): Promise<void> {
	switch (action.type) {
		case "upload": {
			if ((action.size ?? 0) > MAX_UPLOAD_BYTES && !io.streamPut) {
				throw new Error("open the desktop app to upload files over 64 MB");
			}
			// Pair the acknowledgement with the version we sent, even if the
			// editor saved a later version while the request was in flight.
			const stat = await io.stat(action.path);
			try {
				const put = io.streamPut && (action.size ?? 0) > MAX_UPLOAD_BYTES
					? await io.streamPut(action.path, action.match)
					: await putVerified(io, action.path, await readStable(io, action.path, stat), stat, action.match);
				baseline[action.path] = { ...stat, ...put };
			} catch (error) {
				if (!(error instanceof ConflictError) || !action.match) throw error;
				await keepLocalCopy(action.path, stat, io, baseline, conflicts);
			}
			return;
		}
		case "conflict": {
			await keepLocalCopy(action.path, await io.stat(action.path), io, baseline, conflicts);
			return;
		}
		case "download": {
			// Use the vault API for ordinary notes. A filesystem rename can finish
			// before Obsidian updates its cached TFile, pairing a new ETag with
			// the previous file's size and modification time.
			const size = action.size ?? 0;
			const vaultWrite = size <= CHUNK_BYTES && io.revisions?.handles(action.path, size);
			const transfer = vaultWrite ? undefined : io.streamGet ?? (size > CHUNK_BYTES ? io.pull : undefined);
			if (transfer) {
				const saved = await transfer(action.path, { etag: action.etag ?? "", size: action.size ?? 0 });
				const tip = io.revisions?.tip(action.path);
				baseline[action.path] = tip?.revision && tip.etag === saved.etag ? { ...saved, revision: tip.revision } : saved;
				return;
			}
			const got = await io.get(action.path);
			const stat = await io.write(action.path, got.body);
			baseline[action.path] = { ...stat, etag: got.etag, ...(got.revision && { revision: got.revision }) };
			return;
		}
		case "delete-local":
			await io.removeLocal(action.path);
			delete baseline[action.path];
			return;
		case "delete-remote":
			await io.removeRemote(action.path);
			delete baseline[action.path];
			return;
		case "move":
			await io.move(action.from, action.path);
			for (const file of action.files) {
				delete baseline[file.from];
				const revision = io.revisions?.tip(file.path)?.revision;
				if (!file.changed) baseline[file.path] = { size: file.size, mtime: file.mtime, etag: file.etag, ...(revision && { revision }) };
			}
			return;
		default:
			return;
	}
}

type LocalStat = Pick<BaselineEntry, "size" | "mtime">;

async function readStable(io: SyncIO, path: string, before: LocalStat): Promise<Uint8Array> {
	const body = await io.read(path);
	const after = await io.stat(path);
	if (after.size !== before.size || after.mtime !== before.mtime) throw new SyncYield();
	return body;
}

async function putVerified(io: SyncIO, path: string, body: Uint8Array, stat: LocalStat, match?: string): Promise<{ etag: string; revision?: string }> {
	if (io.revisions?.handles(path, body.length)) return io.revisions.put(path, body, stat);
	try {
		return await io.put(path, body, match);
	} catch (error) {
		if (error instanceof ConflictError || error instanceof AuthError || error instanceof QuotaError ||
			error instanceof TooLargeError || error instanceof SyncYield) throw error;
		// A lost response can otherwise make our own write look like a
		// concurrent edit on the next sync. Only accept an exact match.
		const remote = await io.get(path).catch(() => null);
		if (remote?.etag && sameBytes(body, remote.body)) return { etag: remote.etag };
		throw error;
	}
}

async function keepLocalCopy(path: string, stat: LocalStat, io: SyncIO, baseline: Record<string, BaselineEntry>, conflicts: string[]): Promise<void> {
	const localBody = await readStable(io, path, stat);
	async function checkLocal() {
		if (!sameBytes(localBody, await readStable(io, path, stat))) throw new SyncYield();
		await io.assertCurrent?.(path);
	}
	const versioned = io.revisions?.handles(path, localBody.length) ? io.revisions : undefined;
	if (versioned) {
		await checkLocal();
		const merged = await versioned.reconcile(path, localBody, stat, baseline[path]);
		if (merged) {
			baseline[path] = { ...stat, ...merged };
			return;
		}
	}
	let server: { body: Uint8Array; etag: string; revision?: string } | null = null;
	try {
		server = await io.get(path);
	} catch (error) {
		if (!gone(error)) throw error;
		if (versioned) throw new SyncYield();
	}
	await checkLocal();
	if (versioned && server && (server.revision !== versioned.tip(path)?.revision || sameBytes(localBody, server.body))) {
		throw new SyncYield();
	}
	if (server && !versioned) {
		const choice = draftChoice(localBody, server.body, baseline[path]?.size ?? 0);
		if (choice === "same") {
			baseline[path] = { size: stat.size, mtime: stat.mtime, etag: server.etag };
			return;
		}
		if (choice === "local") {
			if (!server.etag) throw new Error("missing server ETag");
			try {
				const put = await putVerified(io, path, localBody, stat, server.etag);
				baseline[path] = { ...stat, etag: put.etag };
			} catch (error) {
				if (error instanceof ConflictError) throw new SyncYield();
				throw error;
			}
			return;
		}
		if (choice === "server") {
			const written = await io.write(path, server.body);
			baseline[path] = { ...written, etag: server.etag, ...(server.revision && { revision: server.revision }) };
			return;
		}
	}
	const copy = await unusedCopy(path, io);
	await checkLocal();
	const saved = await io.write(copy, localBody);
	conflicts.push(copy);
	await checkLocal();
	if (!server) {
		await io.removeLocal(path);
		delete baseline[path];
	} else {
		const written = await io.write(path, server.body);
		baseline[path] = { ...written, etag: server.etag, ...(server.revision && { revision: server.revision }) };
	}
	// The copy is safe locally. If uploading it fails, the next plan
	// retries that file without resolving the original conflict again.
	const put = await putVerified(io, copy, localBody, saved);
	baseline[copy] = { ...saved, ...put };
}

async function unusedCopy(path: string, io: SyncIO): Promise<string> {
	for (let n = 1; n < 50; n++) {
		const candidate = conflictName(path, n);
		if (io.revisions?.tip(candidate)) continue;
		try {
			await io.stat(candidate);
		} catch {
			return candidate;
		}
	}
	throw new Error(`conflict name for ${path}`);
}

function conflictName(path: string, n: number): string {
	const slash = path.lastIndexOf("/");
	const dir = slash === -1 ? "" : path.slice(0, slash + 1);
	const base = slash === -1 ? path : path.slice(slash + 1);
	const dot = base.lastIndexOf(".");
	const stem = dot > 0 ? base.slice(0, dot) : base;
	const ext = dot > 0 ? base.slice(dot) : "";
	const suffix = n === 1 ? " (conflict)" : ` (conflict ${n})`;
	return `${dir}${stem}${suffix}${ext}`;
}

function draftChoice(local: Uint8Array, server: Uint8Array, baselineSize: number): "local" | "server" | "same" | "conflict" {
	if (sameBytes(local, server)) return "same";
	if (embeds(server, local) && local.length >= server.length && local.length >= baselineSize) return "local";
	if (embeds(local, server) && server.length >= local.length && local.length >= baselineSize) return "server";
	return "conflict";
}

function embeds(draft: Uint8Array, later: Uint8Array): boolean {
	if (draft.length > later.length) return false;
	let shared = 0;
	const end = draft.length;
	while (shared < end && draft[shared] === later[shared]) shared += 1;
	if (shared === draft.length) return true;
	return indexOfBytes(later, draft.subarray(shared), shared) >= 0;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
	if (needle.length === 0) return from;
	const last = haystack.length - needle.length;
	for (let start = from; start <= last; start += 1) {
		let matched = true;
		for (let offset = 0; offset < needle.length; offset += 1) {
			if (haystack[start + offset] !== needle[offset]) {
				matched = false;
				break;
			}
		}
		if (matched) return start;
	}
	return -1;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
	return true;
}

function gone(error: unknown): boolean {
	return error instanceof Error && error.message === "webdav 404";
}

function yieldToUI(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}
