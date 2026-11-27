// Node.js がないMacで、標準搭載の JavaScriptCore (jsc) からテストを動かすための最小限の代用品。
// 実行: jsc test/jsc-shim.js test/tally.test.js   （receipt-automation フォルダで）
var __dirname = 'test';
var console = { log: function () { print(Array.prototype.join.call(arguments, ' ')); } };
function require(name) {
  if (name === 'path') return { join: function () { return Array.prototype.join.call(arguments, '/'); } };
  if (name === 'fs') return { readFileSync: function (p) { return readFile(p); } };
  if (name === 'assert') {
    var fail = function (msg) { throw new Error('assertion failed: ' + msg); };
    return {
      ok: function (v, msg) { if (!v) fail(msg || String(v)); },
      strictEqual: function (a, b) { if (a !== b) fail(JSON.stringify(a) + ' !== ' + JSON.stringify(b)); },
      deepStrictEqual: function (a, b) { if (JSON.stringify(a) !== JSON.stringify(b)) fail(JSON.stringify(a) + ' !== ' + JSON.stringify(b)); },
      match: function (s, re) { if (!re.test(s)) fail(JSON.stringify(s) + ' does not match ' + re); },
    };
  }
  throw new Error('unknown module ' + name);
}
