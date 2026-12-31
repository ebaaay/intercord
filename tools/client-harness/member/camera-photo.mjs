/* global document -- evaluated in Vesktop */
import assert from "node:assert/strict";

// What a phone writes into a picture: a text and the place, 52° 5' 26.52" N, 5° 7' 19.21" E.
const text = "Fixture holiday at 52.0907N 5.1220E";
export const filename = "fixture-holiday-0907.jpg";
const rational = (...values) => Buffer.from(new Uint32Array(values).buffer);
const latitude = rational(52, 1, 5, 1, 2652, 100), longitude = rational(5, 1, 7, 1, 1921, 100);
const secrets = [text, filename, latitude, longitude, "Exif\0\0"].map(value => Buffer.from(value));

function entry(tag, type, count, value) {
  const row = Buffer.alloc(12);
  row.writeUInt16LE(tag);
  row.writeUInt16LE(type, 2);
  row.writeUInt32LE(count, 4);
  if (typeof value === "number") row.writeUInt32LE(value, 8);
  else row.write(value, 8, "latin1");
  return row;
}
function directory(...entries) {
  const count = Buffer.alloc(2);
  count.writeUInt16LE(entries.length);
  return Buffer.concat([count, ...entries, Buffer.alloc(4)]);
}
function exif() {
  // Offsets count from the start of the TIFF header: 8 bytes, 30 for two entries, 54 for four, then the values.
  const [gps, values] = [38, 92], comment = Buffer.from(text + "\0");
  const tiff = Buffer.concat([Buffer.from("49492a0008000000", "hex"),
    directory(entry(0x010e, 2, comment.length, values + 48), entry(0x8825, 4, 1, gps)),
    directory(entry(1, 2, 2, "N"), entry(2, 5, 3, values), entry(3, 2, 2, "E"), entry(4, 5, 3, values + 24)),
    latitude, longitude, comment]);
  const body = Buffer.concat([Buffer.from("Exif\0\0"), tiff]), head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

// A JPEG with red edges around a middle square of this color, and with the place where it was taken.
export async function cameraPhoto(page, [red, green, blue]) {
  const encoded = await page.evaluate(color => {
    const canvas = Object.assign(document.createElement("canvas"), {width: 768, height: 576}), context = canvas.getContext("2d");
    context.fillStyle = "rgb(200 0 0)";
    context.fillRect(0, 0, 768, 576);
    context.fillStyle = color;
    context.fillRect(96, 0, 576, 576);
    return canvas.toDataURL("image/jpeg", 0.95).split(",")[1];
  }, `rgb(${red} ${green} ${blue})`);
  const plain = Buffer.from(encoded, "base64");
  assert.equal(plain.readUInt16BE(0), 0xffd8);
  const buffer = Buffer.concat([plain.subarray(0, 2), exif(), plain.subarray(2)]);
  assert.equal(traces(buffer).length, secrets.length - 1, "The photo itself must hold its place, only not its name");
  return {name: filename, mimeType: "image/jpeg", buffer};
}

// What of the photo's metadata these bytes hold, as they are or in base64.
export function traces(bytes) {
  const plain = Buffer.from(bytes), all = plain.toString("latin1");
  const decoded = [...all.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)].map(([run]) => Buffer.from(run, "base64"));
  return secrets.filter(secret => [plain, ...decoded].some(part => part.includes(secret))).map(secret => secret.toString("hex"));
}

// The names of a PNG's chunks. Metadata has chunks of its own.
export function chunks(png) {
  const names = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) names.push(png.toString("latin1", at + 4, at + 8));
  return [...new Set(names)];
}
