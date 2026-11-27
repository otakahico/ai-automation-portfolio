/**
 * Tally.gs — レシートの書き起こし結果を検算・名寄せ・集計する（APIやDriveに依存しない純粋な処理）。
 * ここだけを変えれば、品目の対応表や集計ルールを直せる。
 */

// 様式「現金収入（チケット・回数券・会員券）」の表1の並び
var TABLE1_ROWS = [
  ['一般', '浴場'], ['一般', 'プール'],
  ['身障', '浴場'], ['身障', 'プール'],
  ['団体', '浴場'], ['団体', 'プール'],
  ['回数券', '浴場'], ['回数券', 'プール'],
];
var AGES = ['大人', '小人'];
var OTHER_CATEGORY_ORDER = ['浴場', 'プール', 'セット', '物販', 'その他'];

/** 表1の列名（例: 一般浴場大人）を様式の順で返す */
function table1Columns() {
  var cols = [];
  TABLE1_ROWS.forEach(function (r) {
    AGES.forEach(function (a) { cols.push(r[0] + r[1] + a); });
  });
  return cols;
}

/**
 * 商品の対応表。names に券売機（新型・旧型）・受付どちらの表記も入れる。
 * t1: 表1の欄 [区分, 施設, 年齢] / cat: 表2の区分。price: 単価（分かっているもの）。
 */
var PRODUCTS = [
  // ---- 表1 ----
  { key: '一般浴場大人', t1: ['一般', '浴場', '大人'], names: ['風呂入場料（大人）', '【一般】浴場大人', '浴場大人'], price: 550 },
  { key: '一般浴場小人', t1: ['一般', '浴場', '小人'], names: ['風呂入場料（こども）', '【一般】浴場こども', '浴場小人'], price: 200 },
  { key: '一般プール大人', t1: ['一般', 'プール', '大人'], names: ['プール入場料（大人）', '【一般】プール大人', 'プール大人'], price: 600 },
  { key: '一般プール小人', t1: ['一般', 'プール', '小人'], names: ['プール入場料（こども）', '【一般】プールこども'], price: 250 },
  { key: '身障浴場大人', t1: ['身障', '浴場', '大人'], names: ['風呂入場料（障害者割大人）', '【身障】浴場大人', '浴場大人身障'], price: 380 },
  { key: '身障プール大人', t1: ['身障', 'プール', '大人'], names: ['【身障】プール大人'], price: 420 },
  { key: '団体浴場大人', t1: ['団体', '浴場', '大人'], names: ['【団体】浴場大人'], price: 440 },
  { key: '団体プール大人', t1: ['団体', 'プール', '大人'], names: ['【団体】プール大人'], price: 480 },
  // ---- 表2 ----
  { key: '浴場トク得', cat: '浴場', names: ['風呂入場料（トク得大人）', '浴場トク得'], price: 400 },
  { key: '【会員券】浴場大人3ヶ月', cat: '浴場', names: ['【会員券】浴場大人3ヶ月'] },
  { key: 'プールトク得', cat: 'プール', names: ['プール入場料（トク得大人）', 'プールトク得'], price: 400 },
  { key: 'セット大人（浴場＋プール）', cat: 'セット', names: ['セット入場料（大人）', '【セット券】浴場プール大人'], price: 900 },
  { key: 'セットこども', cat: 'セット', names: ['セット入場料（こども）'], price: 350 },
  { key: 'フェイスタオル', cat: '物販', names: ['フェイスタオル購入', 'フェイスタオル（購入）', 'タオル'], price: 200 },
  { key: 'バスタオル', cat: '物販', names: ['バスタオル購入', 'バスタオル（購入）'], price: 350 },
  { key: 'アイスクリーム', cat: '物販', names: ['アイスクリーム'], price: 200 },
  { key: '牛乳', cat: '物販', names: ['牛乳'], price: 200 },
  { key: '水泳帽', cat: '物販', names: ['水泳帽購入', '水泳帽（購入）'], price: 400 },
  { key: 'サウナマット購入（500円）', cat: '物販', names: ['サウナマット購入'], price: 500 },
  { key: 'サウナマット（レンタル）', cat: '物販', names: ['サウナマット（レンタル）'], price: 100 },
  { key: '歯ブラシ', cat: '物販', names: ['歯ブラシ'] },
  { key: '手ぬぐい', cat: '物販', names: ['手ぬぐい'] },
  { key: '100円グッズ', cat: '物販', names: ['100円グッズ'] },
  { key: 'カレンダー', cat: '物販', names: ['カレンダー'] },
  { key: 'かみそり', cat: '物販', names: ['かみそり', 'かみそり購入'] },
  { key: '電話', cat: '物販', names: ['電話'], price: 10 },
  { key: '学童キャップ', cat: '物販', names: ['学童キャップ'], price: 800 },
  { key: 'スクール用ゴーグル', cat: '物販', names: ['スクール用ゴーグル'], price: 1200 },
  { key: '【貸館】2階和室', cat: 'その他', names: ['【貸館】2階和室'] },
  { key: '【スイミングスクール】学童', cat: 'その他', names: ['【スイミングスクール】学童', 'スイミング学童'] },
];

// 既知だが単価や中身が決まっていない品目。「品名＋単価」で「その他」に入れ、新しい品目としては知らせない
// （公開用に、実際の提携先の名前は仮の名前にしている）
var KNOWN_AS_IS = ['商品', '提携先A大人', '提携先Aこども', '提携先B'];

// 回数券の1束あたりの値段
var COUPON_PRICES = { '浴場大人': 5500, '浴場小人': 2090, 'プール大人': 6000, 'プール小人': 2610 };

/** 表記ゆれを吸収する（全角半角・空白） */
function normalizeName(s) {
  return String(s || '').normalize('NFKC').replace(/\s+/g, '');
}

var PRODUCT_INDEX_ = null;
function productIndex_() {
  if (PRODUCT_INDEX_) return PRODUCT_INDEX_;
  PRODUCT_INDEX_ = {};
  PRODUCTS.forEach(function (p) {
    p.names.forEach(function (n) { PRODUCT_INDEX_[normalizeName(n)] = p; });
  });
  return PRODUCT_INDEX_;
}

/**
 * 1品目を集計上の商品に振り分ける。
 * 戻り値: { t1: '一般浴場大人' } または { cat, name }。isNew=true なら対応表にない品目。
 */
function classifyItem(item) {
  var n = normalizeName(item.name);
  var unit = item.quantity ? Math.round(item.amount / item.quantity) : null;
  var p = productIndex_()[n];

  if (p) {
    if (p.price == null || unit === p.price) {
      return p.t1 ? { t1: p.t1.join('') } : { cat: p.cat, name: p.key };
    }
    // 名前は一致するが単価が違う → 別商品として扱う
    return { cat: 'その他', name: item.name + unit + '円', isNew: true, reason: '単価が対応表(' + p.price + '円)と違う' };
  }

  // 【身障】【団体】のこども（小人）
  var m = n.match(/^【(身障|団体)】(浴場|プール)(こども|小人)$/);
  if (m) return { t1: m[1] + m[2] + '小人' };

  // 回数券
  if (n.indexOf('回数券') >= 0) {
    var area = /風呂|浴場/.test(n) ? '浴場' : (/プール/.test(n) ? 'プール' : null);
    if (area) {
      var age = /小人|こども|子供/.test(n) ? '小人' : (/大人/.test(n) ? '大人' : null);
      if (!age) age = unit === COUPON_PRICES[area + '小人'] ? '小人' : (unit === COUPON_PRICES[area + '大人'] ? '大人' : null);
      if (age && unit === COUPON_PRICES[area + age]) return { t1: '回数券' + area + age };
    }
  }

  var asIsName = item.name + (unit != null ? unit + '円' : '');
  var known = KNOWN_AS_IS.some(function (k) { return normalizeName(k) === n; });
  if (known) return { cat: 'その他', name: asIsName };
  return { cat: 'その他', name: asIsName, isNew: true, reason: '対応表にない品目' };
}

/**
 * レシートの合計（点数・金額）。旧型券売機は「小計内訳」の全行（英字なし・A・B・C）を足したものが合計。
 * 新型券売機・受付はレシートに書かれた合計（受付は純売）。
 */
function receiptTotals(r) {
  var lines = r.subtotal_lines || [];
  if (lines.length) {
    var q = 0, a = 0;
    lines.forEach(function (l) { q += l.quantity; a += l.amount; });
    return { quantity: q, amount: a };
  }
  return { quantity: r.total_quantity, amount: r.total_amount };
}

/** 旧型券売機の行コード（"EA" "CB" など）から小計内訳の区分を出す。コードなしは "" */
function categoryOf_(rowCode) {
  var c = normalizeName(rowCode).toUpperCase();
  return c ? c.charAt(c.length - 1) : '';
}

/** レシート1枚の検算。問題があればメッセージの配列を返す */
function verifyReceipt(r) {
  var errors = [];
  var label = r.type;
  var total = receiptTotals(r);
  var sumQty = 0, sumAmt = 0;
  (r.items || []).forEach(function (it) { sumQty += it.quantity; sumAmt += it.amount; });
  if (total.amount == null) {
    errors.push(label + ': 合計金額（券売機は「合計」か「小計内訳」、受付は「純売」）が読み取れない');
  } else if (sumAmt !== total.amount) {
    errors.push(label + ': 品目の金額合計 ' + sumAmt + '円 ≠ レシートの合計 ' + total.amount + '円');
  }
  if (r.type === '券売機') {
    if (total.quantity == null) errors.push('券売機: 合計点数が読み取れない');
    else if (sumQty !== total.quantity) errors.push('券売機: 品目の点数合計 ' + sumQty + ' ≠ 合計点数 ' + total.quantity);
  }
  // 旧型券売機: 区分（英字なし・A・B・C）ごとにも検算する。EA→A、CB→B のように行コードの最後の英字が区分
  (r.subtotal_lines || []).forEach(function (l) {
    var q = 0, a = 0;
    (r.items || []).forEach(function (it) {
      if (categoryOf_(it.row_code) === l.label) { q += it.quantity; a += it.amount; }
    });
    if (q !== l.quantity || a !== l.amount) {
      errors.push(label + ': 小計内訳「' + (l.label || '英字なし') + '」' + l.quantity + '枚 ' + l.amount + '円 ≠ 該当する行の合計 ' + q + '枚 ' + a + '円');
    }
  });
  if (!r.business_date) errors.push(label + ': 日付が読み取れない');
  return errors;
}

/**
 * 写真1枚分の書き起こし（Claudeの出力）から1日分の集計を作る。
 * 戻り値: { ok, errors[], date, table1{列名:数量}, others[{cat,name,qty,amount}], machineTotal, deskNet, dayTotal, newItems[], lines[] }
 */
function buildDay(transcript) {
  var errors = [];
  var receipts = transcript.receipts || [];
  var machine = receipts.filter(function (r) { return r.type === '券売機'; });
  var desk = receipts.filter(function (r) { return r.type === '受付'; });

  if (machine.length !== 1) errors.push('券売機のレシートが ' + machine.length + ' 枚（1枚のはず）');
  if (desk.length !== 1) errors.push('受付のレシートが ' + desk.length + ' 枚（1枚のはず）');
  if (transcript.unreadable_notes) errors.push('読み取りメモ: ' + transcript.unreadable_notes);
  if (errors.length) return { ok: false, errors: errors };

  var m = machine[0], d = desk[0];
  errors = errors.concat(verifyReceipt(m), verifyReceipt(d));
  if (m.business_date && d.business_date && m.business_date !== d.business_date) {
    errors.push('日付が違う（券売機 ' + m.business_date + ' / 受付 ' + d.business_date + '）');
  }
  if (errors.length) return { ok: false, errors: errors };

  var table1 = {};
  table1Columns().forEach(function (c) { table1[c] = 0; });
  var others = {};
  var newItems = [];
  var lines = [];

  [m, d].forEach(function (r) {
    r.items.forEach(function (it) {
      lines.push({ receipt: r.type, name: it.name, qty: it.quantity, amount: it.amount });
      var c = classifyItem(it);
      if (c.t1) {
        table1[c.t1] += it.quantity;
      } else {
        var k = c.cat + '|' + c.name;
        if (!others[k]) others[k] = { cat: c.cat, name: c.name, qty: 0, amount: 0 };
        others[k].qty += it.quantity;
        others[k].amount += it.amount;
        if (c.isNew) newItems.push(r.type + '「' + it.name + '」' + it.quantity + '点 ' + it.amount + '円（' + c.reason + '）');
      }
    });
  });

  var otherList = Object.keys(others).map(function (k) { return others[k]; });
  otherList.sort(function (a, b) {
    return OTHER_CATEGORY_ORDER.indexOf(a.cat) - OTHER_CATEGORY_ORDER.indexOf(b.cat);
  });

  return {
    ok: true,
    errors: [],
    date: m.business_date,
    table1: table1,
    others: otherList,
    machineTotal: receiptTotals(m).amount,
    deskNet: receiptTotals(d).amount,
    dayTotal: receiptTotals(m).amount + receiptTotals(d).amount,
    newItems: newItems,
    lines: lines,
  };
}

// Node.js でのテスト用（Apps Script では無視される）
if (typeof module !== 'undefined') {
  module.exports = { buildDay: buildDay, classifyItem: classifyItem, verifyReceipt: verifyReceipt, table1Columns: table1Columns };
}
