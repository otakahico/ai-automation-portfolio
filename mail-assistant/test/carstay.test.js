// CarstayRules.gs のテスト。実行: jsc test/jsc-shim.js test/carstay.test.js
// ※ 下のメールは形式を仮に作ったもの。実物の件名が分かったら差し替える。
const fs = require('fs');
const assert = require('assert');
function load(file) { const mod = { exports: {} }; new Function('module', fs.readFileSync(file))(mod); return mod.exports; }
const C = load('CarstayRules.gs');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok -', name); }

const FROM = 'Carstay <noreply@carstay.jp>';
const POLICY = '\n\n■キャンセルポリシー\n前日50%、当日100%\n\n予約の詳細はこちら https://carstay.jp/host/reservations/R12345\n配信停止 https://carstay.jp/unsubscribe?u=x\n';

test('Carstay のアドレスだけを Carstay と見なす', () => {
  assert.ok(C.isCarstay(FROM));
  assert.ok(C.isCarstay('info@mail.carstay.jp'));
  assert.ok(!C.isCarstay('山田 <yamada@example.com>'));
  assert.ok(!C.isCarstay('fake@notcarstay.jp'));
  assert.strictEqual(C.analyze('山田 <yamada@example.com>', '予約したい', ''), null);
});

test('予約確定：★重要なし、登録するよう案内。キャンセルポリシーの文言ではキャンセル扱いにしない', () => {
  const r = C.analyze(FROM, '【Carstay】予約が確定しました', 'ゲストからの予約が確定しました。\n予約番号：R12345' + POLICY);
  assert.strictEqual(r.kind.kind, '予約確定');
  assert.strictEqual(r.info.reservationNo, 'R12345');
  assert.strictEqual(r.info.link, 'https://carstay.jp/host/reservations/R12345');
  const n = C.portalNotice(r.kind, r.info, { subject: '【Carstay】予約が確定しました', received: '2026/11/27 10:00' });
  assert.strictEqual(n.subject, '【Carstay】予約が入りました（予約番号 R12345）');
  assert.strictEqual(n.important, false);
  assert.strictEqual(n.category, 'Carstay予約');
  assert.match(n.body, /ポータルの「予約」に登録する/);
  assert.match(n.body, /日程は管理画面で確認/);
  assert.ok(n.body.indexOf('unsubscribe') < 0, '配信停止のリンクが載っている');
});

test('キャンセル・変更・リクエストは ★重要', () => {
  [['予約がキャンセルされました', 'キャンセル'], ['予約内容が変更されました', '変更'],
   ['新しい予約リクエストが届きました', '予約リクエスト']].forEach(([subj, kind]) => {
    const r = C.analyze(FROM, subj, '予約番号: ABC-9876' + POLICY);
    assert.strictEqual(r.kind.kind, kind, subj);
    assert.strictEqual(C.portalNotice(r.kind, r.info, { subject: subj }).important, true, subj);
  });
});

test('メッセージの通知は「予約」という言葉が件名にあってもメッセージ扱い', () => {
  assert.strictEqual(C.kindOf('ご予約についてゲストからメッセージが届きました', '').kind, 'メッセージ');
});

test('件名で分からなければ本文で判定。お知らせ・宣伝はポータルに載せない', () => {
  assert.strictEqual(C.kindOf('Carstayからのお知らせ', 'ご予約が入りました。' + POLICY).kind, '予約確定');
  const k = C.kindOf('今月のおすすめ車中泊スポット', '秋の旅特集です。' + POLICY.replace(/予約の詳細はこちら.*\n/, ''));
  assert.strictEqual(k.kind, 'その他');
  assert.strictEqual(k.post, false);
});

test('予約番号がなくても投稿でき、件名に番号を付けない', () => {
  const r = C.analyze(FROM, '予約が確定しました', '詳細は管理画面をご確認ください。');
  assert.strictEqual(r.info.reservationNo, '');
  assert.strictEqual(r.info.link, '');
  const n = C.portalNotice(r.kind, r.info, { subject: '予約が確定しました' });
  assert.strictEqual(n.subject, '【Carstay】予約が入りました');
  assert.ok(n.body.indexOf('管理画面：') < 0);
});

test('Carstay 以外のサイトへのリンクは載せない', () => {
  assert.strictEqual(C.adminLink('https://evil.example.com/carstay.jp/x https://carstay.jp.evil.com/'), '');
});

console.log(`\n${passed} tests passed`);
