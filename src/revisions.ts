import { MAX_UPLOAD_BYTES, type BaselineEntry } from "./plan.ts";
import { AuthError, QuotaError, TooLargeError, ConflictError, type RemoteFile, type RevisionWrite, type WebDav } from "./webdav.ts";
import { SyncYield } from "./sync.ts";

export interface RevisionState {
	clientID?: string;
	pendingRevisions?: Record<string, (RevisionWrite & { etag: string })[]>;
}

export function uuid7(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let time = Date.now();
	for (let i = 5; i >= 0; --i) {
		bytes[i] = time & 255;
		time = Math.floor(time / 256);
	}
	bytes[6] = 0x70 | (bytes[6] & 15);
	bytes[8] = 0x80 | (bytes[8] & 63);
	const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

async function digest(body: Uint8Array) {
	const hash = await crypto.subtle.digest("SHA-256", body.slice().buffer);
	return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Only requests which could have reached the server need durable identities.
// Ordinary editor saves between two requests are folded into the next snapshot.
export class NoteRevisions {
	private remote: Map<string, RemoteFile>;
	private dav: WebDav;
	private state: RevisionState;
	private save: () => Promise<void>;

	constructor(dav: WebDav, files: RemoteFile[], state: RevisionState, save: () => Promise<void>) {
		this.dav = dav;
		this.remote = new Map(files.map(file => [file.path, file]));
		this.state = state;
		this.save = save;
	}

	handles(path: string, size: number) {
		return /\.md$/i.test(path) && size <= MAX_UPLOAD_BYTES;
	}

	tip(path: string) {
		return this.remote.get(path);
	}

	async recover(baseline: Record<string, BaselineEntry>) {
		const pending = this.state.pendingRevisions;
		if (!pending) return;
		let changed = false;
		for (const [path, attempts] of Object.entries(pending)) {
			const file = this.remote.get(path);
			if (!file?.revision) continue;
			if (attempts.some(attempt => attempt.id === file.revision && attempt.etag === file.etag)) {
				// Recheck the local bytes even if size and mtime did not change.
				baseline[path] = { revision: file.revision, etag: file.etag, size: file.size, mtime: -1 };
			} else if (attempts.some(attempt => attempt.base === file.revision)) {
				// An older request may still win the race with a new one.
				continue;
			}
			delete pending[path];
			changed = true;
		}
		if (changed) await this.save();
	}

	async moved(from: string, to: string) {
		// MOVE changes the touched commit. Bind the follow-up PUT only to
		// a destination with the bytes we saw at the source.
		const after = await this.dav.list();
		for (const file of after.files) {
			if (file.path !== to && !file.path.startsWith(to + "/")) continue;
			const source = this.remote.get(from + file.path.slice(to.length));
			if (!source || file.etag !== source.etag) throw new SyncYield();
			this.remote.set(file.path, file);
		}
	}

	async reconcile(path: string, body: Uint8Array, prior?: BaselineEntry) {
		const file = this.remote.get(path);
		if (!file?.revision) throw new SyncYield();
		const etag = await digest(body);
		if (file.etag !== etag) return undefined;
		if (prior?.revision === file.revision) return { etag, revision: file.revision };
		return this.send(path, body, file, etag, prior?.revision ?? "");
	}

	async put(path: string, body: Uint8Array) {
		const file = this.remote.get(path);
		if (file && !file.revision) throw new SyncYield();
		const etag = await digest(body);
		if (file?.etag === etag) return { etag, revision: file.revision };
		return this.send(path, body, file, etag);
	}

	private async send(path: string, body: Uint8Array, file: RemoteFile | undefined, etag: string, mergeBase?: string) {
		const base = file?.revision ?? "";
		const client = this.state.clientID ??= uuid7();
		const pending = this.state.pendingRevisions ??= {};
		const attempts = pending[path] ??= [];
		let write = attempts.find(item => item.base === base && item.etag === etag && item.mergeBase === mergeBase);
		if (!write) {
			write = { id: uuid7(), client, base, etag, ...(mergeBase !== undefined && { merge: uuid7(), mergeBase }) };
			attempts.push(write);
		}
		await this.save();
		try {
			const result = await this.dav.put(path, body, file?.etag, write);
			if (result.etag !== etag) throw new SyncYield();
			delete pending[path];
			return result;
		} catch (error) {
			if (error instanceof ConflictError) throw new SyncYield();
			if (error instanceof AuthError || error instanceof QuotaError || error instanceof TooLargeError || error instanceof SyncYield) throw error;
			// A GET with identical text but a different revision cannot confirm this write.
			const got = await this.dav.get(path).catch(() => null);
			if (got?.revision !== write.id || got.etag !== etag) throw error;
			delete pending[path];
			return { etag, revision: write.id };
		}
	}
}
