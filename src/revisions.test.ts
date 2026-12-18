import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planSync } from "./plan.ts";
import { NoteRevisions, uuid7, type RevisionState } from "./revisions.ts";
import { execute, type SyncIO } from "./sync.ts";
import { ConflictError, type WebDav } from "./webdav.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const path = "note.md";
const file = (text: string, revision = uuid7()) => ({ path, revision, size: text.length, etag: hash(text), mtime: 1 });

test("a stale competing attempt does not discard an earlier upload still in flight", async () => {
	const initial = file("A");
	const state: RevisionState = {};
	const dav = {
		put: async () => { throw new ConflictError(); },
	} as unknown as WebDav;
	const journal = new NoteRevisions(dav, [initial], state, async () => {});
	await assert.rejects(journal.put(path, bytes("C"), { size: 1, mtime: 2 }), { name: "SyncYield" });
	const middle = state.pendingRevisions![path][0].id;
	await journal.recover({ [path]: initial }, {} as SyncIO, []);
	await assert.rejects(journal.put(path, bytes("F"), { size: 1, mtime: 3 }), { name: "SyncYield" });
	const restarted = new NoteRevisions(dav, [file("C", middle)], state, async () => {});
	const baseline = { [path]: initial };
	await restarted.recover(baseline, {} as SyncIO, []);
	assert.equal(baseline[path].revision, middle);
	assert.equal(state.pendingRevisions![path], undefined);
});

test("GET of another revision cannot acknowledge a timed-out PUT of identical bytes", async () => {
	const state: RevisionState = {};
	const dav = {
		put: async () => { throw new Error("offline"); },
		get: async () => ({ ...file("C"), body: bytes("C") }),
	} as unknown as WebDav;
	const journal = new NoteRevisions(dav, [file("A")], state, async () => {});
	await assert.rejects(journal.put(path, bytes("C"), { size: 1, mtime: 2 }), /offline/);
	assert.equal(state.pendingRevisions![path].length, 1);
});

for (const [mode, original, current] of [
	["first sync, same size", "", "B"],
	["local revert versus remote append", "A", "AX"],
	["independent remote insertion", "B", "XA"],
]) {
	test(mode + " preserves both divergent versions", async () => {
		const remote = file(current);
		const baseline = original ? { [path]: file(original) } : {};
		const local = [{ path, size: 1, mtime: 2 }];
		const actions = planSync({ local, remote: [remote], baseline });
		assert.equal(actions[0].type, "conflict");
		const notes = new Map([[path, "A"]]);
		const dav = {
			put: async (target, body, _match, write) => {
				assert.equal(target, "note (conflict).md");
				assert.equal(write.base, "");
				assert.equal(new TextDecoder().decode(body), "A");
				return { etag: hash("A"), revision: write.id };
			},
		} as unknown as WebDav;
		const io = {
			revisions: new NoteRevisions(dav, [remote], {}, async () => {}),
			read: async target => bytes(notes.get(target)!),
			get: async () => ({ ...remote, body: bytes(current) }),
			stat: async target => {
				if (!notes.has(target)) throw new Error("missing");
				return { size: notes.get(target)!.length, mtime: 2 };
			},
			write: async (target, body) => {
				notes.set(target, new TextDecoder().decode(body));
				return { size: body.length, mtime: 3 };
			},
		} as SyncIO;
		const result = await execute(actions, io, baseline);
		assert.deepEqual(result.errors, []);
		assert.deepEqual(result.conflicts, ["note (conflict).md"]);
		assert.equal(notes.get(path), current);
		assert.equal(notes.get("note (conflict).md"), "A");
		assert.equal(result.baseline[path].revision, remote.revision);
	});
}

for (const [mode, text, mtime, confirmed, expected] of [
	["confirmed ancestor", "C", 2, true, "download"],
	["unknown ancestor", "C", 2, false, "conflict"],
	["same stat, new bytes", "F", 2, true, "conflict"],
	["saved revert", "C", 3, true, "conflict"],
] as const) {
	test("an interrupted PUT followed by a newer server edit: " + mode, async () => {
		const initial = file("A");
		const tip = file("D");
		const sent = uuid7();
		const dav = {
			hasAncestor: async (...args) => {
				assert.deepEqual(args, [path, tip.revision, sent, hash("C")]);
				return confirmed;
			},
		} as unknown as WebDav;
		const state = { pendingRevisions: { [path]: [{ id: sent, base: initial.revision, client: uuid7(), etag: hash("C"), size: 1, mtime: 2 }] } };
		const journal = new NoteRevisions(dav, [tip], state, async () => {});
		const baseline = { [path]: initial };
		const local = [{ path, size: 1, mtime }];
		await journal.recover(baseline, { read: async () => bytes(text) } as SyncIO, local);
		assert.equal(planSync({ local, remote: [tip], baseline })[0].type, expected);
		if (expected === "download") assert.equal(baseline[path].revision, sent);
	});
}

for (const pending of [false, true]) {
	for (const pure of [false, true]) {
		test(`revision with same hash, pending=${pending}, pure metadata merge=${pure}`, async () => {
			const initial = file("A");
			const parent = file("C");
			const tip = file("C");
			const state = pending ? { pendingRevisions: { [path]: [{ id: parent.revision, base: initial.revision, client: uuid7(), etag: parent.etag, size: 1, mtime: 2 }] } } : {};
			const dav = {
				hasAncestor: async (...args) => {
					assert.deepEqual(args, [path, tip.revision, parent.revision, parent.etag, true]);
					return pure;
				},
			} as unknown as WebDav;
			const journal = new NoteRevisions(dav, [tip], state, async () => {});
			const baseline = { [path]: pending ? initial : parent };
			const local = [{ path, size: 1, mtime: 3 }];
			await journal.recover(baseline, { read: async () => bytes("F") } as SyncIO, local);
			assert.equal(planSync({ local, remote: [tip], baseline })[0].type, pure ? "upload" : "conflict");
			if (pure) assert.equal(baseline[path].revision, tip.revision);
		});
	}
}

test("an edit while the ancestry probe is in flight keeps the journal for a fresh plan", async () => {
	const initial = file("A");
	const tip = file("D");
	let text = "C";
	const dav = { hasAncestor: async () => { text = "F"; return true; } } as unknown as WebDav;
	const state = { pendingRevisions: { [path]: [{ id: uuid7(), base: initial.revision, client: uuid7(), etag: hash("C"), size: 1, mtime: 2 }] } };
	const journal = new NoteRevisions(dav, [tip], state, async () => {});
	const baseline = { [path]: initial };
	await assert.rejects(journal.recover(baseline, { read: async () => bytes(text) } as SyncIO, [{ path, size: 1, mtime: 2 }]), { name: "SyncYield" });
	assert.equal(state.pendingRevisions[path].length, 1);
	assert.equal(baseline[path], initial);
});

test("rapid edits received by an idle desktop never become six conflict copies", async () => {
	let disk = "start";
	let clock = 1;
	let baseline = { [path]: file(disk) };
	const copies: string[] = [];
	const writes: string[] = [];
	const sync = async (size: number) => {
		const text = "a".repeat(size);
		const tip = file(text);
		const local = [{ path, size: disk.length, mtime: clock }];
		const io = {
			revisions: new NoteRevisions({
				put: async (target, body, _match, write) => {
					writes.push(target);
					return { etag: hash(new TextDecoder().decode(body)), revision: write.id };
				},
			} as unknown as WebDav, [tip], {}, async () => {}),
			streamGet: async () => {
				// renameSync already changed disk but the watcher still exposes the old TFile.
				const cached = { size: disk.length, mtime: clock };
				disk = text;
				clock++;
				return { ...cached, etag: tip.etag };
			},
			read: async () => bytes(disk),
			stat: async target => {
				if (target !== path) throw new Error("missing");
				return { size: disk.length, mtime: clock };
			},
			get: async () => ({ ...tip, body: bytes(text) }),
			write: async (target, body) => {
				if (target !== path) {
					copies.push(target);
					return { size: body.length, mtime: clock };
				}
				disk = new TextDecoder().decode(body);
				return { size: body.length, mtime: ++clock };
			},
		} as SyncIO;
		const result = await execute(planSync({ local, remote: [tip], baseline }), io, baseline);
		baseline = result.baseline;
		assert.deepEqual(result.errors, []);
		assert.equal(disk, text);
	};
	for (const [first, next] of [[513, 522], [668, 679], [821, 844], [1289, 1309], [1545, 1572], [1828, 1821]]) {
		await sync(first);
		await sync(next);
	}
	assert.deepEqual(copies, []);
	assert.deepEqual(writes, []);
	assert.equal(baseline[path].size, disk.length);
	assert.equal(baseline[path].mtime, clock);
});

test("repair an old mismatched desktop checkpoint only with proof of the previous bytes", async () => {
	const prior = { ...file("ABC"), size: 2 };
	const tip = file("ABCD");
	const local = [{ path, size: 3, mtime: 3 }];
	for (const text of ["ABC", "ABX"]) {
		const baseline = { [path]: prior };
		const journal = new NoteRevisions({} as WebDav, [tip], {}, async () => {});
		await journal.recover(baseline, { read: async () => bytes(text) } as SyncIO, local);
		assert.equal(planSync({ local, remote: [tip], baseline })[0].type, text === "ABC" ? "download" : "conflict");
	}
});
