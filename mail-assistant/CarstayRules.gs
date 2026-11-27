/**
 * CarstayRules.gs — Carstay からの通知メールを見分けて、ポータルに載せる内容を決める（純粋な処理）。
 * Carstay の通知には日程が載っていないので、「予約が入った」ことを業務連絡で知らせ、
 * 日程は職員が Carstay の管理画面で確認してポータルの「予約」に登録する。
 * AI は使わない（費用ゼロ・読み間違いなし）。
 *
 * ※ 件名の言葉は実際の通知メールで確かめてから使うこと。違っていたら KINDS の words を直す。
 */
var CarstayRules = (function () {
  /** 差出人のアドレスにこれが含まれていれば Carstay のメール */
  var SENDER_DOMAINS = ['carstay.jp', 'carstay.co.jp'];

  var LABEL = 'AI仕分け/Carstay';
  var CATEGORY = 'Carstay予約';   // 業務連絡の「区分」
  var DAYS = 7;                   // 業務連絡の掲載日数

  /**
   * 通知の種類。上から順に件名で判定する（「予約」という言葉は他の通知にも入るので、予約確定は最後に見る）。
   * post: ポータルに載せるか / important: ★重要にするか / todo: 職員がすること
   */
  var KINDS = [
    { kind: 'キャンセル', words: /キャンセル|取り?消/, post: true, important: true,
      title: '予約がキャンセルされました',
      todo: ['ポータルの「予約」で該当の予約を探し、状態を「キャンセル」にする'] },
    { kind: '変更', words: /変更/, post: true, important: true,
      title: '予約が変更されました',
      todo: ['Carstayの管理画面で新しい日程・人数を確認する', 'ポータルの「予約」の日程・人数を直す'] },
    { kind: '予約リクエスト', words: /リクエスト|承認|申請|仮予約/, post: true, important: true,
      title: '予約リクエストが届きました（承認待ち）',
      todo: ['Carstayの管理画面で日程を確認し、承認するか決める（承認の期限に注意）',
             '承認したら、ポータルの「予約」に登録する（区分「Carstay」）'] },
    { kind: 'メッセージ', words: /メッセージ|質問|問い合わせ/, post: true, important: false,
      title: 'ゲストからメッセージが届きました',
      todo: ['Carstayの管理画面でメッセージを読み、返信する'] },
    { kind: '予約確定', words: /予約|ご予約|確定|成立|完了/, post: true, important: false,
      title: '予約が入りました',
      todo: ['Carstayの管理画面で日程・人数を確認する', 'ポータルの「予約」に登録する（区分「Carstay」）'] },
  ];
  var OTHER = { kind: 'その他', post: false, important: false, title: 'Carstayからのお知らせ', todo: [] };

  // 毎回の本文に入っていそうな言葉。本文で判定するときは消してから見る
  var BOILERPLATE = /キャンセル(?:ポリシー|料|規定|について)|取消料|メッセージ(?:機能|はこちら)/g;

  function isCarstay(from) {
    var addr = String(from || '').toLowerCase();
    var m = addr.match(/<([^>]+)>/);
    if (m) addr = m[1];
    return SENDER_DOMAINS.some(function (d) { return addr.indexOf('@' + d) >= 0 || addr.indexOf('.' + d) >= 0; });
  }

  /** 件名で判定。件名で決まらなければ、決まり文句を消した本文の冒頭で判定 */
  function kindOf(subject, body) {
    var k = match_(String(subject || ''));
    if (k) return k;
    var head = String(body || '').replace(BOILERPLATE, '').slice(0, 400);
    return match_(head) || OTHER;
  }
  function match_(text) {
    for (var i = 0; i < KINDS.length; i++) if (KINDS[i].words.test(text)) return KINDS[i];
    return null;
  }

  /** 予約番号（見つからなければ空） */
  function reservationNo(subject, body) {
    var text = String(subject || '') + '\n' + String(body || '');
    var m = text.match(/(?:予約(?:番号|ID|No\.?|コード)|Reservation\s*(?:ID|No\.?|Number))\s*[：:#＃]?\s*([A-Za-z0-9][A-Za-z0-9_\-]{3,})/i);
    return m ? m[1] : '';
  }

  /** 管理画面へのリンク（Carstay のアドレスだけ。配信停止などは除く） */
  function adminLink(body) {
    var urls = String(body || '').match(/https?:\/\/[^\s<>()（）"'「」]+/g) || [];
    urls = urls.filter(function (u) {
      var host = (u.match(/^https?:\/\/([^\/?#]+)/) || [])[1] || '';
      return SENDER_DOMAINS.some(function (d) { return host === d || host.slice(-(d.length + 1)) === '.' + d; }) &&
        !/unsubscribe|配信停止|optout|opt-out|setting|mail_?setting/i.test(u);
    });
    var best = urls.filter(function (u) { return /reserv|booking|host|message|order/i.test(u); })[0];
    return best || urls[0] || '';
  }

  /**
   * 業務連絡の投稿内容。ゲストの名前・連絡先は載せない（管理画面で見る）。
   * meta: { subject, received }
   */
  function portalNotice(k, info, meta) {
    var no = info.reservationNo ? '（予約番号 ' + info.reservationNo + '）' : '';
    var subject = '【Carstay】' + k.title + no;
    if (subject.length > 100) subject = subject.slice(0, 99) + '…';

    var lines = ['種類：' + k.kind];
    if (meta.received) lines.push('受信：' + meta.received);
    if (info.reservationNo) lines.push('予約番号：' + info.reservationNo);
    lines.push('メールの件名：' + (meta.subject || '（件名なし）'));
    lines.push('');
    lines.push('※ Carstayのメールには日程が載っていません。日程は管理画面で確認してください。');
    lines.push('');
    lines.push('すること：');
    k.todo.forEach(function (t) { lines.push('・' + t); });
    if (info.link) { lines.push(''); lines.push('管理画面：' + info.link); }
    lines.push('');
    lines.push('Gmailでは「' + LABEL + '」ラベルで見られます。');
    lines.push('済んだら、この連絡にコメントで「登録済み」と残してください。');

    return { category: CATEGORY, important: !!k.important, subject: subject, body: lines.join('\n').slice(0, 5000) };
  }

  /** メール1通分をまとめて判定 */
  function analyze(from, subject, body) {
    if (!isCarstay(from)) return null;
    var k = kindOf(subject, body);
    return { kind: k, info: { reservationNo: reservationNo(subject, body), link: adminLink(body) } };
  }

  return {
    SENDER_DOMAINS: SENDER_DOMAINS, LABEL: LABEL, CATEGORY: CATEGORY, DAYS: DAYS, KINDS: KINDS,
    isCarstay: isCarstay, kindOf: kindOf, reservationNo: reservationNo, adminLink: adminLink,
    portalNotice: portalNotice, analyze: analyze,
  };
})();

if (typeof module !== 'undefined') module.exports = CarstayRules;
