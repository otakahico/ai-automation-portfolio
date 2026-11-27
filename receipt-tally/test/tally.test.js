// Tally.gs の検算・名寄せ・集計のテスト。実行: jsc test/jsc-shim.js test/tally.test.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');

// .gs を CommonJS として読み込む
const src = fs.readFileSync(path.join(__dirname, '..', 'Tally.gs'), 'utf8');
const mod = { exports: {} };
new Function('module', src)(mod);
const { buildDay, classifyItem } = mod.exports;

function machine(items, date = '2026-11-07') {
  return {
    type: '券売機', business_date: date, items,
    total_quantity: items.reduce((s, i) => s + i.quantity, 0),
    total_amount: items.reduce((s, i) => s + i.amount, 0),
  };
}
function desk(items, date = '2026-11-07') {
  return {
    type: '受付', business_date: date, items, total_quantity: null,
    total_amount: items.reduce((s, i) => s + i.amount, 0),
  };
}
const it = (name, quantity, amount) => ({ name, quantity, amount });

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok -', name); }

test('券売機と受付の同じ商品を合算する（全角半角のゆれも吸収）', () => {
  const day = buildDay({
    unreadable_notes: '',
    receipts: [
      machine([it('風呂入場料（大人）', 120, 66000), it('プール入場料(こども)', 10, 2500), it('牛乳', 3, 600)]),
      desk([it('【一般】浴場大人', 5, 2750), it('【一般】プールこども', 2, 500), it('牛乳', 1, 200)]),
    ],
  });
  assert.ok(day.ok, day.errors.join());
  assert.strictEqual(day.table1['一般浴場大人'], 125);
  assert.strictEqual(day.table1['一般プール小人'], 12);
  assert.deepStrictEqual(day.others, [{ cat: '物販', name: '牛乳', qty: 4, amount: 800 }]);
  assert.strictEqual(day.dayTotal, 66000 + 2500 + 600 + 2750 + 500 + 200);
  assert.strictEqual(day.newItems.length, 0);
});

test('身障・団体・回数券を表1の欄に入れる', () => {
  const day = buildDay({
    unreadable_notes: '',
    receipts: [
      machine([it('風呂入場料（障害者割大人）', 4, 1520)]),
      desk([
        it('【身障】浴場大人', 1, 380), it('【身障】プールこども', 2, 0),
        it('【団体】浴場大人', 10, 4400), it('風呂回数券大人', 1, 5500), it('プール回数券', 2, 5220),
      ]),
    ],
  });
  assert.ok(day.ok, day.errors.join());
  assert.strictEqual(day.table1['身障浴場大人'], 5);
  assert.strictEqual(day.table1['身障プール小人'], 2);
  assert.strictEqual(day.table1['団体浴場大人'], 10);
  assert.strictEqual(day.table1['回数券浴場大人'], 1);
  assert.strictEqual(day.table1['回数券プール小人'], 2); // 単価2,610円から小人と判断
});

test('対応表にない品目は「品名＋単価」でその他に入れ、新しい品目として知らせる', () => {
  const day = buildDay({
    unreadable_notes: '',
    receipts: [machine([it('風呂入場料（大人）', 1, 550)]), desk([it('テスト用の未登録品', 1, 800)])],
  });
  assert.ok(day.ok);
  assert.deepStrictEqual(day.others, [{ cat: 'その他', name: 'テスト用の未登録品800円', qty: 1, amount: 800 }]);
  assert.strictEqual(day.newItems.length, 1);
});

test('提携先の割引などの既知の品目は「品名＋単価」で入れるが、新しい品目としては知らせない', () => {
  const day = buildDay({
    unreadable_notes: '',
    receipts: [machine([it('風呂入場料（大人）', 1, 550)]), desk([it('提携先A大人', 3, 750)])],
  });
  assert.deepStrictEqual(day.others, [{ cat: 'その他', name: '提携先A大人250円', qty: 3, amount: 750 }]);
  assert.strictEqual(day.newItems.length, 0);
});

// 旧型券売機の書き起こし（形式は実物どおり、数字は仮のもの）。
// 実際のレシート4日分でも、手作業の集計と一致することを確かめている（売上の数字は公開しない）。
function oldMachineDay() {
  return {
    unreadable_notes: '',
    receipts: [
      {
        type: '券売機', business_date: '2026-11-20', total_quantity: null, total_amount: null,
        items: [
          it('浴場大人', 10, 5500),
          { name: '浴場大人', row_code: 'EA', quantity: 2, amount: 1100 },
          { name: '浴場大人', row_code: 'CB', quantity: 1, amount: 550 },
          it('浴場小人', 4, 800),
          { name: '浴場小人', row_code: 'EA', quantity: 1, amount: 200 },
          it('浴場大人身障', 1, 380),
        ],
        subtotal_lines: [
          { label: '', quantity: 15, amount: 6680 },
          { label: 'A', quantity: 3, amount: 1300 },
          { label: 'B', quantity: 1, amount: 550 },
          { label: 'C', quantity: 0, amount: 0 },
        ],
      },
      desk([it('【一般】浴場大人', 2, 1100)], '2026-11-20'),
    ],
  };
}

test('旧型券売機: EA/CB の行も足し、合計は小計内訳の全行から計算する', () => {
  const d = buildDay(oldMachineDay());
  assert.ok(d.ok, d.errors && d.errors.join());
  assert.strictEqual(d.machineTotal, 8530);
  assert.strictEqual(d.dayTotal, 8530 + 1100);
  // 旧型の品名も今の商品として合算される（浴場大人: 券売機 10+2+1 ＋ 受付 2）
  assert.strictEqual(d.table1['一般浴場大人'], 15);
  assert.strictEqual(d.table1['身障浴場大人'], 1);
  assert.strictEqual(d.newItems.length, 0);
});

test('旧型券売機: 小計内訳の合計と品目の合計が合わなければ記録しない（EA行の読み落とし）', () => {
  const day = oldMachineDay();
  day.receipts[0].items.splice(1, 1); // 「EA 2 550 1100」を読み落とした想定
  const d = buildDay(day);
  assert.ok(!d.ok);
  assert.match(d.errors[0], /7430円 ≠ レシートの合計 8530円/);
});

test('旧型券売機: EA→A、CB→B として区分ごとにも検算する（行コードの読み違いを見つける）', () => {
  const day = oldMachineDay();
  day.receipts[0].items[1].row_code = 'CB'; // 本当は EA。合計は変わらないが A と B の内訳がずれる
  const d = buildDay(day);
  assert.ok(!d.ok);
  assert.match(d.errors.join(), /小計内訳「A」3枚 1300円 ≠ 該当する行の合計 1枚 200円/);
});

test('名前が同じでも単価が違えば別商品にする', () => {
  const c = classifyItem(it('アイスクリーム', 2, 500));
  assert.strictEqual(c.name, 'アイスクリーム250円');
  assert.ok(c.isNew);
});

test('その他商品は 浴場→プール→セット→物販→その他 の順', () => {
  const day = buildDay({
    unreadable_notes: '',
    receipts: [
      machine([it('牛乳', 1, 200), it('セット入場料（大人）', 1, 900), it('風呂入場料（トク得大人）', 1, 400)]),
      desk([it('【貸館】2階和室', 1, 3000), it('プールトク得', 1, 400)]),
    ],
  });
  assert.deepStrictEqual(day.others.map(o => o.cat), ['浴場', 'プール', 'セット', '物販', 'その他']);
});

test('検算が合わなければ記録しない', () => {
  const m = machine([it('風呂入場料（大人）', 2, 1100)]);
  m.total_amount = 1650; // 品目を1つ読み落とした想定
  const day = buildDay({ unreadable_notes: '', receipts: [m, desk([it('牛乳', 1, 200)])] });
  assert.ok(!day.ok);
  assert.match(day.errors[0], /1100円 ≠ レシートの合計 1650円/);
});

test('券売機の点数合計が合わなければ記録しない', () => {
  const m = machine([it('風呂入場料（大人）', 2, 1100)]);
  m.total_quantity = 3;
  const day = buildDay({ unreadable_notes: '', receipts: [m, desk([it('牛乳', 1, 200)])] });
  assert.ok(!day.ok);
});

test('2枚の日付が違えば記録しない', () => {
  const day = buildDay({
    unreadable_notes: '',
    receipts: [machine([it('牛乳', 1, 200)], '2026-11-07'), desk([it('牛乳', 1, 200)], '2026-11-08')],
  });
  assert.ok(!day.ok);
  assert.match(day.errors[0], /日付が違う/);
});

test('レシートが1枚しか写っていなければ記録しない', () => {
  const day = buildDay({ unreadable_notes: '', receipts: [machine([it('牛乳', 1, 200)])] });
  assert.ok(!day.ok);
});

test('AIが「読めない箇所がある」と言ったら記録しない', () => {
  const day = buildDay({
    unreadable_notes: '受付レシートの3行目の金額がかすれている',
    receipts: [machine([it('牛乳', 1, 200)]), desk([it('牛乳', 1, 200)])],
  });
  assert.ok(!day.ok);
});

console.log(`\n${passed} tests passed`);
