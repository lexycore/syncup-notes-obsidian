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
	await assert.rejects(journal.put(path, bytes("C")), { name: "SyncYield" });
	const middle = state.pendingRevisions![path][0].id;
	await journal.recover({ [path]: initial });
	await assert.rejects(journal.put(path, bytes("F")), { name: "SyncYield" });
	const restarted = new NoteRevisions(dav, [file("C", middle)], state, async () => {});
	const baseline = { [path]: initial };
	await restarted.recover(baseline);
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
	await assert.rejects(journal.put(path, bytes("C")), /offline/);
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
