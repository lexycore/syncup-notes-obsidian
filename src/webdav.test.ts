import assert from "node:assert/strict";
import test from "node:test";
import { AuthError, ConflictError, QuotaError, TooLargeError, WebDav, filesFromPropfind, type HttpResponse } from "./webdav.ts";

const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
<d:response><d:href>/webdav/alkov/</d:href><d:propstat><d:prop>
<d:displayname></d:displayname><d:resourcetype><d:collection/></d:resourcetype>
<d:getlastmodified>Sun, 18 Oct 2026 09:10:00 GMT</d:getlastmodified><d:getetag>&quot;root&quot;</d:getetag>
</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/webdav/alkov/notes/hello%20world.md</d:href><d:propstat><d:prop>
<d:displayname>hello world.md</d:displayname><d:getcontentlength>12</d:getcontentlength>
<d:getcontenttype>text/markdown</d:getcontenttype><d:resourcetype></d:resourcetype>
<d:getlastmodified>Sun, 18 Oct 2026 09:11:00 GMT</d:getlastmodified><d:getetag>&quot;abc&quot;</d:getetag>
</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/webdav/alkov/dir/</d:href><d:propstat><d:prop>
<d:resourcetype><d:collection/></d:resourcetype>
<d:getlastmodified>Sun, 18 Oct 2026 09:11:00 GMT</d:getlastmodified><d:getetag>&quot;dir&quot;</d:getetag>
</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

test("propfind keeps files under the remote folder", () => {
	const files = filesFromPropfind(xml, "/webdav/alkov");
	assert.deepEqual(files, [{
		path: "notes/hello world.md",
		size: 12,
		mtime: Date.parse("Sun, 18 Oct 2026 09:11:00 GMT"),
		etag: "abc",
	}]);
});

test("list sends one infinity propfind with basic auth", async () => {
	const seen: { method: string; url: string; headers: Record<string, string> }[] = [];
	const dav = new WebDav(async (request) => {
		seen.push({ method: request.method, url: request.url, headers: request.headers });
		return text(207, xml);
	}, { server: "https://syncup.ru/webdav/", folder: "alkov", username: "a@b.c", password: "secret" });
	const listing = await dav.list();
	assert.equal(listing.files.length, 1);
	assert.equal(listing.fileLimit, undefined);
	assert.equal(seen[0].method, "PROPFIND");
	assert.equal(seen[0].url, "https://syncup.ru/webdav/alkov/");
	assert.equal(seen[0].headers.Depth, "infinity");
	assert.equal(seen[0].headers.Authorization, `Basic ${btoa("a@b.c:secret")}`);
});

test("put and delete use the encoded vault path", async () => {
	const seen: { method: string; url: string; body?: Uint8Array; headers: Record<string, string> }[] = [];
	const dav = new WebDav(async (request) => {
		seen.push({ method: request.method, url: request.url, body: request.body, headers: request.headers });
		if (request.method === "GET") return { status: 200, headers: { etag: '"abc"' }, body: new Uint8Array([1, 2, 3]) };
		return { status: request.method === "PUT" ? 201 : 204, headers: { etag: '"def"' }, body: new Uint8Array() };
	}, { server: "https://syncup.ru/webdav", folder: "alkov", username: "a@b.c", password: "s" });
	const body = new Uint8Array([9]);
	const put = await dav.put("notes/hello world.md", body);
	assert.equal(put.etag, "def");
	assert.equal(seen[0].url, "https://syncup.ru/webdav/alkov/notes/hello%20world.md");
	assert.deepEqual(seen[0].body, body);
	const got = await dav.get("notes/hello world.md");
	assert.equal(got.etag, "abc");
	assert.deepEqual(got.body, new Uint8Array([1, 2, 3]));
	await dav.remove("notes/hello world.md");
	assert.equal(seen[2].method, "DELETE");
	await dav.move("_Archive/Ref", "_Archive/Reforma");
	assert.equal(seen[3].method, "MOVE");
	assert.equal(seen[3].url, "https://syncup.ru/webdav/alkov/_Archive/Ref");
	assert.equal(seen[3].headers.Destination, "https://syncup.ru/webdav/alkov/_Archive/Reforma");
	assert.equal(seen[3].headers.Overwrite, "F");
});

test("put sends the ancestor etag and a mismatch is a conflict", async () => {
	let calls = 0;
	const dav = new WebDav(async (request) => {
		calls += 1;
		assert.equal(request.headers["If-Match"], calls === 1 ? '"current"' : '"stale"');
		if (calls === 1) return { status: 204, headers: { etag: '"next"' }, body: new Uint8Array() };
		return text(412, "precondition failed");
	}, { server: "https://syncup.ru/webdav", folder: "alkov", username: "a@b.c", password: "s" });
	const put = await dav.put("a.md", new Uint8Array([1]), "current");
	assert.equal(put.etag, "next");
	await assert.rejects(dav.put("a.md", new Uint8Array([1]), "stale"), ConflictError);
});

test("a range download asks only for the next bytes", async () => {
	let range = "";
	const dav = new WebDav(async (request) => {
		range = request.headers.Range ?? "";
		return { status: 206, headers: { etag: '"e"' }, body: new Uint8Array([1, 2, 3]) };
	}, { server: "https://syncup.ru/webdav", folder: "", username: "a@b.c", password: "s" });
	const body = await dav.getRange("clip.mp4", 8, 10);
	assert.equal(range, "bytes=8-10");
	assert.equal(body.byteLength, 3);
});

test("auth, quota, and size errors are distinct", async () => {
	const dav = (status: number) => new WebDav(async () => text(status, "nope"), {
		server: "https://syncup.ru/webdav", folder: "", username: "a@b.c", password: "s",
	});
	await assert.rejects(dav(401).list(), AuthError);
	await assert.rejects(dav(507).put("a.md", new Uint8Array([1])), QuotaError);
	await assert.rejects(dav(413).put("a.md", new Uint8Array([1])), TooLargeError);
	const limited = new WebDav(async () => text(413, "too large", { "x-syncup-file-limit": "2147483648" }), {
		server: "https://syncup.ru/webdav", folder: "", username: "a@b.c", password: "s",
	});
	await assert.rejects(limited.put("clip.mp4", new Uint8Array([1])), (error: unknown) => {
		assert.ok(error instanceof TooLargeError);
		assert.equal(error.limit, 2 * 1024 * 1024 * 1024);
		return true;
	});
});

function text(status: number, body: string, headers: Record<string, string> = {}): HttpResponse {
	return { status, headers, body: new TextEncoder().encode(body) };
}

test("versioned notes advertise the base and join branches without uploading Markdown", async () => {
	const config = { server: "https://syncup.ru/webdav", folder: "alkov", username: "test", password: "test" };
	const dav = new WebDav(async req => {
		if (req.method === "PROPFIND") {
			return { ...text(207, xml.replace("<d:getcontentlength>", "<s:revision>C</s:revision><d:getcontentlength>")), headers: { "X-Syncup-Revisions": "1" } };
		}
		assert.equal(req.method, "POST");
		assert.equal(req.body, undefined);
		assert.equal(req.headers["If-Match"], '"abc"');
		assert.equal(req.headers["X-Syncup-Base"], "C");
		assert.equal(req.headers["X-Syncup-Merge"], "D");
		assert.equal(req.headers["X-Syncup-Merge-Base"], "A");
		return { status: 204, headers: { ETag: '"abc"', "X-Syncup-Revision": "E" }, body: new Uint8Array() };
	}, config);
	const listing = await dav.list();
	assert.equal(listing.revisions, true);
	assert.equal(listing.files[0].revision, "C");
	const result = await dav.put("note.md", new Uint8Array([99]), "abc", { id: "E", client: "phone", base: "C", merge: "D", mergeBase: "A" });
	assert.deepEqual(result, { etag: "abc", revision: "E" });
});

test("a missing revision acknowledgement is not success", async () => {
	const dav = new WebDav(async req => {
		assert.equal(req.headers["X-Syncup-Base"], "-");
		return text(201, "");
	}, { server: "https://syncup.ru/webdav", folder: "", username: "test", password: "test" });
	await assert.rejects(dav.put("note.md", new Uint8Array(), undefined, { id: "A", client: "phone", base: "" }), /unconfirmed/);
});

test("ancestry is valid only for the listed tip and the exact outstanding upload", async () => {
	const dav = new WebDav(async req => {
		assert.equal(req.method, "HEAD");
		assert.equal(req.headers["X-Syncup-Ancestor-Hash"], "hash");
		return { status: 200, headers: { "X-Syncup-Ancestor": "C", "X-Syncup-Revision": "D" }, body: new Uint8Array() };
	}, { server: "https://syncup.ru/webdav", folder: "", username: "test", password: "test" });
	assert.equal(await dav.hasAncestor("n.md", "D", "C", "hash"), true);
	assert.equal(await dav.hasAncestor("n.md", "E", "C", "hash"), false);
	assert.equal(await dav.hasAncestor("n.md", "D", "B", "hash"), false);
});
