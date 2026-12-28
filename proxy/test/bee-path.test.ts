import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isFeedAddress, subpathStaysInside } from '../src/bee-path.js';

const OTHER = 'a'.repeat(64);

test('ordinary subpaths stay inside', () => {
  for (const p of [
    '',
    'index.html',
    'assets/main-DWP__sp7.js',
    'a/b/c.png',
    './index.html',
    'a/./b',
    'a/../b',
    'a/b/../../c',
    '.well-known/x',
    '...',
    '..foo/bar',
    'foo..',
    '//double/slash',
    'a%2f..%2fb',
    'my%20file.png',
    // Bee decodes once: this reaches it as the literal name `%2e%2e%2fwallet`
    // (measured: no redirect).
    '%252e%252e%252fwallet',
    '%252e%252e%252f%252e%252e%252fwallet',
    'a?x=../../y',
    'a#/../../y',
    // The `..` removes the empty segment, not the reference.
    `.//../${OTHER}`,
  ]) {
    assert.equal(subpathStaysInside(p), true, JSON.stringify(p));
  }
});

test('every spelling fetch resolves to a climb is refused', () => {
  for (const p of [
    '..',
    '../',
    `../${OTHER}/`,
    `../../bzz/${OTHER}/`,
    '../../wallet',
    '../../chequebook/balance',
    'a/../../x',
    'a/b/../../../x',
    `%2e%2e/${OTHER}/`,
    `%2E%2E/${OTHER}/`,
    `.%2e/${OTHER}/`,
    `%2e./${OTHER}/`,
    `..\\${OTHER}/`,
    `a\\..\\..\\${OTHER}`,
    `./../${OTHER}/`,
    `.//../../${OTHER}`,
  ]) {
    assert.equal(subpathStaysInside(p), false, JSON.stringify(p));
  }
});

test('as bee reads it: decoded once, and its redirect is followed - a climb there is refused too', () => {
  // Our bee 2.8.3 answered `/bzz/<ref>/..%2f<other>/` with 301 Location `/bzz/<other>/`.
  for (const p of [
    `..%2f${OTHER}/`,
    `..%2F${OTHER}/`,
    '..%2f..%2fwallet',
    '%2e%2e%2fwallet',
    // Bee collapses `//` and drops `.` before resolving `..`: these came back as
    // 301 /bzz/wallet and 301 /wallet.
    'a%2f%2f..%2f..%2fwallet',
    '%2e%2f..%2f..%2fwallet',
    '%2e%2f..%2fwallet',
    // A decoded backslash is refused outright. Bee does not split on it, so counting it
    // as a level would let these climb (both came back 301 /bzz/<other>/ and 301 /wallet).
    `..%5c${OTHER}`,
    `a%5cb/..%2f..%2f${OTHER}/`,
    'a%5cb%5cc%5cd/..%2f..%2f..%2f..%2fwallet',
    'name%5cwith%5cbackslash.png',
    // `#` is an ordinary character to bee once decoded, so it hides nothing.
    'a%23/..%2f..%2fx',
    'a%3f/..%2f..%2fx',
    // Down and back up still leaves the reference on the way.
    `..%2f${'d'.repeat(64)}/x`,
    // Malformed escapes are refused, not guessed at.
    '%zz',
    'a/%E0%A4%A',
  ]) {
    assert.equal(subpathStaysInside(p), false, JSON.stringify(p));
  }
});

test('the answer matches what fetch would send', () => {
  // The rule is "same parser as fetch": check it against a URL built the way the route builds one.
  const base = 'http://bee-node:1633';
  const ref = 'd'.repeat(64);
  for (const p of ['index.html', '../x', '%2e%2e/x', '..\\x', 'a/../b', 'a/b/../../../x']) {
    const sent = new URL(`${base}/bzz/${ref}/${p}`).pathname;
    assert.equal(subpathStaysInside(p), sent.startsWith(`/bzz/${ref}/`), JSON.stringify(p));
  }
});

test('a feed is a 40-hex owner and a 64-hex topic', () => {
  const owner = 'f8af4904c6e4f08ce5f7deab7f01221280b23a80';
  const topic = 'e9a7db81030196a62ac537b080cdf0b34c86bf590e5bfb74fdb54095587b28fa';
  assert.equal(isFeedAddress(owner, topic), true);
  assert.equal(isFeedAddress(owner.toUpperCase(), topic.toUpperCase()), true);
  for (const [o, t] of [
    ['..', `bytes/${OTHER}`],
    ['..', 'chequebook/balance'],
    [`0x${owner}`, topic],
    [owner.slice(1), topic],
    [`${owner}0`, topic],
    [owner, topic.slice(1)],
    [owner, `${topic}0`],
    [owner, `../${topic}`],
    [owner.replace('f', 'g'), topic],
    ['', ''],
  ]) {
    assert.equal(isFeedAddress(o, t), false, `${o} / ${t}`);
  }
  assert.equal(isFeedAddress([owner], topic), false, 'an array is not an owner');
  assert.equal(isFeedAddress(owner, undefined), false);
});
