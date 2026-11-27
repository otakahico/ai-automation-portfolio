/**
 * MailRules.gs — メール仕分けのルール（Gmail・AI・シートに依存しない純粋な処理）。
 * ポータルの Code.gs と名前がぶつからないよう、すべて MailRules の中に入れている。
 */
var MailRules = (function () {
  var CATEGORIES = [
    '利用案内',            // 営業時間・料金・設備など、施設情報で答えられるもの
    '忘れ物',
    'スイミングスクール',
    '貸室・大広間・団体',
    'ご意見・苦情',
    '関係機関・取引先',    // 消防・市役所・業者など。職員が対応する
    '営業・広告',          // 売り込み。返信もポータル掲載もしない
    'その他',
  ];

  var LABEL_ROOT = 'AI仕分け';
  var LABELS = {
    DONE: LABEL_ROOT + '/処理済み',
    URGENT: LABEL_ROOT + '/至急',
    PHONE: LABEL_ROOT + '/電話で折り返し',
    NEEDS_STAFF: LABEL_ROOT + '/要対応',
  };

  var PORTAL = {
    POSTER: 'メール自動仕分け',       // ポータルの「投稿者」に出る名前
    CATEGORY: 'メール問い合わせ',     // 業務連絡の「区分」
    DAYS: 7,                          // 業務連絡の掲載日数
    CLAIM_SHEET: 'クレーム',
  };

  var FORM_FIELDS = ['受付日時', '種別', 'お名前', 'フリガナ', 'メール', '電話', '希望返信方法', '件名'];

  /** ホームページのフォームから届いた通知メールなら、項目を取り出す。フォームでなければ null */
  function parseFormNotification(body) {
    var text = String(body || '').replace(/\r\n/g, '\n');
    var fields = {};
    FORM_FIELDS.forEach(function (f) {
      var m = text.match(new RegExp('^\\s*' + f + '\\s*[：:]\\s*(.*)$', 'm'));
      if (m) fields[f] = m[1].trim();
    });
    if (!('メール' in fields) || !('希望返信方法' in fields)) return null;

    var content = '';
    var c = text.match(/【お問い合わせ内容】\s*\n([\s\S]*?)(?:\n\s*-{10,}|$)/);
    if (c) content = c[1].trim();

    var emailMatch = fields['メール'].match(/[^\s<>()（）]+@[^\s<>()（）]+\.[^\s<>()（）]+/);
    return {
      receivedAt: fields['受付日時'] || '',
      formCategory: fields['種別'] || '',
      name: fields['お名前'] || '',
      kana: fields['フリガナ'] || '',
      email: emailMatch ? emailMatch[0] : '',
      phone: fields['電話'] || '',
      preferredReply: fields['希望返信方法'] || '',
      subject: fields['件名'] || '',
      content: content,
    };
  }

  /** "山田 太郎 <taro@example.com>" からアドレスだけ */
  function extractAddress(from) {
    var m = String(from || '').match(/<([^>]+)>/);
    return (m ? m[1] : String(from || '')).trim();
  }

  /** "山田 太郎 <taro@example.com>" から表示名だけ（なければアドレス） */
  function displayName(from) {
    var s = String(from || '');
    var m = s.match(/^\s*"?([^"<]*?)"?\s*</);
    return (m && m[1].trim()) || extractAddress(s);
  }

  /** ラベル・下書きを作るか・宛先を決める */
  function decideActions(ai, form, from) {
    var labels = [LABELS.DONE, LABEL_ROOT + '/' + ai.category];
    var reasons = [];
    var draft = true;

    if (ai.urgent) labels.push(LABELS.URGENT);
    if (ai.category === '営業・広告') { draft = false; reasons.push('営業・広告のため返信しない'); }
    if (ai.category === '関係機関・取引先') { draft = false; labels.push(LABELS.NEEDS_STAFF); reasons.push('関係機関・取引先のため職員が対応'); }

    var to = form ? form.email : extractAddress(from);
    if (form && /電話/.test(form.preferredReply) && !/どちら/.test(form.preferredReply)) {
      draft = false;
      labels.push(LABELS.PHONE);
      reasons.push('希望返信方法が電話');
    }
    if (draft && !to) { draft = false; labels.push(LABELS.NEEDS_STAFF); reasons.push('返信先のメールアドレスがない'); }
    if (draft && !String(ai.draft_body || '').trim()) { draft = false; labels.push(LABELS.NEEDS_STAFF); reasons.push('AIが下書きを作らなかった'); }
    if (draft && /【要記入/.test(ai.draft_body)) labels.push(LABELS.NEEDS_STAFF);

    return {
      labels: unique(labels),
      createDraft: draft,
      to: draft ? to : '',
      replyInThread: draft && !form,
      reasons: reasons,
    };
  }

  function draftSubject(form, originalSubject) {
    var base = form && form.subject ? form.subject : String(originalSubject || '');
    return /^Re[:：]/i.test(base) ? base : 'Re: ' + base;
  }

  var SIGNATURE = [
    '---------------------------------------------------------',
    '【施設名】',
    '【運営会社】',
    '',
    '【住所】',
    'TEL 【電話番号】  FAX 【FAX番号】',
    '---------------------------------------------------------',
  ].join('\n');

  function withSignature(body) {
    return String(body).replace(/\s+$/, '') + '\n\n' + SIGNATURE + '\n';
  }

  // ---------------------------------------------------------------- ポータルへの掲載

  /** ポータルに載せるか。営業・広告以外はすべて（返信を送るのは職員なので） */
  function shouldPost(ai) {
    return ai.category !== '営業・広告';
  }

  /**
   * 業務連絡の投稿内容。お客様の連絡先（メールアドレス・電話番号）は載せない。
   * meta: { name, subject, received, isForm, act }
   */
  function portalNotice(ai, form, meta) {
    var who = meta.name ? '（' + meta.name + (/様$/.test(meta.name) ? '' : '様') + '）' : '';
    var subject = (ai.urgent ? '【至急】' : '') + 'メール：' + (meta.subject || '（件名なし）') + who;
    if (subject.length > 100) subject = subject.slice(0, 99) + '…';

    var lines = [];
    lines.push('種類：' + ai.category + (meta.isForm ? '（ホームページのフォーム）' : ''));
    if (meta.received) lines.push('受信：' + meta.received);
    if (form && form.preferredReply) lines.push('希望返信方法：' + form.preferredReply);
    lines.push('');
    lines.push('要約：' + ai.summary);
    var list = (ai.staff_checklist || []).filter(String);
    if (list.length) {
      lines.push('');
      lines.push('確認すること：');
      list.forEach(function (x) { lines.push('・' + x); });
    }
    lines.push('');
    if (meta.act.createDraft) {
      lines.push('返信の下書き：あり（Gmailの「下書き」）。送る前に【要記入】を書き換えてください。');
    } else {
      lines.push('返信の下書き：なし（' + (meta.act.reasons.join('／') || '職員が対応') + '）');
    }
    lines.push('Gmailでは「' + LABEL_ROOT + '/' + ai.category + '」ラベルで見られます。');
    lines.push('対応したら、この連絡にコメントで「対応済み」と残してください。');

    var body = lines.join('\n');
    if (body.length > 5000) body = body.slice(0, 4999) + '…';
    return { category: PORTAL.CATEGORY, important: !!ai.urgent, subject: subject, body: body };
  }

  /**
   * 苦情を「クレーム」シートにも記録するときの値。シートにない列は書き込まれない（ポータルの setCells の仕様）。
   * 日付は "yyyy/MM/dd" の文字列で返す（シートに書く側で日付にする）。
   */
  function claimFields(ai, name, todayStr, noticeId) {
    return {
      '受付日': todayStr,
      '発生日': todayStr,
      '内容': ai.summary,
      '状況': ai.summary,
      '状態': '対応中',
      'お客様名': name || '',
      'お名前': name || '',
      '氏名': name || '',
      '受付方法': 'メール',
      '経路': 'メール',
      '備考': 'メール自動仕分けで登録' + (noticeId ? '（業務連絡 ' + noticeId + '）' : ''),
    };
  }

  function unique(arr) { return arr.filter(function (v, i) { return arr.indexOf(v) === i; }); }

  return {
    CATEGORIES: CATEGORIES, LABELS: LABELS, LABEL_ROOT: LABEL_ROOT, PORTAL: PORTAL,
    parseFormNotification: parseFormNotification, extractAddress: extractAddress, displayName: displayName,
    decideActions: decideActions, draftSubject: draftSubject, withSignature: withSignature,
    shouldPost: shouldPost, portalNotice: portalNotice, claimFields: claimFields,
  };
})();

if (typeof module !== 'undefined') module.exports = MailRules;
