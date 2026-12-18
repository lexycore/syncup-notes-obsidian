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
