import { MAX_UPLOAD_BYTES, type BaselineEntry, type LocalFile } from "./plan.ts";
import { AuthError, QuotaError, TooLargeError, ConflictError, type RemoteFile, type RevisionWrite, type WebDav } from "./webdav.ts";
import { SyncYield, type SyncIO } from "./sync.ts";

type Snapshot = Pick<LocalFile, "size" | "mtime">;
type Attempt = RevisionWrite & Snapshot & { etag: string };

export interface RevisionState {
	clientID?: string;
	pendingRevisions?: Record<string, Attempt[]>;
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

	async recover(baseline: Record<string, BaselineEntry>, io: SyncIO, local: LocalFile[]) {
		const pending = this.state.pendingRevisions ?? {};
		const files = new Map(local.map(file => [file.path, file]));
		let changed = false;
		for (const [path, attempts] of Object.entries(pending)) {
			const file = this.remote.get(path);
			if (!file?.revision) continue;
			if (await this.confirmMerge(path, file.revision, file.etag, attempts)) {
				// Recheck the local bytes even if size and mtime did not change.
				baseline[path] = { revision: file.revision, etag: file.etag, size: file.size, mtime: -1 };
			} else if (attempts.some(attempt => attempt.base === file.revision)) {
				// An older request may still win the race with a new one.
				continue;
			} else {
				const snapshot = files.get(path);
				if (snapshot) {
					const ancestor = await this.confirmAncestor(file.revision, attempts, io, snapshot);
					if (ancestor) {
						baseline[path] = { revision: ancestor.id, etag: ancestor.etag, size: ancestor.size, mtime: ancestor.mtime };
					} else if (baseline[path]) {
						// An edit with the old timestamp must still go through conflict resolution.
						baseline[path] = { ...baseline[path], mtime: -1 };
					}
				}
			}
			delete pending[path];
			changed = true;
		}
		// A third device may be editing one parent of a metadata-only join.
		// The same SHA after a real edit and revert is not a metadata-only join.
		for (const { path, size, mtime } of local) {
			const prior = baseline[path];
			const file = this.remote.get(path);
			if (!prior?.revision || !file?.revision || prior.revision === file.revision) continue;
			// Older desktop builds could pair the received SHA with a previous
			// TFile's size. Only repair a provably inconsistent checkpoint.
			if (size !== prior.size && this.handles(path, size)) {
				const body = await io.read(path);
				if (body.length === size && await digest(body) === prior.etag) {
					await io.assertCurrent?.(path);
					baseline[path] = { ...prior, size, mtime };
					changed = true;
					continue;
				}
			}
			if (prior.etag !== file.etag) continue;
			if (size === prior.size && mtime === prior.mtime) continue;
			if (await this.dav.hasAncestor(path, file.revision, prior.revision, prior.etag, true)) {
				baseline[path] = { ...prior, revision: file.revision };
				changed = true;
			}
		}
		if (changed) await this.save();
	}

	private async confirmMerge(path: string, tip: string, etag: string, attempts: Attempt[]) {
		if (attempts.some(item => item.id === tip && item.etag === etag)) return true;
		for (const item of attempts) {
			if (item.etag === etag && await this.dav.hasAncestor(path, tip, item.id, etag, true)) return true;
		}
		return false;
	}

	// Another device can advance the tip between a lost acknowledgement
	// and the next listing. Only a proven ancestor still on disk is safe
	// to fast-forward. A saved revert may have the same hash but a new mtime.
	private async confirmAncestor(tip: string, attempts: Attempt[], io: SyncIO, snapshot: LocalFile) {
		const { path, size, mtime } = snapshot;
		const candidates = attempts.filter(item => item.size === size && item.mtime === mtime);
		if (!candidates.length) return;
		await io.assertCurrent?.(path);
		const etag = await digest(await io.read(path));
		for (const item of candidates) {
			if (item.etag !== etag || !await this.dav.hasAncestor(path, tip, item.id, etag)) continue;
			await io.assertCurrent?.(path);
			if (await digest(await io.read(path)) !== etag) throw new SyncYield();
			await io.assertCurrent?.(path);
			return item;
		}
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

	async reconcile(path: string, body: Uint8Array, stat: Snapshot, prior?: BaselineEntry) {
		const file = this.remote.get(path);
		if (!file?.revision) throw new SyncYield();
		const etag = await digest(body);
		if (file.etag !== etag) return undefined;
		if (prior?.revision === file.revision) return { etag, revision: file.revision };
		return this.send(path, body, stat, file, etag, prior?.revision ?? "");
	}

	async put(path: string, body: Uint8Array, stat: Snapshot) {
		const file = this.remote.get(path);
		if (file && !file.revision) throw new SyncYield();
		const etag = await digest(body);
		if (file?.etag === etag) return { etag, revision: file.revision };
		return this.send(path, body, stat, file, etag);
	}

	private async send(path: string, body: Uint8Array, stat: Snapshot, file: RemoteFile | undefined, etag: string, mergeBase?: string) {
		const base = file?.revision ?? "";
		const client = this.state.clientID ??= uuid7();
		const pending = this.state.pendingRevisions ??= {};
		const attempts = pending[path] ??= [];
		let write = attempts.find(item => item.base === base && item.etag === etag && item.mergeBase === mergeBase);
		if (!write) {
			write = { size: stat.size, mtime: stat.mtime, id: uuid7(), client, base, etag, ...(mergeBase !== undefined && { merge: uuid7(), mergeBase }) };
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
