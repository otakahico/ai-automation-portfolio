/**
 * Code.gs — ドライブの「レシート受付」フォルダを見張り、写真を読み取ってスプレッドシートに記録する。
 *
 * 流れ: 写真を受付フォルダに入れる → 15分ごとに processInbox が動く
 *   → Claude が両レシートを書き起こす → Tally.gs が検算・集計
 *   → OK ならシートに追記して写真をゴミ箱へ / NG なら写真を「要確認」フォルダへ移し理由をシートに残す
 */

var CONFIG = {
  MODEL: 'claude-opus-5-5',
  EFFORT: 'medium',          // 読み取りが不安定なら 'high' に上げる（遅く・少し高くなる）
  USE_FALLBACKS: true,       // AI側で断られた場合に、別モデルで自動再試行する
  MAX_FILES_PER_RUN: 3,      // 1回の実行で処理する枚数（Apps Script の6分制限対策）
  TRIGGER_MINUTES: 15,
  INBOX_FOLDER_NAME: 'レシート受付',
  REVIEW_FOLDER_NAME: '要確認',
  THUMBNAIL_SIZE: 2000,      // AIに渡す画像の長辺(px)。HEICもこの経路でJPEGになる
};

var SHEETS = {
  DAILY: '日計',
  OTHERS: 'その他商品',
  LINES: '明細',
  REVIEW: '要確認',
};

/** 写真が読み取れる状態になるまで待つ、などの「あとで再試行」用 */
function RetryLater(message) { this.message = message; }

// ---------------------------------------------------------------- セットアップ

/** 最初に1回だけ実行する。フォルダ・シート・定期実行を作る */
function setup() {
  var props = PropertiesService.getScriptProperties();
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  if (!props.getProperty('INBOX_ID')) {
    var parents = DriveApp.getFileById(ss.getId()).getParents();
    var base = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
    var inbox = base.createFolder(CONFIG.INBOX_FOLDER_NAME);
    var review = inbox.createFolder(CONFIG.REVIEW_FOLDER_NAME);
    props.setProperties({ INBOX_ID: inbox.getId(), REVIEW_ID: review.getId() });
  }

  ensureSheets_(ss);

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processInbox') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('processInbox').timeBased().everyMinutes(CONFIG.TRIGGER_MINUTES).create();

  if (!props.getProperty('ANTHROPIC_API_KEY')) {
    Logger.log('APIキーが未設定です。プロジェクトの設定 → スクリプト プロパティに ANTHROPIC_API_KEY を追加してください。');
  }
  Logger.log('受付フォルダ: ' + DriveApp.getFolderById(props.getProperty('INBOX_ID')).getUrl());
}

function ensureSheets_(ss) {
  var headers = {};
  headers[SHEETS.DAILY] = ['日付'].concat(table1Columns(), ['券売機合計', '受付純売', '日計', '処理日時']);
  headers[SHEETS.OTHERS] = ['日付', '区分', '商品', '数量', '金額'];
  headers[SHEETS.LINES] = ['日付', 'レシート', '品名（読み取りどおり）', '点数', '金額'];
  headers[SHEETS.REVIEW] = ['記録日時', 'ファイル', '内容', '状態'];
  Object.keys(headers).forEach(function (name) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.appendRow(headers[name]);
      sh.setFrozenRows(1);
      sh.getRange(1, 1, 1, headers[name].length).setFontWeight('bold');
    }
  });
}

// ---------------------------------------------------------------- 定期実行の本体

function processInbox() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // 前回の実行がまだ動いている

  try {
    var props = PropertiesService.getScriptProperties();
    var inbox = DriveApp.getFolderById(props.getProperty('INBOX_ID'));
    var review = DriveApp.getFolderById(props.getProperty('REVIEW_ID'));
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    var files = inbox.getFiles();
    var done = 0;
    while (files.hasNext() && done < CONFIG.MAX_FILES_PER_RUN) {
      var file = files.next();
      if (file.getMimeType().indexOf('image/') !== 0) continue;
      done++;
      processFile_(file, review, ss);
    }
  } finally {
    lock.releaseLock();
  }
}

function processFile_(file, review, ss) {
  var name = file.getName();
  try {
    var image = getImageForClaude_(file);
    var transcript = transcribeReceipts_(image);
    var day = buildDay(transcript);

    if (!day.ok) {
      toReview_(file, review, ss, day.errors.join(' / '));
      return;
    }
    if (dateAlreadyRecorded_(ss, day.date)) {
      toReview_(file, review, ss, day.date + ' はすでに記録済み（二重登録を防ぐため保留）');
      return;
    }

    writeDay_(ss, day);
    day.newItems.forEach(function (msg) {
      logReview_(ss, name, day.date + ' 新しい品目を「その他」で集計: ' + msg, '集計済み・対応表への追加を検討');
    });
    file.setTrashed(true);
  } catch (e) {
    if (e instanceof RetryLater) {
      // 写真の変換待ち・APIの混雑など。次回の実行でもう一度試す。ただし1日以上たっても駄目なら要確認へ
      if (Date.now() - file.getDateCreated().getTime() > 24 * 3600 * 1000) {
        toReview_(file, review, ss, '1日以上処理できなかった: ' + e.message);
      }
      return;
    }
    toReview_(file, review, ss, 'エラー: ' + (e && e.message ? e.message : e));
  }
}

// ---------------------------------------------------------------- 画像の取得

/**
 * ドライブのサムネイル機能でJPEGにした画像を取る（iPhoneのHEICもこれで読める）。
 * サムネイルがまだ作られていなければ RetryLater。
 */
function getImageForClaude_(file) {
  var token = ScriptApp.getOAuthToken();
  var meta = UrlFetchApp.fetch(
    'https://www.googleapis.com/drive/v3/files/' + file.getId() + '?fields=thumbnailLink',
    { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  var link = meta.getResponseCode() === 200 ? JSON.parse(meta.getContentText()).thumbnailLink : null;

  if (link) {
    var url = link.replace(/=s\d+$/, '') + '=s' + CONFIG.THUMBNAIL_SIZE;
    var res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (res.getResponseCode() === 200) {
      var blob = res.getBlob();
      return { mediaType: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) };
    }
  }

  var mime = file.getMimeType();
  if (['image/jpeg', 'image/png', 'image/webp'].indexOf(mime) >= 0 && file.getSize() < 5 * 1024 * 1024) {
    return { mediaType: mime, data: Utilities.base64Encode(file.getBlob().getBytes()) };
  }
  throw new RetryLater('ドライブの画像変換がまだ終わっていない');
}

// ---------------------------------------------------------------- Claude による書き起こし

var TRANSCRIBE_PROMPT = [
  'あなたは温浴・プール施設の売上レシートを書き起こす担当です。',
  '写真には通常2枚のレシートが写っています。',
  '- 券売機（新型）: 「日計レポート 商品別」(POS:002 / 担当者:selfregi)。品目ごとに 構成比%・点数・金額、最後に「合計 ◯点 ¥◯」。',
  '- 券売機（旧型）: 「日計」(機番・前回クリア・今回プリントの日時)。商品コード(000…)の下に品名、その下に 枚数・単価・金額。',
  '  品名の下に「EA」「CB」のように英字で始まる行があれば、それも別の販売分なので、上の品名と同じ name で items に1行ずつ入れる',
  '  （例: 浴場大人 69枚 37950円 の下に EA 3 550 1650 → name「浴場大人」row_code「EA」quantity 3 amount 1650 を追加）。',
  '  row_code には行頭の英字（EA、CB など）をそのまま入れる。英字のない行と、新型券売機・受付の行は空文字。',
  '  末尾の「小計内訳」は、英字なしの行・A・B・C の全行を subtotal_lines に書き出す（label は英字、英字なしの行は空文字）。',
  '  旧型では total_quantity と total_amount は null にする（合計はプログラムが小計内訳から計算する）。',
  '  type は「券売機」、business_date は「今回プリント」の日付（26-11-20 なら 2026-11-20）。',
  '- 新型券売機と受付では subtotal_lines は空の配列にする。',
  '- 受付: 「清算」(施設のロゴ入り)。【区分】品名・点数・金額、最後に「純売」「内税」「現金」「電子マネー」。',
  '- 1枚ものの入場券（「こちらの券を受付までお持ちください」と書かれた小さな券）は集計対象外。写っていたら type を「不明」にする。',
  '',
  'ルール:',
  '- 写っている全品目を、レシートの表記どおりに書き起こす。品名を言い換えたり、まとめたりしない。【】も含める。',
  '- 点数と金額は整数（円）。構成比は不要。',
  '- 券売機は total_quantity に「合計」の点数、total_amount に「合計」の金額。受付は total_amount に「純売」の金額、total_quantity は null。',
  '- business_date はレシートの営業日付/清算日付を YYYY-MM-DD で。',
  '- 写真が横向き・逆さでも、向きを直して読む。',
  '- かすれ・折れ・影で読めない文字や数字があれば、推測で埋めず、unreadable_notes にどこが読めないかを書く。すべて読めたら空文字。',
  '- 券売機でも受付でもない紙が写っていたら type を「不明」にする。',
].join('\n');

var TRANSCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    receipts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['券売機', '受付', '不明'] },
          business_date: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                row_code: { type: 'string' },
                quantity: { type: 'integer' },
                amount: { type: 'integer' },
              },
              required: ['name', 'row_code', 'quantity', 'amount'],
              additionalProperties: false,
            },
          },
          total_quantity: { type: ['integer', 'null'] },
          total_amount: { type: ['integer', 'null'] },
          subtotal_lines: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                quantity: { type: 'integer' },
                amount: { type: 'integer' },
              },
              required: ['label', 'quantity', 'amount'],
              additionalProperties: false,
            },
          },
        },
        required: ['type', 'business_date', 'items', 'total_quantity', 'total_amount', 'subtotal_lines'],
        additionalProperties: false,
      },
    },
    unreadable_notes: { type: 'string' },
  },
  required: ['receipts', 'unreadable_notes'],
  additionalProperties: false,
};

function transcribeReceipts_(image) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY が未設定');

  var body = {
    model: CONFIG.MODEL,
    max_tokens: 16000,
    system: TRANSCRIBE_PROMPT,
    output_config: {
      effort: CONFIG.EFFORT,
      format: { type: 'json_schema', schema: TRANSCRIPT_SCHEMA },
    },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
        { type: 'text', text: 'この写真のレシートを書き起こしてください。' },
      ],
    }],
  };
  var headers = { 'x-api-key': apiKey, 'anthropic-version': '2026-10-21' };
  if (CONFIG.USE_FALLBACKS) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: headers,
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  if (code === 429 || code === 529 || code >= 500) throw new RetryLater('AIのAPIが混雑中 (' + code + ')');
  if (code !== 200) throw new Error('AIのAPIエラー ' + code + ': ' + res.getContentText().slice(0, 300));

  var msg = JSON.parse(res.getContentText());
  if (msg.stop_reason === 'refusal') throw new Error('AIが読み取りを断った');
  if (msg.stop_reason === 'max_tokens') throw new Error('AIの出力が途中で切れた');
  var text = (msg.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  return JSON.parse(text);
}

// ---------------------------------------------------------------- シートへの記録

function toDate_(iso) {
  var p = iso.split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function dateAlreadyRecorded_(ss, iso) {
  var sh = ss.getSheetByName(SHEETS.DAILY);
  if (sh.getLastRow() < 2) return false;
  var tz = ss.getSpreadsheetTimeZone();
  var values = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
  return values.some(function (r) {
    return r[0] instanceof Date && Utilities.formatDate(r[0], tz, 'yyyy-MM-dd') === iso;
  });
}

function writeDay_(ss, day) {
  var date = toDate_(day.date);
  var now = new Date();
  var t1 = table1Columns().map(function (c) { return day.table1[c]; });
  ss.getSheetByName(SHEETS.DAILY).appendRow([date].concat(t1, [day.machineTotal, day.deskNet, day.dayTotal, now]));

  var others = day.others.map(function (o) { return [date, o.cat, o.name, o.qty, o.amount]; });
  if (others.length) appendRows_(ss.getSheetByName(SHEETS.OTHERS), others);

  var lines = day.lines.map(function (l) { return [date, l.receipt, l.name, l.qty, l.amount]; });
  if (lines.length) appendRows_(ss.getSheetByName(SHEETS.LINES), lines);
}

function appendRows_(sh, rows) {
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

function logReview_(ss, fileName, message, status) {
  ss.getSheetByName(SHEETS.REVIEW).appendRow([new Date(), fileName, message, status]);
}

function toReview_(file, review, ss, reason) {
  file.moveTo(review);
  logReview_(ss, file.getName(), reason, '写真を「要確認」フォルダに保管');
}
