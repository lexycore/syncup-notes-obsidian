import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildSync } from "esbuild";

// Exercise the bundled plugin against a small mobile vault and WebDAV double.
class TFile {
	path = "note.md";
	stat = { size: 1, mtime: 1 };
}
class MarkdownView {}
const bundle = buildSync({
	entryPoints: ["src/main.ts"], bundle: true, write: false, platform: "node", format: "cjs", external: ["obsidian"],
}).outputFiles[0].text;
const mod = { exports: {} };
new Function("module", "require", bundle)(mod, () => ({
	TFile, MarkdownView, Plugin: class {}, PluginSettingTab: class {}, Platform: {}, Notice: class {},
}));
const Plugin = mod.exports.default;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function mobile() {
	const file = new TFile();
	let disk = "A";
	let remote = "A";
	let saved;
	const view = Object.assign(new MarkdownView(), { file, getViewData: () => disk });
	const puts: string[] = [];
	function edit(text: string) {
		disk = text;
		file.stat = { size: text.length, mtime: file.stat.mtime + 1 };
	}
	function open() {
		const plugin = new Plugin();
		plugin.settings = structuredClone(saved ?? {
			...plugin.settings, username: "test", password: "test", intervalMinutes: 0, syncOnSave: false,
			baseline: { "note.md": { ...file.stat, etag: hash("A") } },
		});
		plugin.saveData = async data => { saved = structuredClone(data); };
		plugin.app = {
			workspace: { getLeavesOfType: () => [{ view }] },
			vault: {
				adapter: {
					stat: async path => path === file.path ? { type: "file", ...file.stat } : null,
					readBinary: async () => new TextEncoder().encode(disk).buffer,
				},
				getFiles: () => [file],
				getAbstractFileByPath: path => path === file.path ? file : null,
				read: async () => disk,
				readBinary: async () => new TextEncoder().encode(disk).buffer,
				modifyBinary: async (_, data) => edit(new TextDecoder().decode(data)),
			},
		};
		plugin.http = async req => {
			if (req.method === "PROPFIND") {
				const xml = `<response><href>/webdav/note.md</href><getcontentlength>${remote.length}</getcontentlength><getetag>${hash(remote)}</getetag></response>`;
				return { status: 207, headers: {}, body: new TextEncoder().encode(xml) };
			}
			if (req.method === "PUT") {
				puts.push(req.headers["If-Match"]);
				remote = new TextDecoder().decode(req.body);
			}
			return { status: 200, headers: { etag: hash(remote) }, body: new TextEncoder().encode(remote) };
		};
		return plugin;
	}
	return { open, edit, view, puts, disk: () => disk, remote: () => remote, publish: text => { remote = text; } };
}

test("a mobile download waits for unsaved editor text before touching disk", async () => {
	const vault = mobile();
	const plugin = vault.open();
	vault.publish("AX");
	vault.view.getViewData = () => "AB";
	assert.equal(await plugin.syncVault(), false);
	assert.equal(vault.disk(), "A");
	assert.equal(plugin.settings.baseline["note.md"].etag, hash("A"));
	vault.view.getViewData = vault.disk;
	assert.equal(await plugin.syncVault(), true);
	assert.equal(vault.disk(), "AX");
});

test("a save during GET stops replacement even when the editor now matches disk", async () => {
	const vault = mobile();
	const plugin = vault.open();
	vault.publish("AX");
	const http = plugin.http;
	plugin.http = async req => {
		if (req.method === "GET") vault.edit("AB");
		return http(req);
	};
	assert.equal(await plugin.syncVault(), false);
	assert.equal(vault.disk(), "AB");
});

test("after offline PUT and restart, a rewritten draft builds on the confirmed server bytes", async () => {
	const vault = mobile();
	const plugin = vault.open();
	vault.edit("first draft");
	const http = plugin.http;
	plugin.http = async req => {
		const response = await http(req);
		if (req.method !== "PROPFIND") throw new Error("offline");
		return response;
	};
	await plugin.syncVault();
	assert.equal(vault.remote(), "first draft");
	vault.edit("rewritten");
	const restarted = vault.open();
	await restarted.syncVault();
	await vault.open().syncVault();
	assert.equal(vault.disk(), "rewritten");
	assert.equal(vault.remote(), "rewritten");
	assert.deepEqual(vault.puts, ['"' + hash("A") + '"', '"' + hash("first draft") + '"']);
	assert.deepEqual(Object.keys(restarted.settings.baseline), ["note.md"]);
});

test("same-size save during PUT is retried even with an unchanged filesystem timestamp", async () => {
	const vault = mobile();
	const plugin = vault.open();
	plugin.running = true;
	vault.edit("AB");
	const http = plugin.http;
	plugin.http = async req => {
		const response = await http(req);
		if (req.method === "PUT") {
			vault.edit("AC");
			plugin.app.vault.getFiles()[0].stat.mtime--;
			plugin.onVaultChange("note.md");
		}
		return response;
	};
	await plugin.syncVault();
	assert.equal(vault.remote(), "AB");
	await vault.open().syncVault();
	assert.equal(vault.remote(), "AC");
});

test("a confirming GET clears the pending upload before restart", async () => {
	const vault = mobile();
	const plugin = vault.open();
	vault.edit("AB");
	const http = plugin.http;
	plugin.http = async req => {
		const response = await http(req);
		if (req.method === "PUT") throw new Error("response lost");
		return response;
	};
	await plugin.syncVault();
	await vault.open().syncVault();
	assert.equal(vault.remote(), "AB");
	assert.equal(vault.puts.length, 1);
});

// A revision-aware server accepts only a write based on its current tip.
function versionedMobile() {
	const vault = mobile();
	let tip = "018f0000-0000-7000-8000-000000000001";
	const requests: { method: string; headers: Record<string, string>; body?: Uint8Array }[] = [];
	function open() {
		const plugin = vault.open();
		const http = plugin.http;
		plugin.http = async req => {
			requests.push(req);
			if (req.method === "PROPFIND") {
				const response = await http(req);
				response.headers["X-Syncup-Revisions"] = "1";
				const xml = new TextDecoder().decode(response.body).replace("</response>", `<s:revision>${tip}</s:revision></response>`);
				response.body = new TextEncoder().encode(xml);
				return response;
			}
			if (req.method === "PUT" || req.method === "POST") {
				assert.equal(req.headers["X-Syncup-Base"], tip);
				assert.equal(req.headers["If-Match"], '"' + hash(vault.remote()) + '"');
				tip = req.headers["X-Syncup-Revision"];
			}
			const response = await http(req);
			response.headers["X-Syncup-Revision"] = tip;
			return response;
		};
		return plugin;
	}
	return { ...vault, open, requests, tip: () => tip, publish: (text: string) => {
		tip = "018f0000-0000-7000-8000-000000000002";
		vault.publish(text);
	} };
}

test("only dispatched revisions survive a restart and a later save descends from the unacknowledged tip", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	await plugin.syncVault();
	const initial = vault.tip();
	vault.edit("B");
	vault.edit("C");
	const http = plugin.http;
	plugin.http = async req => {
		const response = await http(req);
		if (req.method !== "PROPFIND") throw new Error("offline");
		return response;
	};
	await plugin.syncVault();
	const middle = vault.tip();
	assert.match(middle, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
	assert.equal(plugin.settings.pendingRevisions["note.md"][0].id, middle);
	vault.edit("D");
	vault.edit("E");
	vault.edit("F");
	await vault.open().syncVault();
	await vault.open().syncVault();
	const puts = vault.requests.filter(req => req.method === "PUT");
	assert.deepEqual(puts.map(req => req.headers["X-Syncup-Base"]), [initial, middle]);
	assert.deepEqual(puts.map(req => new TextDecoder().decode(req.body)), ["C", "F"]);
	assert.equal(puts[0].headers["X-Syncup-Client"], puts[1].headers["X-Syncup-Client"]);
	assert.equal(vault.open().settings.baseline["note.md"].revision, vault.tip());
	assert.equal(vault.remote(), "F");
});

test("identical divergent branches join without transferring content", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	await plugin.syncVault();
	const initial = vault.tip();
	vault.edit("both");
	vault.publish("both");
	const other = vault.tip();
	await plugin.syncVault();
	await vault.open().syncVault();
	const operations = vault.requests.filter(req => req.method !== "PROPFIND");
	assert.equal(operations.length, 1);
	const [join] = operations;
	assert.equal(join.method, "POST");
	assert.equal(join.body, undefined);
	assert.equal(join.headers["X-Syncup-Base"], other);
	assert.equal(join.headers["X-Syncup-Merge-Base"], initial);
	assert.ok(join.headers["X-Syncup-Merge"]);
	assert.notEqual(join.headers["X-Syncup-Merge"], vault.tip());
	assert.equal(vault.open().settings.baseline["note.md"].revision, vault.tip());
});

test("stale revision write yields without touching the local note", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	vault.edit("local");
	const http = plugin.http;
	plugin.http = req => req.method === "PUT" ? { status: 412, headers: {}, body: new Uint8Array() } : http(req);
	assert.equal(await plugin.syncVault(), false);
	assert.equal(vault.disk(), "local");
	assert.equal(vault.remote(), "A");
	assert.deepEqual(plugin.settings.retries, {});
});

test("desktop downloads survive a stale TFile and a delayed modify event before the next server edit", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	plugin.running = true;
	plugin.streamRoot = () => ({});
	const obs = plugin.app.vault;
	const [file] = obs.getFiles();
	let physical = { type: "file", ...file.stat };
	obs.adapter.stat = async () => physical;
	const modify = obs.modifyBinary;
	obs.modifyBinary = async (target, bytes) => {
		const old = target.stat;
		await modify(target, bytes);
		const latest = target.stat;
		physical = { type: "file", size: latest.size, mtime: latest.mtime - 0.1 };
		target.stat = old;
		setTimeout(() => { target.stat = latest; }, 5);
	};
	const save = plugin.saveData;
	plugin.saveData = async data => {
		await save(data);
		plugin.onVaultChange(file.path);
	};
	await plugin.syncVault();
	for (const length of [513, 522, 668, 679]) {
		vault.publish("x".repeat(length));
		await plugin.syncVault();
		assert.equal(vault.disk().length, length);
		assert.equal(plugin.settings.baseline[file.path].mtime, file.stat.mtime);
		assert.equal(plugin.settings.baseline[file.path].size, length);
	}
	assert.deepEqual(vault.requests.filter(req => req.method !== "PROPFIND").map(req => req.method), ["GET", "GET", "GET", "GET"]);
});

test("a save not yet visible to Obsidian prevents replacing the disk file", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	await plugin.syncVault();
	vault.publish("AX");
	plugin.app.vault.adapter.stat = async () => ({ type: "file", size: 2, mtime: 2 });
	assert.equal(await plugin.syncVault(), false);
	assert.equal(vault.disk(), "A");
});

test("a real edit racing a same-length download stays dirty even in one filesystem tick", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	await plugin.syncVault();
	vault.publish("AX");
	const obs = plugin.app.vault;
	const modify = obs.modifyBinary;
	obs.modifyBinary = async (file, bytes) => {
		await modify(file, bytes);
		vault.edit("AB");
		file.stat.mtime--;
	};
	await plugin.syncVault();
	assert.equal(vault.disk(), "AB");
	assert.equal(plugin.settings.baseline["note.md"].mtime, -1);
	await plugin.syncVault();
	assert.equal(vault.remote(), "AB");
});

test("a watcher timeout keeps the real incoming stat and blocks stale upload planning", async () => {
	const vault = versionedMobile();
	const plugin = vault.open();
	await plugin.syncVault();
	const obs = plugin.app.vault;
	const [file] = obs.getFiles();
	const modify = obs.modifyBinary;
	let physical = file.stat;
	obs.adapter.stat = async () => ({ type: "file", ...physical });
	obs.modifyBinary = async (target, bytes) => {
		const old = target.stat;
		await modify(target, bytes);
		physical = target.stat;
		target.stat = old;
	};
	vault.publish("AA");
	await plugin.syncVault();
	assert.equal(plugin.settings.baseline["note.md"].mtime, physical.mtime);
	assert.equal(await plugin.syncVault(), false);
	file.stat = physical;
	assert.equal(await plugin.syncVault(), true);
	assert.equal(vault.requests.filter(req => req.method === "PUT").length, 0);
});
