// MUTATION: widen a signature, read WEBP without its RIFF, or name SVG or HTML a picture, and a case goes red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pictureType } from '../src/picture-type.js';

const bytes = (...parts: (string | number[])[]): Uint8Array => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

test('the four picture kinds an organiser can upload are named', () => {
  assert.equal(pictureType(bytes([0xff, 0xd8, 0xff, 0xe0], 'JFIF')), 'image/jpeg');
  assert.equal(pictureType(bytes([0x89], 'PNG\r\n\x1a\n', [0, 0])), 'image/png');
  assert.equal(pictureType(bytes('GIF89a')), 'image/gif');
  assert.equal(pictureType(bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 ')), 'image/webp');
});

test('nothing a browser could run, and nothing half read, is named a picture', () => {
  for (const b of ['<svg xmlns="http://www.w3.org/2000/svg">', '<html>', '<!doctype html>', '{"a":1}', '', 'RIFF', 'RIFF1234WAVE', '1234WEBP', 'GIF', '\xff\xd8', '\x89PNG']) assert.equal(pictureType(bytes(b)), null, b);
});
