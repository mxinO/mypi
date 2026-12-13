// extensions/file-guard.ts: edit and write refuse a file not read in this session, or changed since.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { FileVersions, guardTexts, resolveToolPath, versionOf } from "../extensions/file-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "mypi-guard-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("paths resolve as Pi's tools resolve them", () => {
	assert.equal(resolveToolPath("a/b.txt", "/w"), "/w/a/b.txt");
	assert.equal(resolveToolPath("@a/../b.txt", "/w"), "/w/b.txt");
	assert.equal(resolveToolPath("/x//y", "/w"), "/x/y");
	assert.equal(resolveToolPath("~", "/w"), homedir());
	assert.equal(resolveToolPath("~/n.txt", "/w"), join(homedir(), "n.txt"));
	assert.equal(resolveToolPath(pathToFileURL("/x/y z.txt").href, "/w"), "/x/y z.txt");
	assert.equal(resolveToolPath("a b", "/w"), "/w/a b");
});

test("a new file needs no read; an existing one does", () => {
	const versions = new FileVersions();
	const file = join(dir, "new.txt");
	assert.equal(versions.check(file, "write"), undefined);
	writeFileSync(file, "x");
	assert.equal(versions.check(file, "edit"), guardTexts.notRead(file, "edit"));
	assert.equal(versions.check(file, "write"), guardTexts.notRead(file, "write"));
	versions.saw(file);
	assert.equal(versions.check(file, "edit"), undefined);
});

test("a change after the last read or write is refused until the file is read again", () => {
	const versions = new FileVersions();
	const file = join(dir, "changed.txt");
	writeFileSync(file, "one\n");
	versions.saw(file);
	appendFileSync(file, "two\n");
	assert.equal(versions.check(file, "edit"), guardTexts.changed(file));
	versions.saw(file);
	assert.equal(versions.check(file, "edit"), undefined);
	// Same size, new time: still a change.
	writeFileSync(file, "ONE\nTWO\n");
	utimesSync(file, new Date(), new Date(Date.now() + 5000));
	assert.equal(versions.check(file, "write"), guardTexts.changed(file));
});

test("a replaced file (same content, new inode) counts as changed", () => {
	const versions = new FileVersions();
	const file = join(dir, "replaced.txt");
	writeFileSync(file, "same");
	versions.saw(file);
	rmSync(file);
	writeFileSync(join(dir, "filler.txt"), "keeps the old inode from coming back");
	writeFileSync(file, "same");
	assert.equal(versions.check(file, "edit"), guardTexts.changed(file));
});

test("a file read through a symlink may be edited by its real path, and the other way", () => {
	const versions = new FileVersions();
	const file = join(dir, "real.txt");
	const link = join(dir, "link.txt");
	writeFileSync(file, "x");
	symlinkSync(file, link);
	versions.saw(link);
	assert.equal(versions.check(file, "edit"), undefined);
	assert.equal(versions.check(link, "edit"), undefined);
});

test("each FileVersions is its own session", () => {
	const file = join(dir, "shared.txt");
	writeFileSync(file, "x");
	const one = new FileVersions();
	one.saw(file);
	assert.equal(new FileVersions().check(file, "edit"), guardTexts.notRead(file, "edit"));
});

test("a change made while a read ran is not taken as read", () => {
	const versions = new FileVersions();
	const file = join(dir, "raced.txt");
	writeFileSync(file, "old\n");
	const start = versionOf(file).version;
	appendFileSync(file, "changed during the read\n");
	versions.sawRead(file, start);
	assert.equal(versions.check(file, "edit"), guardTexts.changed(file));
	versions.sawRead(file, versionOf(file).version);
	assert.equal(versions.check(file, "edit"), undefined);
	// A file that did not exist when the read began is not taken as read.
	const late = join(dir, "late.txt");
	writeFileSync(late, "x");
	const fresh = new FileVersions();
	fresh.sawRead(late, undefined);
	assert.equal(fresh.check(late, "edit"), guardTexts.notRead(late, "edit"));
});

test("an edit that ran beside a read of the same file is not undone by the read's record", () => {
	const versions = new FileVersions();
	const file = join(dir, "beside.txt");
	writeFileSync(file, "a\n");
	versions.saw(file);
	const start = versionOf(file).version;
	appendFileSync(file, "the model's own edit\n");
	versions.saw(file);
	versions.sawRead(file, start);
	assert.equal(versions.check(file, "edit"), undefined);
});
