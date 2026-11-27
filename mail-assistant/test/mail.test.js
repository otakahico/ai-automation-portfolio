// MailRules.gs のテストと、ポータルの Code.gs と一緒に読み込めるかの確認。
// 実行（portal-addon フォルダで）: jsc test/jsc-shim.js test/mail.test.js -- <ポータルの gas/Code.gs のパス>
const fs = require('fs');
const assert = require('assert');

function load(file) {
  const mod = { exports: {} };
  new Function('module', fs.readFileSync(file))(mod);
  return mod.exports;
}
const R = load('MailRules.gs');
const SAMPLES = load('test/samples.js');
const portalCode = (typeof arguments !== 'undefined' && arguments[0]) || '';

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok -', name); }

const byId = id => SAMPLES.find(s => s.id.indexOf(id) === 0);
function run(s, aiExtra) {
  const ai = Object.assign({ summary: '要約', staff_checklist: ['確認1'] }, s.ai, aiExtra || {});
  const form = R.parseFormNotification(s.body);
  const act = R.decideActions(ai, form, s.from);
  const name = form ? form.name : R.displayName(s.from);
  return { ai, form, act, name };
}

SAMPLES.forEach(s => {
  test('実例 ' + s.id + ': ラベル・下書き・宛先', () => {
    const { act } = run(s);
    assert.strictEqual(act.createDraft, s.expect.draft);
    if (s.expect.to) assert.strictEqual(act.to, s.expect.to);
    s.expect.labels.forEach(l => assert.ok(act.labels.includes(l), s.id + ' に ' + l + ' がない'));
  });
});

test('営業・広告はポータルに載せない。それ以外はすべて載せる', () => {
  SAMPLES.forEach(s => assert.strictEqual(R.shouldPost(s.ai), s.ai.category !== '営業・広告', s.id));
});

test('至急の苦情は ★重要・件名に【至急】、連絡先は載せない', () => {
  const s = byId('4');
  const r = run(s, { summary: '脱衣所の濡れた床で転倒し、腰を打った。改善の要望。', staff_checklist: ['当日の床の清掃・点検の状況を確認', '電話でのおわびとけがの具合の確認を検討'] });
  const n = R.portalNotice(r.ai, r.form, { name: r.name, subject: r.form.subject, received: r.form.receivedAt, isForm: true, act: r.act });
  assert.strictEqual(n.important, true);
  assert.strictEqual(n.category, 'メール問い合わせ');
  assert.strictEqual(n.subject, '【至急】メール：脱衣所で転倒しました（鈴木　美香様）');
  assert.match(n.body, /種類：ご意見・苦情（ホームページのフォーム）/);
  assert.match(n.body, /・当日の床の清掃・点検の状況を確認\n・電話でのおわびとけがの具合の確認を検討/);
  assert.match(n.body, /返信の下書き：あり/);
  assert.ok(n.body.indexOf('mika.suzuki@example.com') < 0, 'メールアドレスが載っている');
});

test('関係機関（普通のメール）は差出人の表示名で載り、下書きなしの理由が出る', () => {
  const s = byId('5');
  const r = run(s);
  assert.strictEqual(r.name, '消防本部 警防課');
  const n = R.portalNotice(r.ai, r.form, { name: r.name, subject: '訓練での施設使用の申請', received: '2026/11/20 10:00', isForm: false, act: r.act });
  assert.strictEqual(n.important, false);
  assert.strictEqual(n.subject, 'メール：訓練での施設使用の申請（消防本部 警防課様）');
  assert.match(n.body, /返信の下書き：なし（関係機関・取引先のため職員が対応）/);
  assert.ok(n.body.indexOf('keibo@example.lg.jp') < 0);
});

test('希望返信方法が電話のときは、ポータルに「電話」と出て電話番号は載らない', () => {
  const s = byId('1');
  const body = s.body.replace('希望返信方法：メール', '希望返信方法：電話');
  const form = R.parseFormNotification(body);
  const ai = Object.assign({ summary: '忘れ物の確認', staff_checklist: [] }, s.ai);
  const act = R.decideActions(ai, form, s.from);
  const n = R.portalNotice(ai, form, { name: form.name, subject: form.subject, received: form.receivedAt, isForm: true, act });
  assert.match(n.body, /希望返信方法：電話/);
  assert.match(n.body, /返信の下書き：なし（希望返信方法が電話）/);
  assert.ok(n.body.indexOf('09000000001') < 0, '電話番号が載っている');
});

test('件名が長すぎるときは100文字に切る（ポータルの上限）', () => {
  const s = byId('7');
  const r = run(s);
  const n = R.portalNotice(r.ai, r.form, { name: r.name, subject: 'あ'.repeat(120), received: '', isForm: true, act: r.act });
  assert.strictEqual(n.subject.length, 100);
});

test('苦情のクレーム記録は「対応中」（ポータルの「対応が残っているもの」に出る条件）', () => {
  const f = R.claimFields({ summary: '脱衣所で転倒' }, '鈴木　美香', '2026/11/13', 'N-0042');
  assert.strictEqual(f['状態'], '対応中');
  assert.strictEqual(f['内容'], '脱衣所で転倒');
  assert.strictEqual(f['受付日'], '2026/11/13');
  assert.match(f['備考'], /N-0042/);
});

if (portalCode) {
  const code = fs.readFileSync(portalCode);
  const rules = fs.readFileSync('MailRules.gs');
  const inbox = fs.readFileSync('MailInbox.gs');
  const carstay = fs.readFileSync('CarstayRules.gs');

  test('ポータルの Code.gs と一緒に読み込んでも、名前がぶつからない', () => {
    // Apps Script は全ファイルを1つの場所に読み込むので、同じ名前があると保存時にエラーになる
    new Function(code + '\n' + rules.replace(/if \(typeof module[\s\S]*$/, '') + '\n' + carstay.replace(/if \(typeof module[\s\S]*$/, '') + '\n' + inbox);
  });

  test('使っているポータル側の関数・定数がすべてある', () => {
    ['postNotice', 'ss', 'appendCells', 'nextIdAuto', 'dateObj', 'todayStr', 'addDays', 'withLock', 'dataVersion'].forEach(fn => {
      assert.ok(new RegExp('function ' + fn + '\\s*\\(').test(code), fn + ' がない');
    });
    assert.ok(/const TZ\s*=/.test(code), 'TZ がない');
    assert.ok(/'クレーム'/.test(code), 'クレームシートの扱いがない');
  });

  test('ポータルの postNotice が受け取る項目名と合っている', () => {
    ['req.subject', 'req.body', 'req.category', 'req.important', 'req.expires', 'user.n'].forEach(k => {
      assert.ok(code.indexOf(k) >= 0, k + ' を postNotice が使っていない');
    });
  });
}

console.log(`\n${passed} tests passed`);
