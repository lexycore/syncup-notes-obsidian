import { MarkdownView, Notice, Platform, Plugin, TFile, TFolder, requestUrl } from "obsidian";

interface ExplorerItem {
	file?: object;
	collapsed?: boolean;
	setCollapsed?(collapsed: boolean): void;
}
import { CHUNK_BYTES, keptBytes, partialMetaPath, partialPath, pullChunks } from "./chunks";
import { parentFolders } from "./folders";
import { deleteCount, ignored, MAX_TRANSFER_ATTEMPTS, nextOverLimit, overLimitNotice, pathsDiffer, planSync, rememberRename, retainRenames, type BaselineEntry, type LocalFile, type TransferAttempt } from "./plan";
import { SyncUpSettingTab, DEFAULT_SETTINGS, type SyncUpSettings } from "./settings";
import { desktopModules, forgetPartialMeta, partialFile, preparePartial, streamDownload, streamUpload, vaultFile, type NodeModules } from "./stream";
import { NoteRevisions } from "./revisions";
import { execute, SyncYield, type SyncIO, type SyncProgress } from "./sync";
import { encodeView, openFolders, parseView, snapshot, syncFolders, VIEW_PATH, type FolderToggle, type ViewState } from "./viewstate";
import { AuthError, QuotaError, TooLargeError, WebDav, type HttpRequest, type HttpResponse } from "./webdav";

const SAVE_DELAY_MS = 2000;

export default class SyncUpNotesPlugin extends Plugin {
	settings: SyncUpSettings = { ...DEFAULT_SETTINGS, baseline: {}, retries: {}, renames: [] };
	private serverResume = false;
	private statusEl: HTMLElement | null = null;
	private saveTimer: number | null = null;
	private intervalTimer: number | null = null;
	private applyingPath?: string;
	private changed = new Set<string>();
	private savedDuringSync = new Set<string>();
	private installed = new Set<string>();
	private awaitingIndex = new Set<string>();
	private retryPending = false;
	private running = false;
	private queued = false;
	private viewReady = false;
	private applyingView = false;
	private publishingView = false;
	private lastSnapshot = "";
	private lastWritten = 0;
	private lastApplied = 0;
	private holdPublishUntil = 0;

	async onload() {
		await this.loadSettings();
		this.statusEl = this.addStatusBarItem();
		this.setStatus("SyncUp");
		this.addSettingTab(new SyncUpSettingTab(this.app, this));
		this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.sync() });
		this.registerEvent(this.app.vault.on("create", (file) => this.onVaultChange(file.path)));
		this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultChange(file.path)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultChange(file.path)));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => void this.noteRename(file.path, oldPath)));
		this.registerEvent(this.app.workspace.on("editor-change", (_editor, info) => {
			if (this.running && info.file) this.changed.add(info.file.path);
		}));
		this.armInterval();
		this.app.workspace.onLayoutReady(() => {
			this.registerInterval(window.setInterval(() => void this.publishExplorer(), 1000));
		});
		if (this.settings.syncOnStartup) void this.sync();
	}

	onunload() {
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		if (this.intervalTimer !== null) window.clearInterval(this.intervalTimer);
	}

	async loadSettings() {
		const stored = await this.loadData();
		this.settings = { ...DEFAULT_SETTINGS, ...(stored ?? {}), baseline: stored?.baseline ?? {}, retries: stored?.retries ?? {}, renames: stored?.renames ?? [] };
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.armInterval();
	}

	armInterval() {
		if (this.intervalTimer !== null) window.clearInterval(this.intervalTimer);
		const minutes = this.settings.intervalMinutes;
		if (minutes <= 0) {
			this.intervalTimer = null;
			return;
		}
		this.intervalTimer = window.setInterval(() => void this.sync(), minutes * 60_000);
	}

	sync(): Promise<void> {
		if (this.running) {
			this.queued = true;
			return Promise.resolve();
		}
		this.running = true;
		return this.syncOnce()
			.catch((error: unknown) => {
				this.setStatus("SyncUp · failed");
				new Notice(`SyncUp Notes: ${failureText(error)}`);
			})
			.finally(() => {
				this.running = false;
				if (this.queued) {
					this.queued = false;
					void this.sync();
				}
			});
	}

	private async syncOnce() {
		if (!this.settings.username || !this.settings.password) {
			this.setStatus("SyncUp · sign in");
			return;
		}
		let aligned = false;
		try {
			aligned = await this.syncVault();
		} finally {
			if (aligned) {
				await this.pullView();
				this.viewReady = true;
			}
		}
	}

	private async syncVault(): Promise<boolean> {
		this.setStatus("SyncUp · listing");
		const dav = new WebDav((request) => this.http(request), this.settings);
		const listing = await dav.list();
		this.serverResume = listing.resume;
		const remote = listing.files;
		this.changed.clear();
		this.savedDuringSync.clear();
		this.installed.clear();
		// Do not plan an upload (or a remote deletion) from a stale or absent
		// TFile after a delayed filesystem notification.
		for (const path of this.awaitingIndex) {
			const disk = await this.app.vault.adapter.stat(path);
			const file = this.app.vault.getAbstractFileByPath(path);
			if (disk || file) {
				if (!disk || !(file instanceof TFile) || !matchesStat(file.stat, disk)) {
					this.setStatus("SyncUp · waiting for vault");
					return false;
				}
				const entry = this.settings.baseline[path];
				if (entry && matchesStat(entry, file.stat)) entry.mtime = file.stat.mtime;
			}
			this.awaitingIndex.delete(path);
		}
		const local = this.localFiles();
		if (pathsDiffer(local, remote)) {
			this.setStatus("SyncUp · paths differ");
			new Notice("SyncUp Notes: this vault and the server folder don't match, so nothing was changed.");
			return false;
		}
		// A mobile app may be suspended after the server commits but before
		// the PUT response arrives. SyncUp file ETags are SHA-256 of the bytes.
		const pending = this.settings.pendingNotes;
		if (pending && Object.keys(pending).length) {
			for (const file of remote) {
				const sent = pending[file.path];
				if (sent && sent.etag === file.etag && sent.size === file.size && this.app.vault.getAbstractFileByPath(file.path) instanceof TFile) {
					// Recheck even a same-length edit within one filesystem clock tick.
					this.settings.baseline[file.path] = { ...sent, mtime: -1 };
				}
			}
			delete this.settings.pendingNotes;
			await this.saveData(this.settings);
		}
		const revisions = listing.revisions ? new NoteRevisions(dav, remote, this.settings, () => this.saveData(this.settings)) : undefined;
		const io = this.vaultIO(dav, local, revisions);
		if (revisions) {
			try {
				await revisions.recover(this.settings.baseline, io, local);
			} catch (error) {
				if (!(error instanceof SyncYield)) throw error;
				this.onVaultChange();
				return false;
			}
		}
		const renames = this.settings.renames ?? [];
		const baseline = this.settings.baseline;
		const actions = planSync({
			local,
			remote,
			baseline,
			fileLimit: listing.fileLimit,
			attempts: this.settings.retries,
			overLimit: this.settings.overLimit,
			renames,
		});
		const deletes = deleteCount(actions);
		if (deletes > 25) {
			this.setStatus(`SyncUp · held ${deletes} deletes`);
			new Notice(`SyncUp Notes: stopped before deleting ${deletes} files.`);
			return true;
		}
		const before = JSON.stringify(this.settings.baseline);
		const beforeLimit = JSON.stringify(this.settings.overLimit ?? null);
		const result = await execute(actions, io, this.settings.baseline, (update) => this.showProgress(update), async (baseline) => {
			this.settings.baseline = baseline;
			// A verification GET can confirm a PUT even when the response was lost.
			const pending = this.settings.pendingNotes;
			if (pending) {
				for (const path of Object.keys(pending)) {
					if (baseline[path]?.etag === pending[path].etag) delete pending[path];
				}
			}
			await this.saveData(this.settings);
		}, () => this.queued);
		this.settings.baseline = result.baseline;
		for (const path of this.savedDuringSync) {
			const entry = result.baseline[path];
			if (entry && !await this.isDelayedWriteEvent(path, entry)) entry.mtime = -1;
		}
		const succeeded = !result.yielded && !result.abort && result.errors.length === 0;
		const current = this.settings.renames ?? [];
		const changedDuring = JSON.stringify(current) !== JSON.stringify(renames);
		const kept = changedDuring ? current : retainRenames({ renames, actions, succeeded, local, remote, baseline });
		const renamesChanged = JSON.stringify(kept) !== JSON.stringify(renames);
		this.settings.renames = kept;
		const parked = actions.filter((action) => action.type === "parked").map((action) => action.path);
		const remembered = nextOverLimit(result.fileLimit ?? listing.fileLimit, parked, result.skipped, this.settings.overLimit);
		if (remembered) this.settings.overLimit = remembered;
		if (JSON.stringify(result.baseline) !== before || JSON.stringify(this.settings.overLimit ?? null) !== beforeLimit || renamesChanged) await this.saveData(this.settings);
		if (result.abort === "auth") {
			this.setStatus("SyncUp · failed");
			new Notice("SyncUp Notes: check the email and application password");
			return true;
		}
		if (result.abort === "quota") {
			this.setStatus("SyncUp · storage full");
			new Notice("SyncUp Notes: storage is full");
			return true;
		}
		if (result.conflicts.length === 1) {
			const name = result.conflicts[0].split("/").pop() || result.conflicts[0];
			new Notice(`SyncUp Notes: kept your edit as ${name}`);
		} else if (result.conflicts.length > 1) {
			new Notice(`SyncUp Notes: kept ${result.conflicts.length} edits next to the newer server copies`);
		}
		if (result.skipped.length > 0) {
			const limit = result.fileLimit ?? listing.fileLimit;
			new Notice(`SyncUp Notes: ${overLimitNotice(result.skipped, limit)}`);
		}
		const paused = this.noteFailures(result.failed, result.transferred);
		if (result.errors.length > 0 && !paused) {
			this.setStatus("SyncUp · failed");
			new Notice(`SyncUp Notes: ${result.errors[0]}`);
			return true;
		}
		if (result.yielded) {
			if (!this.queued && !this.retryPending) {
				this.retryPending = true;
				this.onVaultChange();
			}
			this.setStatus("SyncUp · pending");
			return false;
		}
		this.retryPending = false;
		this.setStatus("SyncUp · up to date");
		return true;
	}

	private localFiles(): LocalFile[] {
		return this.app.vault.getFiles().map((file) => ({ path: file.path, size: file.stat.size, mtime: file.stat.mtime }));
	}

	private vaultIO(dav: WebDav, local: LocalFile[], revisions?: NoteRevisions): SyncIO {
		const planned = new Map(local.map(file => [file.path, file]));
		const assertCurrent = async (path: string) => {
			const expected = planned.get(path);
			const current = this.app.vault.getAbstractFileByPath(path);
			if (this.changed.has(path)) throw new SyncYield();
			const diskStat = await this.app.vault.adapter.stat(path);
			if (this.changed.has(path)) throw new SyncYield();
			if (!current && !expected && !diskStat) return;
			if (!diskStat || !expected || !matchesStat(expected, diskStat)) throw new SyncYield();
			if (!(current instanceof TFile) || current.stat.size !== expected.size || current.stat.mtime !== expected.mtime) throw new SyncYield();

			// A mobile editor can be ahead of the vault even before the listing starts.
			const views = this.app.workspace.getLeavesOfType("markdown").map(leaf => leaf.view)
				.filter((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === path);
			if (views.length) {
				const disk = (await this.app.vault.read(current)).replace(/\r\n/g, "\n");
				if (this.changed.has(path) || views.some(view => view.getViewData().replace(/\r\n/g, "\n") !== disk)) throw new SyncYield();
			}
		};
		const root = this.streamRoot();
		return {
			assertCurrent,
			revisions,
			read: (path) => this.readFile(path),
			write: (path, body) => this.writeFile(path, body, () => assertCurrent(path)),
			removeLocal: async (path) => {
				await assertCurrent(path);
				return this.removeFile(path);
			},
			put: async (path, body, match) => {
				const file = planned.get(path);
				if (!file || !/\.md$/i.test(path) || !globalThis.crypto?.subtle) return dav.put(path, body, match);
				const hash = await crypto.subtle.digest("SHA-256", copyBuffer(body));
				const etag = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
				const pending = this.settings.pendingNotes ??= {};
				pending[path] = { size: body.length, mtime: file.mtime, etag };
				await this.saveData(this.settings);
				const result = await dav.put(path, body, match);
				delete pending[path];
				return result;
			},
			get: (path) => dav.get(path),
			removeRemote: (path) => dav.remove(path),
			move: async (from, to) => {
				await dav.move(from, to);
				await revisions?.moved(from, to);
			},
			stat: async (path) => this.statFile(path),
			streamPut: root ? (path, match) => this.streamPut(dav, root, path, match) : undefined,
			streamGet: root ? (path, file) => this.streamGet(dav, root, path, file, () => assertCurrent(path)) : undefined,
			pull: root ? undefined : (path, file) => this.pullFile(dav, path, file, () => assertCurrent(path)),
		};
	}

	private streamRoot(): { modules: NodeModules; base: string } | null {
		if (!Platform.isDesktopApp) return null;
		const adapter = this.app.vault.adapter as { getBasePath?: () => string };
		if (typeof adapter.getBasePath !== "function") return null;
		const modules = desktopModules();
		if (!modules) return null;
		return { modules, base: adapter.getBasePath() };
	}

	private async streamPut(dav: WebDav, root: { modules: NodeModules; base: string }, vaultPath: string, match?: string): Promise<{ etag: string }> {
		const headers: Record<string, string> = { Authorization: dav.authHeader() };
		if (match) headers["If-Match"] = `"${match}"`;
		const etag = await streamUpload(root.modules, vaultFile(root.modules, root.base, vaultPath), dav.fileURL(vaultPath), headers, this.serverResume);
		return { etag };
	}

	private async streamGet(dav: WebDav, root: { modules: NodeModules; base: string }, vaultPath: string, file: { etag: string; size: number }, guard: () => Promise<void>): Promise<{ size: number; mtime: number; etag: string }> {
		this.applyingPath = vaultPath;
		const partial = partialFile(root.modules, root.base, vaultPath);
		try {
			const offset = preparePartial(root.modules, partial, file.etag, file.size);
			let expectedSize = file.size;
			const etag = await streamDownload(
				root.modules,
				vaultFile(root.modules, root.base, vaultPath),
				partial,
				dav.fileURL(vaultPath),
				{ Authorization: dav.authHeader() },
				offset,
				async () => {
					expectedSize = root.modules.fs.statSync(partial).size;
					await guard();
				},
			);
			forgetPartialMeta(root.modules, partial);
			return { ...await this.installedStat(vaultPath, expectedSize), etag };
		} finally {
			this.applyingPath = undefined;
		}
	}

	private async pullFile(dav: WebDav, vaultPath: string, file: { etag: string; size: number }, guard: () => Promise<void>): Promise<{ size: number; mtime: number; etag: string }> {
		const adapter = this.app.vault.adapter;
		if (typeof adapter.appendBinary !== "function") throw new Error("update Obsidian to resume a large download");
		const partial = partialPath(vaultPath);
		const metaPath = partialMetaPath(vaultPath);
		await this.adapterParents(partial);
		const meta = await readPartialMeta(adapter, metaPath);
		const have = (await adapter.stat(partial))?.size ?? 0;
		const offset = keptBytes(meta, have, file.etag, file.size);
		if (offset === 0 && have > 0) await adapter.remove(partial);
		await adapter.write(metaPath, JSON.stringify({ etag: file.etag, size: file.size, offset }));
		const done = await pullChunks({
			size: file.size,
			offset,
			fetchRange: (start, end) => dav.getRange(vaultPath, start, end),
			stop: () => this.queued,
			writeAt: async (at, body) => {
				const bytes = copyBuffer(body);
				if (at === 0) await adapter.writeBinary(partial, bytes);
				else await adapter.appendBinary(partial, bytes);
				await adapter.write(metaPath, JSON.stringify({ etag: file.etag, size: file.size, offset: at + body.byteLength }));
			},
		});
		if (!done) throw new SyncYield();
		this.applyingPath = vaultPath;
		try {
			await this.ensureParents(vaultPath);
			const exists = await adapter.exists(vaultPath);
			await guard();
			if (exists) await adapter.remove(vaultPath);
			await adapter.rename(partial, vaultPath);
			if (await adapter.exists(metaPath)) await adapter.remove(metaPath);
			return { ...await this.installedStat(vaultPath, file.size), etag: file.etag };
		} finally {
			this.applyingPath = undefined;
		}
	}

	private async adapterParents(path: string): Promise<void> {
		const adapter = this.app.vault.adapter;
		for (const folder of parentFolders(path)) {
			if (await adapter.exists(folder)) continue;
			try {
				await adapter.mkdir(folder);
			} catch (error) {
				if (await adapter.exists(folder)) continue;
				throw error;
			}
		}
	}

	private async readFile(path: string): Promise<Uint8Array> {
		const file = this.file(path);
		return new Uint8Array(await this.app.vault.readBinary(file));
	}

	private async writeFile(path: string, body: Uint8Array, guard: () => Promise<void>): Promise<{ size: number; mtime: number }> {
		const data = copyBuffer(body);
		if (!this.app.vault.getAbstractFileByPath(path)) await this.ensureParents(path);
		await guard();
		this.applyingPath = path;
		try {
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (existing instanceof TFile) await this.app.vault.modifyBinary(existing, data);
			else await this.app.vault.createBinary(path, data);
			return await this.installedStat(path, body.length, body);
		} finally {
			this.applyingPath = undefined;
		}
	}

	// A rename can finish before Obsidian updates the existing TFile. Never
	// attach the new server ETag to the previous file's cached metadata.
	private async installedStat(path: string, size: number, body?: Uint8Array) {
		const disk = await this.app.vault.adapter.stat(path);
		if (!disk || disk.type !== "file") throw new SyncYield();
		let mtime = disk.mtime;
		for (let attempt = 0; attempt < 10; attempt++) {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile && matchesStat(file.stat, disk)) {
				mtime = file.stat.mtime;
				break;
			}
			if (attempt === 9) this.awaitingIndex.add(path);
			else await new Promise(resolve => setTimeout(resolve, 100));
		}
		// Keep the incoming revision as the parent if another save landed
		// during installation. A late watcher alone is not a local edit.
		const verify = body && size <= CHUNK_BYTES && /\.md$/i.test(path);
		if (size === disk.size && (!verify || await this.matchesBody(path, body))) {
			this.installed.add(path);
			return { size, mtime };
		}
		this.onVaultChange();
		return { size, mtime: -1 };
	}

	private async matchesBody(path: string, body: Uint8Array) {
		const actual = new Uint8Array(await this.app.vault.adapter.readBinary(path));
		return actual.length === body.length && actual.every((byte, i) => byte === body[i]);
	}

	private async isDelayedWriteEvent(path: string, entry: BaselineEntry): Promise<boolean> {
		if (entry.size > CHUNK_BYTES || !this.installed.has(path) || !/\.md$/i.test(path) || !globalThis.crypto?.subtle) return false;
		try {
			const file = this.file(path);
			if (!matchesStat(file.stat, entry)) return false;
			const digest = await crypto.subtle.digest("SHA-256", await this.app.vault.readBinary(file));
			return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") === entry.etag;
		} catch {
			return false;
		}
	}

	private async removeFile(path: string): Promise<void> {
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (!(existing instanceof TFile)) return;
		this.applyingPath = path;
		try {
			await this.app.vault.trash(existing, true);
		} finally {
			this.applyingPath = undefined;
		}
	}

	private async ensureParents(path: string): Promise<void> {
		for (const folder of parentFolders(path)) {
			const existing = this.app.vault.getAbstractFileByPath(folder);
			if (existing instanceof TFolder) continue;
			if (existing) throw new Error(`not a folder: ${folder}`);
			try {
				await this.app.vault.createFolder(folder);
			} catch (error) {
				const created = this.app.vault.getAbstractFileByPath(folder);
				if (created instanceof TFolder) continue;
				throw error;
			}
		}
	}

	private statFile(path: string): { size: number; mtime: number } {
		const file = this.file(path);
		return { size: file.stat.size, mtime: file.stat.mtime };
	}

	private file(path: string): TFile {
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (!(existing instanceof TFile)) throw new Error(`missing ${path}`);
		return existing;
	}

	private async http(request: HttpRequest): Promise<HttpResponse> {
		const response = await requestUrl({
			url: request.url,
			method: request.method,
			headers: request.headers,
			body: request.body ? copyBuffer(request.body) : undefined,
			throw: false,
		});
		return { status: response.status, headers: response.headers, body: new Uint8Array(response.arrayBuffer) };
	}

	private async pullView() {
		let text: string;
		try {
			const got = await this.dav().get(VIEW_PATH);
			text = new TextDecoder().decode(got.body);
		} catch (error) {
			if (missing(error)) return;
			throw error;
		}
		const state = parseView(text);
		if (!state || state.updated <= this.lastApplied || state.updated === this.lastWritten) return;
		await this.applyView(state);
		await this.writeLocalView(text);
	}

	private async applyView(state: ViewState) {
		this.applyingView = true;
		this.holdPublishUntil = Date.now() + 600;
		try {
			syncFolders(this.folders(), state.expanded);
			await this.openNote(state.file);
			this.lastApplied = state.updated;
			this.lastWritten = state.updated;
		} finally {
			this.applyingView = false;
		}
		const timer = window.setTimeout(() => {
			if (this.lastApplied !== state.updated) return;
			syncFolders(this.folders(), state.expanded);
			const file = this.app.workspace.getActiveFile()?.path || state.file;
			this.lastSnapshot = snapshot(openFolders(this.folders()), file);
		}, 250);
		this.register(() => window.clearTimeout(timer));
	}

	private async publishExplorer() {
		if (!this.viewReady || this.applyingView || this.publishingView || Date.now() < this.holdPublishUntil) return;
		const expanded = openFolders(this.folders());
		const file = this.app.workspace.getActiveFile()?.path ?? "";
		const snap = snapshot(expanded, file);
		if (snap === this.lastSnapshot) return;
		const next: ViewState = { v: 1, expanded, file, updated: Date.now() };
		try {
			await this.writeView(next);
		} catch {
			return;
		}
		this.lastSnapshot = snap;
		this.lastWritten = next.updated;
		this.lastApplied = next.updated;
	}

	private folders(): FolderToggle[] {
		const leaf = this.app.workspace.getLeavesOfType("file-explorer")[0];
		const items = (leaf?.view as { fileItems?: Record<string, ExplorerItem> } | undefined)?.fileItems;
		if (!items) return [];
		const folders: FolderToggle[] = [];
		for (const item of Object.values(items)) {
			const setCollapsed = item?.setCollapsed;
			if (!(item?.file instanceof TFolder) || typeof setCollapsed !== "function") continue;
			folders.push({
				path: item.file.path,
				collapsed: !!item.collapsed,
				setCollapsed: (collapsed) => setCollapsed(collapsed),
			});
		}
		return folders;
	}

	private async openNote(path: string) {
		if (!path) return;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		if (this.app.workspace.getActiveFile()?.path === path) return;
		const leaf = this.app.workspace.getMostRecentLeaf() ?? this.app.workspace.getLeaf(false);
		await leaf.openFile(file, { active: false });
	}

	private dav(): WebDav {
		return new WebDav((request) => this.http(request), this.settings);
	}

	private async writeView(state: ViewState) {
		const text = encodeView(state);
		this.publishingView = true;
		try {
			await this.writeLocalView(text);
			await this.dav().put(VIEW_PATH, new TextEncoder().encode(text));
		} finally {
			this.publishingView = false;
		}
	}

	private async writeLocalView(text: string) {
		const adapter = this.app.vault.adapter;
		this.applyingPath = VIEW_PATH;
		try {
			if (!(await adapter.exists(".syncup"))) await adapter.mkdir(".syncup");
			await adapter.write(VIEW_PATH, text);
		} finally {
			this.applyingPath = undefined;
		}
	}

	private async noteRename(path: string, oldPath: string) {
		if (ignored(path) || ignored(oldPath)) return;
		this.settings.renames = rememberRename(this.settings.renames ?? [], oldPath, path);
		await this.saveSettings();
		if (this.running) this.queued = true;
		this.onVaultChange(path, oldPath);
	}

	private onVaultChange(path?: string, oldPath?: string) {
		if (path && this.running) this.changed.add(path);
		if (path && path === this.applyingPath) return;
		if (path && this.running) this.savedDuringSync.add(path);
		if (!this.settings.syncOnSave) return;
		if ((path && ignored(path)) || (oldPath && ignored(oldPath))) return;
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.sync();
		}, SAVE_DELAY_MS);
	}

	private noteFailures(failed: { path: string; key: string }[], transferred: string[]): boolean {
		const retries: Record<string, TransferAttempt> = { ...this.settings.retries };
		let changed = false;
		let paused = false;
		let retrying = false;
		for (const path of transferred) {
			if (!retries[path]) continue;
			delete retries[path];
			changed = true;
		}
		for (const fail of failed) {
			const prior = retries[fail.path];
			const attempts = prior && prior.key === fail.key ? prior.attempts + 1 : 1;
			retries[fail.path] = { attempts, key: fail.key };
			changed = true;
			if (attempts < MAX_TRANSFER_ATTEMPTS) {
				retrying = true;
				continue;
			}
			paused = true;
			const name = fail.path.split("/").pop() || fail.path;
			new Notice(`SyncUp Notes: stopped retrying ${name} after ${MAX_TRANSFER_ATTEMPTS} failed attempts. It will try again when the file changes.`);
		}
		if (changed) {
			this.settings.retries = retries;
			void this.saveSettings();
		}
		return paused && !retrying;
	}

	private showProgress(update: SyncProgress) {
		const name = update.action.path.split("/").pop() ?? update.action.path;
		this.setStatus(`SyncUp · ${update.done}/${update.total} ${name}`);
	}

	private setStatus(text: string) {
		if (this.statusEl) this.statusEl.setText(text);
	}
}

async function readPartialMeta(adapter: { exists(path: string): Promise<boolean>; read(path: string): Promise<string> }, path: string): Promise<{ etag?: string; size?: number } | null> {
	try {
		if (!(await adapter.exists(path))) return null;
		const parsed = JSON.parse(await adapter.read(path)) as { etag?: string; size?: number };
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function copyBuffer(body: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(body.byteLength);
	copy.set(body);
	return copy.buffer;
}

function missing(error: unknown): boolean {
	return error instanceof Error && error.message === "webdav 404";
}

function failureText(error: unknown): string {
	if (error instanceof AuthError) return "check the email and application password";
	if (error instanceof QuotaError) return "storage is full";
	if (error instanceof TooLargeError) return "a file is too large for the server";
	return error instanceof Error ? error.message : "sync failed";
}

function matchesStat(a: { size: number; mtime: number }, b: { size: number; mtime: number }) {
	return a.size === b.size && Math.round(a.mtime) === Math.round(b.mtime);
}
