/**
 * MailInbox.gs — 問い合わせメールを仕分けし、返信の下書きを作り、業務ポータルに載せる。
 * 業務ポータルの Apps Script（「業務記録」スプレッドシート）に、ファイルとして追加して使う。
 * ポータルの Code.gs の関数（postNotice・appendCells・nextIdAuto・dateObj など）をそのまま使う。
 *
 * 流れ: 15分ごとに mailProcessInbox が動く
 *   → まだ処理していない受信メールを AI が読み、種類・至急かどうか・要約・下書き本文を返す
 *   → MailRules がラベル・下書き・宛先・ポータルに載せる内容を決める
 *   → Gmail にラベルと下書き、ポータルの「連絡」に投稿（苦情は「クレーム」シートにも対応中で記録）
 *   → 「メール問い合わせ」シートに1行記録
 *   ※ Carstay からの通知は AI を使わず、CarstayRules で見分けて「連絡」に投稿する（日程は職員が登録）
 * メールを自動で送ることはしない。
 *
 * 初回だけ: mailSetup を選んで [実行]（Gmail の権限の確認が出る）
 * ※ ポータルのウェブアプリを「新バージョン」でデプロイし直す必要はない（定期実行は保存済みのコードで動く）
 */

var MAIL_CONFIG = {
  MODEL: 'claude-opus-5-5',
  EFFORT: 'medium',
  USE_FALLBACKS: true,
  MAX_THREADS_PER_RUN: 5,
  TRIGGER_MINUTES: 15,
  SEARCH_QUERY: 'in:inbox -label:"AI仕分け/処理済み" newer_than:7d',
  LOG_SHEET: 'メール問い合わせ',
  FACILITY_SHEET: 'AI用_施設情報',
};

// ---------------------------------------------------------------- セットアップ

function mailSetup() {
  var R = MailRules;
  [R.LABELS.DONE, R.LABELS.URGENT, R.LABELS.PHONE, R.LABELS.NEEDS_STAFF].concat(R.CATEGORIES.map(function (c) {
    return R.LABEL_ROOT + '/' + c;
  })).concat([CarstayRules.LABEL]).forEach(mail_label_);

  var book = ss();
  if (!book.getSheetByName(MAIL_CONFIG.FACILITY_SHEET)) {
    var f = book.insertSheet(MAIL_CONFIG.FACILITY_SHEET);
    f.getRange(1, 1).setValue('施設情報（AI返信用）');
    f.getRange(2, 1).setValue('↓ A3 から下に facility-info.md の内容を貼り付けてください（1行に1行ずつ入ります）');
  }
  var log = book.getSheetByName(MAIL_CONFIG.LOG_SHEET) || book.insertSheet(MAIL_CONFIG.LOG_SHEET);
  if (log.getLastRow() === 0) {
    var header = ['受信日時', '種類', '至急', 'お名前', '件名', '要約', '職員が確認すること', '下書き', '下書きなしの理由', '連絡ID', 'Gmail'];
    log.appendRow(header);
    log.setFrozenRows(1);
    log.getRange(1, 1, 1, header.length).setFontWeight('bold');
  }

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'mailProcessInbox') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('mailProcessInbox').timeBased().everyMinutes(MAIL_CONFIG.TRIGGER_MINUTES).create();

  if (!PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY')) {
    Logger.log('APIキーが未設定です。プロジェクトの設定 → スクリプト プロパティに ANTHROPIC_API_KEY を追加してください。');
  }
  Logger.log('準備ができました。「' + MAIL_CONFIG.FACILITY_SHEET + '」シートに施設情報を貼り付けてください。');
}

function mail_label_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

// ---------------------------------------------------------------- 定期実行の本体

function mailProcessInbox() {
  // ポータルの書き込み（postNotice など）は ScriptLock を使うので、こちらは UserLock で「同時に2つ動かない」ようにする
  var lock = LockService.getUserLock();
  if (!lock.tryLock(1000)) return;
  try {
    mail_run_();
  } finally {
    lock.releaseLock();
  }
}

function mail_run_() {
  var me = Session.getEffectiveUser().getEmail().toLowerCase();
  // 施設情報は AI を使うときだけ読む（Carstay の通知は施設情報がなくても処理できるように）
  var cached = null;
  var facility = function () { return cached || (cached = mail_facilityInfo_()); };
  var threads = GmailApp.search(MAIL_CONFIG.SEARCH_QUERY, 0, MAIL_CONFIG.MAX_THREADS_PER_RUN);

  var posted = false;
  threads.forEach(function (thread) {
    try {
      if (mail_processThread_(thread, me, facility)) posted = true;
    } catch (e) {
      if (e && e.retryLater) return; // APIの混雑など。次回もう一度
      Logger.log('処理できなかったメール: ' + thread.getFirstMessageSubject() + ' / ' + e);
      thread.addLabel(mail_label_(MailRules.LABELS.NEEDS_STAFF));
      thread.addLabel(mail_label_(MailRules.LABELS.DONE));
      mail_log_([thread.getLastMessageDate(), 'エラー', '', '', thread.getFirstMessageSubject(), '', String(e), 'なし', 'AIの処理でエラー', '', thread.getPermalink()]);
    }
  });
  // ポータルの一時保存を捨てて、すぐに新しい連絡が見えるようにする
  if (posted) dataVersion(CacheService.getScriptCache(), true);
}

/** 1件処理する。ポータルに投稿したら true */
function mail_processThread_(thread, me, facility) {
  var R = MailRules;
  var messages = thread.getMessages();
  var msg = messages[messages.length - 1];
  if (R.extractAddress(msg.getFrom()).toLowerCase() === me) {
    thread.addLabel(mail_label_(R.LABELS.DONE)); // 最後が職場からの返信なら対応済み
    return false;
  }

  var body = msg.getPlainBody();

  // Carstay の通知は AI に渡さない
  var cs = CarstayRules.analyze(msg.getFrom(), msg.getSubject(), body);
  if (cs) return mail_processCarstay_(thread, msg, cs);

  var form = R.parseFormNotification(body);
  var ai = mail_classify_(facility(), msg.getFrom(), msg.getSubject(), form ? form.content : body, form);
  var act = R.decideActions(ai, form, msg.getFrom());

  // 1) 下書き（送信はしない）
  if (act.createDraft) {
    var text = R.withSignature(ai.draft_body);
    if (act.replyInThread) msg.createDraftReply(text);
    else GmailApp.createDraft(act.to, R.draftSubject(form, msg.getSubject()), text);
  }

  // 2) ポータルに掲載
  var name = form ? form.name : R.displayName(msg.getFrom());
  var subject = form ? form.subject : msg.getSubject();
  var received = form && form.receivedAt ? form.receivedAt : Utilities.formatDate(msg.getDate(), TZ, 'yyyy/MM/dd HH:mm');
  var noticeId = '';
  if (R.shouldPost(ai)) {
    var n = R.portalNotice(ai, form, { name: name, subject: subject, received: received, isForm: !!form, act: act });
    n.expires = addDays(todayStr(), R.PORTAL.DAYS);
    noticeId = postNotice(n, { n: R.PORTAL.POSTER }).id;
    if (ai.category === 'ご意見・苦情') mail_recordClaim_(ai, name, noticeId);
  }

  // 3) Gmail のラベル（最後に付ける。途中で失敗したら次回やり直せるように）
  act.labels.forEach(function (l) { thread.addLabel(mail_label_(l)); });

  mail_log_([
    msg.getDate(), ai.category, ai.urgent ? '至急' : '', name, subject, ai.summary,
    (ai.staff_checklist || []).join('\n'), act.createDraft ? 'あり' : 'なし', act.reasons.join(' / '),
    noticeId, thread.getPermalink(),
  ]);
  return !!noticeId;
}

/** Carstay の通知：業務連絡に「予約が入った／キャンセル」などを投稿する。投稿したら true */
function mail_processCarstay_(thread, msg, cs) {
  var C = CarstayRules;
  var received = Utilities.formatDate(msg.getDate(), TZ, 'yyyy/MM/dd HH:mm');
  var noticeId = '';
  if (cs.kind.post) {
    var n = C.portalNotice(cs.kind, cs.info, { subject: msg.getSubject(), received: received });
    n.expires = addDays(todayStr(), C.DAYS);
    noticeId = postNotice(n, { n: 'Carstay通知' }).id;
  }
  thread.addLabel(mail_label_(C.LABEL));
  thread.addLabel(mail_label_(MailRules.LABELS.DONE));
  mail_log_([
    msg.getDate(), 'Carstay：' + cs.kind.kind, cs.kind.important ? '重要' : '', '', msg.getSubject(),
    cs.info.reservationNo ? '予約番号 ' + cs.info.reservationNo : '', cs.kind.todo.join('\n'),
    'なし', 'Carstayの通知（AIは使わない）', noticeId, thread.getPermalink(),
  ]);
  return !!noticeId;
}

/** 苦情は「クレーム」シートにも「対応中」で記録 → ポータルの「対応が残っているもの」に出る */
function mail_recordClaim_(ai, name, noticeId) {
  var sheetName = MailRules.PORTAL.CLAIM_SHEET;
  var sh = ss().getSheetByName(sheetName);
  if (!sh) return;
  var today = todayStr();
  var vals = MailRules.claimFields(ai, name, today, noticeId);
  ['受付日', '発生日'].forEach(function (k) { vals[k] = dateObj(vals[k]); });
  withLock(function () {
    var first = sh.getRange(1, 1).getDisplayValue();
    if (/ID$/.test(first)) vals[first] = nextIdAuto(sheetName, first);
    appendCells(sheetName, vals);
  });
}

function mail_facilityInfo_() {
  var sh = ss().getSheetByName(MAIL_CONFIG.FACILITY_SHEET);
  if (!sh || sh.getLastRow() < 3) throw new Error('「' + MAIL_CONFIG.FACILITY_SHEET + '」シートに施設情報がありません');
  return sh.getRange(3, 1, sh.getLastRow() - 2, 1).getDisplayValues().map(function (r) { return r[0]; }).join('\n');
}

function mail_log_(row) {
  var sh = ss().getSheetByName(MAIL_CONFIG.LOG_SHEET);
  if (sh) sh.appendRow(row);
}

// ---------------------------------------------------------------- AI による仕分けと下書き

var MAIL_SYSTEM_PROMPT = [
  'あなたは温浴・プール施設の受付事務を手伝います。',
  '届いた問い合わせメールを読み、種類を判定し、職員向けの要約と、職員が確認してから送る返信の下書きを書きます。',
  '',
  '# 事実について（最重要）',
  '- 施設について書いてよい事実は、下の「施設情報」に書いてあることだけです。【要確認】と付いた行は事実として使わないでください。',
  '- 施設情報にないこと、職員にしか分からないこと（忘れ物が見つかったか、スクールの進級、貸室の空き、事故やトラブルの原因など）は、推測で書かず、',
  '  本文の該当箇所に【要記入：何を書くか】と入れてください。例：【要記入：忘れ物の確認結果】',
  '- 苦情では、ご不快な思いをさせたことへのおわびと、体調への気づかいは書いてよいですが、原因・過失・補償について認めたり約束したりしないでください。原因の説明は【要記入】にします。',
  '- 返信不要なもの（営業・広告、関係機関・取引先からの事務連絡）は draft_body を空文字にします。',
  '',
  '# 至急（urgent）',
  'けが・体調不良・事故・衛生や安全の問題・強い不満、または数日以内の日程の問い合わせは urgent を true にします。',
  '',
  '# summary（職員向けの要約）',
  '業務ポータルにスタッフ全員向けに掲載されます。1〜2文で、何が起きて何を求めているか。',
  'お客様のメールアドレス・電話番号・住所は書かないでください（名前は別に表示されます）。',
  '',
  '# 下書きの書き方（職員の実際の返信に合わせる）',
  '- 1行目は宛名。お名前の姓＋「様」（例：山田 様）。会社・団体からなら「会社名」の行の次に「お名前 様」。名前が分からなければ「お客様」。',
  '- 次に「いつもご利用いただき、誠にありがとうございます。」または「このたびはご連絡をいただき、誠にありがとうございます。」',
  '- 丁寧だが簡潔に。署名は書かない（自動で付きます）。',
  '',
  '# staff_checklist',
  '職員が対応・返信の前に確認すべきことを、短い箇条で挙げます（【要記入】の箇所、確認が必要な事実、電話での対応が良さそうな場合など）。',
].join('\n');

var MAIL_EXAMPLES = [
  '# 職員の実際の返信の例',
  '例1（忘れ物）:',
  '〇〇さま',
  'いつもご利用いただき、誠にありがとうございます。',
  'お問い合わせいただきました〇〇について、お忘れ物の保管場所を確認いたしましたが現時点では見当たりませんでした。',
  '見つかった場合はメールにてお知らせいたします。',
  '',
  '例2（苦情）:',
  '〇〇 様',
  'このたびはご来館いただき、またご連絡をいただき誠にありがとうございます。',
  '〇月〇日のご来館の際、ご不快な思いをおかけし、大変申し訳ございませんでした。お体の具合はいかがでしょうか。',
  '（原因の説明 ― 職員が記入）',
  'いただいたご意見をもとに、改善に努めてまいります。',
  '今後とも安心してご利用いただける施設づくりに努めてまいりますので、何卒よろしくお願い申し上げます。',
].join('\n');

var MAIL_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: MailRules.CATEGORIES },
    urgent: { type: 'boolean' },
    summary: { type: 'string' },
    staff_checklist: { type: 'array', items: { type: 'string' } },
    draft_body: { type: 'string' },
  },
  required: ['category', 'urgent', 'summary', 'staff_checklist', 'draft_body'],
  additionalProperties: false,
};

function mail_userMessage_(from, subject, content, form) {
  var lines = ['# 問い合わせ'];
  if (form) {
    lines.push('（ホームページのフォームから）');
    lines.push('受付日時: ' + form.receivedAt);
    lines.push('フォームの種別: ' + form.formCategory);
    lines.push('お名前: ' + form.name + '（' + form.kana + '）');
    lines.push('希望返信方法: ' + form.preferredReply);
    lines.push('件名: ' + form.subject);
  } else {
    lines.push('差出人: ' + from);
    lines.push('件名: ' + subject);
  }
  lines.push('本文:');
  lines.push(content);
  return lines.join('\n');
}

function mail_classify_(facility, from, subject, content, form) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY が未設定');

  var body = {
    model: MAIL_CONFIG.MODEL,
    max_tokens: 16000,
    system: MAIL_SYSTEM_PROMPT + '\n\n' + MAIL_EXAMPLES + '\n\n# 施設情報\n' + facility,
    output_config: { effort: MAIL_CONFIG.EFFORT, format: { type: 'json_schema', schema: MAIL_RESULT_SCHEMA } },
    messages: [{ role: 'user', content: mail_userMessage_(from, subject, content, form) }],
  };
  var headers = { 'x-api-key': apiKey, 'anthropic-version': '2026-10-21' };
  if (MAIL_CONFIG.USE_FALLBACKS) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', headers: headers,
    payload: JSON.stringify(body), muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  if (code === 429 || code === 529 || code >= 500) {
    var err = new Error('AIのAPIが混雑中 (' + code + ')');
    err.retryLater = true;
    throw err;
  }
  if (code !== 200) throw new Error('AIのAPIエラー ' + code + ': ' + res.getContentText().slice(0, 300));

  var msg = JSON.parse(res.getContentText());
  if (msg.stop_reason === 'refusal') throw new Error('AIが処理を断った');
  if (msg.stop_reason === 'max_tokens') throw new Error('AIの出力が途中で切れた');
  var text = (msg.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  return JSON.parse(text);
}
