import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { officePreview, textPage } from "../src/documentPreview.ts";

test("UTF-8 pages join cleanly and search crosses the bounded scan window", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "arcex-pages-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.log");
  const start = "a".repeat(65535) + "🪐end";
  await writeFile(file, start + "b".repeat(8 * 1024 * 1024 - Buffer.byteLength(start) - 2) + "target");
  const first = await textPage(file, 0);
  const second = await textPage(file, first.end);
  assert.ok((first.text + second.text).startsWith(start));
  const match = await textPage(file, 0, "target");
  assert.equal(match.text, "target");
  assert.equal(match.search?.next, match.size);
  assert.equal((await textPage(file, 0, "absent")).search?.next, 8 * 1024 * 1024);
});

function archive(filename: string, xml: string) {
  const name = Buffer.from(filename);
  const bytes = Buffer.from(xml);
  const packed = deflateRawSync(bytes);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(bytes), 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(bytes.length, 22);
  local.writeUInt16LE(name.length, 26);
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50);
  local.copy(directory, 6, 4, 30);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + packed.length, 16);
  return Buffer.concat([local, name, packed, directory, name, end]);
}

test("Office extraction accepts known XML parts and refuses traversal, DTD and excessive inflation", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "arcex-office-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preview = async (ext: string, part: string, xml: string) => {
    const file = path.join(dir, "sample." + ext);
    const data = archive(part, xml);
    await writeFile(file, data);
    return officePreview(file, data.length);
  };
  for (const [ext, part] of [["docx", "word/document.xml"], ["xlsx", "xl/worksheets/sheet1.xml"], ["pptx", "ppt/slides/slide1.xml"]]) {
    assert.equal((await preview(ext, part, "<p>safe</p>")).parts[0]?.xml, "<p>safe</p>");
  }
  await assert.rejects(preview("docx", "../word/document.xml", "<p/>"), /No readable/);
  await assert.rejects(preview("docx", "word/document.xml", "<!DOCTYPE p><p/>"), /markup/);
  await assert.rejects(preview("docx", "word/document.xml", "x".repeat(100000)), /expansion/);
});
