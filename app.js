/**
 * 毎日英単語テスト
 *
 * 単語を 1 番から順に 1 日 30 問ずつ出題し、1 日に 3 本のテストを課す。
 *   1. 今日のテスト          … 未出題の 30 語
 *   2. 前日のテスト（強制）  … 前回受けた日とまったく同じ 30 問
 *   3. 間違い直しテスト      … 1 と 2 で間違えた問題だけ
 * 1 が終わるまで 2 は開けず、2 が終わるまで 3 は開けない。
 *
 * 保存先は localStorage のみ（サーバーなし）。保存しているデータの形は次の通り。
 *
 *   "vocab.users"             { "<メールアドレス>": { email, nickname, since } }
 *   "vocab.lastEmail"         "<メールアドレス>"            … 自動ログイン用
 *   "vocab.progress.<メール>" Progress
 *
 *   Progress = {
 *     version:       保存形式の版。古い版は読み捨てる
 *     nextWordIndex: 次のテストで出す先頭の単語（WORDS の添字）。
 *                    1 本目を終えたときだけ進む。開いただけの日は動かない
 *     days:          { "YYYY-MM-DD": Day }
 *     mistakeCounts: { "<英単語>": { count, lastDate } }  … 間違えた回数
 *     createdAt:     "YYYY-MM-DD"
 *   }
 *   Day  = { wordIndexes: number[], previousDate: string|null, tests: { [テストID]: Test } }
 *          previousDate は 2 本目に出す日。前に 1 本目を終えた日を指す。
 *          tests には 3 本のテストのほか、自由に受けるテスト（random / reviewWrong）も入る。
 *          自由テストは受けるたびに作り直すので、引き継ぎコードには含めない。
 *   Test = { questions: Question[], finished: boolean,
 *            skipped?, noMistakes?, sourceDate?, finishedAt? }
 *   Question = { wordIndex, format, choices: string[4], answerIndex, chosenIndex: number|null }
 */
(function () {
  'use strict';

  /* ============================================================ 設定・定数 */

  var WORDS = window.WORDS || [];          // words.js が入れる { no, page, en, ja } の配列
  var WORD_COUNT = WORDS.length;

  var QUESTIONS_PER_TEST = 30;             // 1 日に出す語数。一巡の最後の日だけ、余った語数になる
  var CHOICE_COUNT = 4;                    // 選択肢の数

  /** 出題形式。英単語を見せて意味を選ばせるか、その逆か。 */
  var ASK_MEANING = 'askMeaning';
  var ASK_WORD = 'askWord';

  /** 1 日に受ける 3 本のテスト。この順に受けなければならない。 */
  var TESTS = [
    { id: 'today',    badge: '1', title: '今日のテスト' },
    { id: 'previous', badge: '2', title: '前日のテスト（強制）' },
    { id: 'mistakes', badge: '3', title: '間違い直しテスト' }
  ];
  var TEST_IDS = TESTS.map(function (test) { return test.id; });

  /**
   * 自由に受けるテスト。上の 3 本とは別で、順番の強制はなく、1 日に何回でも受けられる。
   *   random      … これまでに出題された単語から 20 問
   *   reviewWrong … これまでに間違えた単語から 10 問
   * どちらも受けるたびに作り直す（毎回ちがう組み合わせになる）。
   * 日ごとの成績としては残さず、間違いだけが「間違えた単語」に加算される。
   */
  var FREE_TESTS = [
    { id: 'random', badge: '★', title: 'ランダム復習テスト', count: 20,
      summary: 'これまでに出題された単語から、順不同で出します。',
      empty: '今日のテスト①を終えると受けられます。' },
    { id: 'reviewWrong', badge: '✗', title: '間違いだけ復習テスト', count: 10,
      summary: 'これまでに間違えた単語だけを、順不同で出します。',
      empty: 'まだ間違えた単語がありません。' }
  ];
  var FREE_TEST_IDS = FREE_TESTS.map(function (test) { return test.id; });

  function isFreeTest(testId) {
    return FREE_TEST_IDS.indexOf(testId) >= 0;
  }

  function testInfo(testId) {
    return TESTS.concat(FREE_TESTS)
      .filter(function (test) { return test.id === testId; })[0];
  }

  /** 英単語から単語データを引くための索引（間違い回数は英単語をキーに保存するため）。 */
  var WORD_BY_EN = {};
  WORDS.forEach(function (word) { WORD_BY_EN[word.en] = word; });

  /** 訳から単語データを引くための索引（選択肢に反対側を並べて書くため）。 */
  var WORD_BY_JA = {};
  WORDS.forEach(function (word) { WORD_BY_JA[word.ja] = word; });

  /**
   * 選択肢に書いてある文字列から、その語の反対側を返す。
   * 意味を選ぶ問題なら英単語、単語を選ぶ問題なら訳。
   * 単語リストには同じ英単語も同じ訳もないので、文字列から一意に引ける。
   */
  function choiceWord(text, format) {
    return (format === ASK_MEANING ? WORD_BY_JA[text] : WORD_BY_EN[text]) || null;
  }

  function choiceCounterpart(text, format) {
    var word = choiceWord(text, format);
    if (!word) return '';
    return format === ASK_MEANING ? word.en : word.ja;
  }

  /* ------------------------------------------------------------ 品詞 */

  /*
   * 品詞は 2 か所で使う。
   *   1. 単語の前に出す記号（名・動・形・副・前）
   *   2. 4 択の選択肢をそろえる区分
   * 2 で品詞が混ざると、意味の形を見るだけで答えが絞れてしまう
   *（動詞の問題に名詞の選択肢が 3 つ並ぶ、など）。
   *
   * 品詞は意味の書き方から見分ける。
   *   「〜を」「〜に」で始まる       → 動詞
   *   「〜な」「〜の」「〜い」で終わる → 形容詞
   *   「〜に」「〜と」で終わる        → 副詞
   *   どれでもない                   → 名詞
   *
   * ただし、この見分け方で合わない語もかなりある。前置詞・接続詞（via、
   * despite など）は意味が「〜」で始まるので動詞と区別できず、副詞（nearly、
   * mostly など）は意味が「〜に」で終わらないので名詞に見える。
   * そういう語は、すぐ下の POS_OVERRIDES に品詞ごとに名指しで書いておく。
   */

  var NOUN = '名詞';
  var VERB = '動詞';
  var ADJECTIVE = '形容詞';
  var ADVERB = '副詞';
  var PREPOSITION = '前置詞・接続詞';

  /**
   * 規則だけでは正しい品詞にならない語を、品詞ごとに名指しで書き出す。
   * 意味の書き方（日本語）と英語の品詞がずれる語がこれだけある。
   * 単語を足したり意味を書き直したときは、ここも見直す。
   */
  var POS_OVERRIDES = {};
  POS_OVERRIDES[ADJECTIVE] = [
    // 意味が「〜する」「〜な」以外の形で終わるため、動詞や名詞に見える形容詞。
    'bilingual', 'brilliant', 'widespread', 'visible', 'controversial',
    'imaginative', 'misleading', 'punctual', 'dizzy', 'intriguing',
    'perpetual', 'conspicuous', 'loose',
    // 意味が「〜して」「〜で」で終わる形容詞。副詞にも名詞にも見える。
    'eager', 'anxious', 'ashamed', 'grateful', 'jealous', 'fond', 'awake',
    // 「〜するのをいやがらない」は「〜ない」の規則に当たるが、willing は形容詞。
    'willing',
    // 「〜したい気がする」は動詞に見えるが、inclined は形容詞。
    'inclined'
  ];
  POS_OVERRIDES[ADVERB] = [
    // 意味が「〜に」「〜と」で終わらないため、名詞に見える副詞。
    'probably', 'nevertheless', 'altogether', 'utterly', 'necessarily',
    'afterward', 'nearly', 'exactly', 'occasionally', 'somehow',
    'frequently', 'moreover', 'apparently', 'mostly', 'approximately',
    'overnight', 'lately', 'barely', 'accordingly', 'virtually',
    'somewhat', 'seemingly', 'thereby', 'namely'
  ];
  POS_OVERRIDES[NOUN] = [
    // 意味が「〜い」「〜ず」「〜な」で終わるため、形容詞や動詞に見える名詞。
    'laughter', 'behavior', 'curse', 'junk', 'drought', 'trap'
  ];
  POS_OVERRIDES[VERB] = [
    // 意味が「〜ている」「〜がある」で終わるため、形容詞に見える動詞。
    'tend', 'afford', 'weigh', 'owe', 'resemble', 'deserve'
  ];
  POS_OVERRIDES[PREPOSITION] = [
    // 意味が「〜」で始まるので、形だけでは動詞と見分けがつかない前置詞・接続詞。
    // 「〜を決心する」の中に「〜経由で」が混ざらないよう、名指しで分ける。
    'throughout', 'unlike', 'besides', 'beyond', 'within', 'unless',
    'except', 'whether', 'despite', 'beneath', 'whereas', 'via',
    'owing', 'lest', 'in spite of',
    // nor は接続詞。意味が「〜もまた〜ない」なので副詞に見えてしまう。
    'nor'
  ];

  /** 単語 -> 品詞。POS_OVERRIDES を引きやすい向きに直したもの。 */
  var POS_BY_WORD = {};
  Object.keys(POS_OVERRIDES).forEach(function (pos) {
    POS_OVERRIDES[pos].forEach(function (en) {
      POS_BY_WORD[en] = pos;
    });
  });

  var NOMINALIZER = /(もの|こと|ひと|ところ|とき|人|所|物|事)$/;
  var ADJECTIVE_TAIL = /(できる|ている|がある|のある|にある|に値する)$/;
  var VERB_TAIL = /[うくぐすずつぬふぶむるゆ]$/;

  /** いちばん最初の語義。「〜を捨てる、放棄する」なら「〜を捨てる」。 */
  function firstSense(ja) {
    return ja.split('、')[0].replace(/（[^）]*）/g, '');
  }

  /** その単語の品詞。名指しの表が優先で、なければ意味の書き方から見分ける。 */
  function partOfSpeech(word) {
    if (POS_BY_WORD[word.en]) return POS_BY_WORD[word.en];
    var sense = firstSense(word.ja);
    if (NOMINALIZER.test(sense)) return NOUN;
    if (sense.indexOf('〜') >= 0 && /ない$/.test(sense)) return ADVERB;   // 「めったに〜ない」
    if (ADJECTIVE_TAIL.test(sense) || /[なのいた]$/.test(sense)) return ADJECTIVE;
    if (sense.charAt(0) === '〜') return VERB;
    if (/[にと]$/.test(sense)) return ADVERB;
    if (VERB_TAIL.test(sense)) return VERB;
    return NOUN;
  }

  /**
   * 選択肢をそろえるための区分。品詞よりも細かく、動詞だけは意味が「〜」で
   * 始まるかどうかで分ける。「〜」が付く語と付かない語を混ぜると、
   * 「〜」の有無だけで答えが浮いてしまうため。
   */
  function choiceGroup(word) {
    var pos = partOfSpeech(word);
    if (pos !== VERB) return pos;
    return firstSense(word.ja).charAt(0) === '〜' ? '動詞（〜あり）' : '動詞（〜なし）';
  }

  /** 区分ごとの単語の添字。ダミーの選択肢はここから選ぶ。 */
  var WORDS_BY_CHOICE_GROUP = {};
  WORDS.forEach(function (word, index) {
    var group = choiceGroup(word);
    (WORDS_BY_CHOICE_GROUP[group] = WORDS_BY_CHOICE_GROUP[group] || []).push(index);
  });

  /*
   * 画面に出す品詞の記号。四角の中に 1 文字で出す。
   * 四角だけ見て分かるよう、マウスを乗せたときの説明には品詞の名前を出す。
   */
  var POS_MARKS = {};
  POS_MARKS[NOUN] = { mark: '名', css: 'noun' };
  POS_MARKS[VERB] = { mark: '動', css: 'verb' };
  POS_MARKS[ADJECTIVE] = { mark: '形', css: 'adj' };
  POS_MARKS[ADVERB] = { mark: '副', css: 'adv' };
  POS_MARKS[PREPOSITION] = { mark: '前', css: 'prep' };

  /** 単語の品詞を四角囲みの 1 文字で表す。分からないときは何も出さない。 */
  function posTag(word) {
    var pos = partOfSpeech(word);
    var label = POS_MARKS[pos];
    if (!label) return '';
    return '<span class="pos pos-' + label.css + '" title="' + pos + '">' +
      label.mark + '</span>';
  }

  /* ============================================================ 保存まわり */

  var USERS_KEY = 'vocab.users';
  var LAST_EMAIL_KEY = 'vocab.lastEmail';
  var PROBE_KEY = 'vocab.probe';
  var PROGRESS_VERSION = 1;

  /**
   * この端末で localStorage が本当に使えるか、起動時に 1 度だけ確かめる。
   * プライベートモードや、保存をブロックするブラウザでは書けても読み戻せないことがある。
   * 気づかないまま使い続けると 1 日分の学習がまるごと消えるので、先に画面で知らせる。
   */
  var storageWorks = (function () {
    try {
      localStorage.setItem(PROBE_KEY, '1');
      var readBack = localStorage.getItem(PROBE_KEY);
      localStorage.removeItem(PROBE_KEY);
      return readBack === '1';
    } catch (error) {
      return false;
    }
  })();

  var saveFailed = false;   // 直前の保存に失敗したか（成功すると false に戻る）

  function progressKey(email) {
    return 'vocab.progress.' + email;
  }

  function readJson(key, fallback) {
    try {
      var stored = localStorage.getItem(key);
      return stored ? JSON.parse(stored) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      saveFailed = false;
    } catch (error) {
      // alert は環境によっては出ないので、画面上の警告で知らせる
      saveFailed = true;
    }
  }

  /** Date を "YYYY-MM-DD" にする。日付の比較と days のキーに使う。 */
  function dateKey(date) {
    date = date || new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  /** "2026-11-06" を "11月6日" にする。画面表示用。 */
  function formatDateJa(key) {
    var parts = key.split('-');
    return Number(parts[1]) + '月' + Number(parts[2]) + '日';
  }

  /* ============================================================ 現在の状態 */

  var currentUser = null;   // { email, nickname }
  var progress = null;      // 上のコメントにある Progress
  var screen = { name: 'home' };

  function emptyProgress() {
    return {
      version: PROGRESS_VERSION,
      nextWordIndex: 0,
      days: {},
      mistakeCounts: {},
      createdAt: dateKey()
    };
  }

  /** 保存済みの学習データを読む。形式が古い場合はあきらめて作り直す。 */
  function loadProgress(email) {
    var stored = readJson(progressKey(email), null);
    if (!stored || stored.version !== PROGRESS_VERSION) return emptyProgress();
    if (!stored.days) stored.days = {};
    if (!stored.mistakeCounts) stored.mistakeCounts = {};
    return stored;
  }

  function saveProgress() {
    if (currentUser) writeJson(progressKey(currentUser.email), progress);
  }

  /* ============================================================ 問題の作成 */

  function shuffle(list) {
    for (var i = list.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var swap = list[i];
      list[i] = list[j];
      list[j] = swap;
    }
    return list;
  }

  /** その出題形式で選択肢に並べる文字列（意味を選ぶなら日本語、単語を選ぶなら英語）。 */
  function choiceTextOf(word, format) {
    return format === ASK_MEANING ? word.ja : word.en;
  }

  var MAX_PICK_ATTEMPTS = 800;   // ダミーを引き直す上限。埋まらないまま延々と回さないための歯止め

  /** すべての単語の添字。区分の中だけで選択肢が埋まらなかったときの引き直し先。 */
  var ALL_WORD_INDEXES = WORDS.map(function (word, index) { return index; });

  /**
   * ダミーの選択肢を、4 つそろうまで pool（単語の添字の配列）から引いて picked に足す。
   * すでに使った文字列と、語義の頭が同じものは選ばない。
   * 「〜を捨てる」が 2 つ並ぶと、正解が 2 つあることになってしまうため。
   */
  function addDummyChoices(picked, pool, format, used) {
    var attempts = 0;
    while (picked.length < CHOICE_COUNT && attempts++ < MAX_PICK_ATTEMPTS) {
      var candidate = pool[Math.floor(Math.random() * pool.length)];
      var text = choiceTextOf(WORDS[candidate], format);
      var sense = firstSense(WORDS[candidate].ja);
      if (used.texts[text] || used.senses[sense]) continue;
      used.texts[text] = true;
      used.senses[sense] = true;
      picked.push(candidate);
    }
  }

  /**
   * 1 問作る。ダミーの選択肢だけをランダムに選ぶ。
   * 出題そのものの順番は単語の番号順のままで、ここでは入れ替えない。
   */
  function createQuestion(wordIndex, format) {
    var answer = WORDS[wordIndex];

    // 正解の単語も「使った」側に入れておく。これでダミーとして引き直されない。
    var used = { texts: {}, senses: {} };
    used.texts[choiceTextOf(answer, format)] = true;
    used.senses[firstSense(answer.ja)] = true;

    var pickedIndexes = [wordIndex];
    addDummyChoices(pickedIndexes, WORDS_BY_CHOICE_GROUP[choiceGroup(answer)], format, used);
    // 区分の語数が足りず 4 つ埋まらなかったときは、全体から埋める。
    // 選択肢が 3 つしかない問題が出るよりはましなので。
    addDummyChoices(pickedIndexes, ALL_WORD_INDEXES, format, used);
    shuffle(pickedIndexes);

    return {
      wordIndex: wordIndex,
      format: format,
      choices: pickedIndexes.map(function (index) {
        return choiceTextOf(WORDS[index], format);
      }),
      answerIndex: pickedIndexes.indexOf(wordIndex),
      chosenIndex: null
    };
  }

  /**
   * 1 テスト分の問題を作る。前半が英語→意味、後半が意味→英語で、半分ずつに分ける。
   * 一巡の最後の日は 30 語に満たないので、問題数はその日の語数から決める。
   */
  function createQuestions(wordIndexes) {
    var meaningCount = Math.round(wordIndexes.length / 2);
    return wordIndexes.map(function (wordIndex, position) {
      return createQuestion(wordIndex, position < meaningCount ? ASK_MEANING : ASK_WORD);
    });
  }

  /* ============================================================ 1 日の進行 */

  /** その日の 1 本目（今日のテスト）を終えているか。 */
  function isFirstTestFinished(day) {
    return !!(day.tests.today && day.tests.today.finished);
  }

  /** 2 本目で復習する日。date より前で、最後に 1 本目を終えた日を返す。 */
  function lastStudiedDate(date) {
    return Object.keys(progress.days)
      .filter(function (key) {
        return key < date && isFirstTestFinished(progress.days[key]);
      })
      .sort()
      .pop() || null;
  }

  /**
   * 出題範囲をその日の次の語へ進める。1 本目を終えたときだけ呼ぶ。
   * その日の範囲から計算するので、何度呼んでも二重には進まない。
   */
  function advanceWordRange(day) {
    progress.nextWordIndex =
      (day.wordIndexes[0] + day.wordIndexes.length) % WORD_COUNT;
  }

  /**
   * 開いただけで終わった過去の日の記録を消す。何も残っていない日なので、
   * 履歴にも引き継ぎコードにも出さず、保存するデータも増やさない。
   */
  function forgetUntouchedDays(before) {
    Object.keys(progress.days).forEach(function (date) {
      if (date < before && isUntouchedDay(progress.days[date])) {
        delete progress.days[date];
      }
    });
  }

  /**
   * 今日の記録を返す。まだなければ作る（出題範囲の先頭から 30 語を切り出す）。
   * 先頭位置を進めるのは 1 本目を終えたときだけなので、ここで作っただけでは
   * 範囲は動かない。開いて受けずにやめた日の 30 語は、次に受ける日にまた出る。
   */
  function todayRecord() {
    var today = dateKey();
    if (progress.days[today]) return progress.days[today];

    forgetUntouchedDays(today);
    var previousDate = lastStudiedDate(today);

    // 一巡の区切りを毎回そろえるため、末尾をまたがずにそこで打ち切る。
    // 2034 は 30 で割り切れないので、一巡の最後の日だけ 24 語になる。
    var takeCount = Math.min(QUESTIONS_PER_TEST, WORD_COUNT - progress.nextWordIndex);
    var wordIndexes = [];
    for (var i = 0; i < takeCount; i++) {
      wordIndexes.push(progress.nextWordIndex + i);
    }

    var previousDay = previousDate ? progress.days[previousDate] : null;
    progress.days[today] = {
      wordIndexes: wordIndexes,
      previousDate: previousDate,
      tests: {
        today: { questions: createQuestions(wordIndexes), finished: false },
        // 前日の記録がなければ受けようがないので、済んだものとして飛ばす
        previous: previousDay
          ? { questions: createQuestions(previousDay.wordIndexes), finished: false, sourceDate: previousDate }
          : { questions: [], finished: true, skipped: true }
      }
    };
    saveProgress();
    return progress.days[today];
  }

  /** 1・2 本目で間違えた問題を、単語の番号順に並べて返す。 */
  function mistakeQuestions(day) {
    var seen = {};
    var questions = [];
    ['today', 'previous'].forEach(function (testId) {
      (day.tests[testId].questions || []).forEach(function (question) {
        var wasWrong = question.chosenIndex !== null && question.chosenIndex !== question.answerIndex;
        var key = question.wordIndex + '/' + question.format;
        if (wasWrong && !seen[key]) {
          seen[key] = true;
          questions.push(createQuestion(question.wordIndex, question.format));
        }
      });
    });
    // 1 本目と 2 本目の間違いが混ざるので、ここでも番号順に並べ直す
    questions.sort(function (a, b) {
      if (a.wordIndex !== b.wordIndex) return a.wordIndex - b.wordIndex;
      return a.format === b.format ? 0 : (a.format === ASK_MEANING ? -1 : 1);
    });
    return questions;
  }

  /** 3 本目（間違い直し）を組み立てる。1・2 本目が終わってから呼ぶこと。 */
  function buildMistakeTest(day) {
    if (day.tests.mistakes) return day.tests.mistakes;

    var questions = mistakeQuestions(day);
    day.tests.mistakes = {
      questions: questions,
      finished: questions.length === 0,
      noMistakes: questions.length === 0
    };
    saveProgress();
    return day.tests.mistakes;
  }

  /* ------------------------------------------- 自由に受けるテスト */

  /**
   * これまでに出題された単語の添字。
   * 「今日のテスト」を終えた日の分だけを数える。まだ受けていない今日の 30 語は、
   * 一度も見ていないので「学習した単語」には入れない。
   */
  function studiedWordIndexes() {
    var seen = {};
    var indexes = [];
    Object.keys(progress.days).sort().forEach(function (date) {
      var day = progress.days[date];
      if (!day.tests.today || !day.tests.today.finished) return;
      (day.wordIndexes || []).forEach(function (wordIndex) {
        if (seen[wordIndex]) return;
        seen[wordIndex] = true;
        indexes.push(wordIndex);
      });
    });
    return indexes;
  }

  /** これまでに間違えた単語の添字。間違い回数は英単語をキーに持っているので引き直す。 */
  function mistakeWordIndexes() {
    var indexes = [];
    WORDS.forEach(function (word, index) {
      if (progress.mistakeCounts[word.en]) indexes.push(index);
    });
    return indexes;
  }

  function freeTestPool(testId) {
    return testId === 'reviewWrong' ? mistakeWordIndexes() : studiedWordIndexes();
  }

  /** 自由テストの問題数。たまっている語数が足りなければ、その分だけ出す。 */
  function freeTestSize(testId) {
    return Math.min(testInfo(testId).count, freeTestPool(testId).length);
  }

  /**
   * 自由テストを作る。何回でも受けられるよう、始めるたびに作り直す。
   * 出題順も選ぶ語も毎回シャッフルするので、同じ組み合わせは続かない。
   */
  function buildFreeTest(day, testId) {
    var picked = shuffle(freeTestPool(testId)).slice(0, testInfo(testId).count);
    day.tests[testId] = { questions: createQuestions(picked), finished: false, free: true };
    saveProgress();
    return day.tests[testId];
  }

  /** 途中のものがあれば続きから、終わっていれば新しく作り直して始める。 */
  function startFreeTest(testId) {
    var day = todayRecord();
    var test = day.tests[testId];
    if (!test || test.finished) test = buildFreeTest(day, testId);
    if (!test.questions.length) {
      showScreen('home');
      return;
    }
    showScreen('quiz', { testId: testId, questionIndex: null });
  }

  /** 今これから受けるべきテストの ID。3 本とも終わっていれば null。 */
  function currentTestId(day) {
    if (!day.tests.today.finished) return 'today';
    if (!day.tests.previous.finished) return 'previous';
    if (!buildMistakeTest(day).finished) return 'mistakes';
    return null;
  }

  function testScore(test) {
    var score = { total: 0, correct: 0, answered: 0 };
    if (!test || !test.questions) return score;
    score.total = test.questions.length;
    test.questions.forEach(function (question) {
      if (question.chosenIndex === null) return;
      score.answered++;
      if (question.chosenIndex === question.answerIndex) score.correct++;
    });
    return score;
  }

  /**
   * 開いただけで、1 問も答えずに終わった日か。
   * 中身のないテスト（前日の記録がない日の②など）は数に入れない。
   */
  function isUntouchedDay(day) {
    return TEST_IDS.every(function (testId) {
      var test = day.tests[testId];
      return !test || !test.questions.length || !testScore(test).answered;
    });
  }

  function isDayFinished(day) {
    return TEST_IDS.every(function (testId) {
      return day.tests[testId] && day.tests[testId].finished;
    });
  }

  /** 3 本すべて終えた日が何日続いているか。今日がまだ途中でも途切れた扱いにはしない。 */
  function streakLength() {
    var days = 0;
    var cursor = new Date();
    if (!isDayFinished(progress.days[dateKey(cursor)] || { tests: {} })) {
      cursor.setDate(cursor.getDate() - 1);   // 今日はこれから終わらせる分として数えない
    }
    while (progress.days[dateKey(cursor)] && isDayFinished(progress.days[dateKey(cursor)])) {
      days++;
      cursor.setDate(cursor.getDate() - 1);
    }
    return days;
  }

  /* ============================================================ 画面の土台 */

  var root = document.getElementById('app');

  var HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (char) { return HTML_ESCAPES[char]; });
  }

  /** 画面を切り替える。params は画面ごとの引数（表示するテストやページ番号など）。 */
  function showScreen(name, params) {
    screen = Object.assign({ name: name }, params || {});
    render();
    window.scrollTo(0, 0);
  }

  function onClick(selector, handler) {
    Array.prototype.forEach.call(root.querySelectorAll(selector), function (element) {
      element.addEventListener('click', handler);
    });
  }

  /** data-* 属性に入れた値を読んでハンドラに渡す。 */
  function onClickWithValue(attribute, handler) {
    onClick('[' + attribute + ']', function (event) {
      handler(event.currentTarget.getAttribute(attribute));
    });
  }

  /* ============================================================ 共通の部品 */

  /**
   * この端末では保存できない、という警告。
   * 黙って消えるのがいちばん困るので、どの画面でも先頭に出す。
   */
  function storageWarning() {
    if (storageWorks && !saveFailed) return '';
    return '<div class="warn-box">' +
      '<strong>この端末では学習の記録を保存できません。</strong>' +
      'このままだと、ブラウザを閉じたときに今日の記録が消えます。' +
      'プライベートモード（シークレットモード）を解除するか、別のブラウザで開いてみてください。' +
    '</div>';
  }

  function headerBar() {
    return storageWarning() + '<div class="appbar">' +
      '<div><strong>' + escapeHtml(currentUser.nickname) + '</strong> ' +
        '<span class="badge">連続 ' + streakLength() + ' 日</span>' +
        '<div class="who">' + escapeHtml(currentUser.email) + '</div></div>' +
      '<button class="btn-sm btn-ghost" data-go="logout">ログアウト</button>' +
    '</div>';
  }

  var NAV_ITEMS = [
    { screen: 'home',    label: 'ホーム' },
    { screen: 'wrong',   label: '間違えた単語' },
    { screen: 'browse',  label: '単語一覧' },
    { screen: 'history', label: '履歴' },
    { screen: 'transfer', label: '引き継ぎ' }
  ];

  function navTabs(activeScreen) {
    return '<div class="tabs">' + NAV_ITEMS.map(function (item) {
      var current = item.screen === activeScreen ? ' aria-current="true"' : '';
      return '<button data-go="' + item.screen + '"' + current + '>' + item.label + '</button>';
    }).join('') + '</div>';
  }

  function bindNav() {
    onClickWithValue('data-go', function (target) {
      if (target === 'logout') logout();
      else showScreen(target);
    });
  }

  /**
   * 単語帳の 1 行。
   * leading には行頭に出すもの（◯✗ や回数のバッジ）、trailing には行末に出すものを渡す。
   * 品詞の記号は単語のすぐ前に入れる。
   */
  function wordRow(word, leading, trailing) {
    return '<div class="wb-item">' +
      (leading || '') +
      posTag(word) +
      '<div class="en">' + escapeHtml(word.en) + '</div>' +
      '<div class="ja">' + escapeHtml(word.ja) + '</div>' +
      (trailing || '') +
    '</div>';
  }

  function mistakeBadge(word) {
    var record = progress.mistakeCounts[word.en];
    return record ? '<div class="count-pill">' + record.count + '回</div>' : '';
  }

  /* ============================================================ ログイン画面 */

  function renderLogin() {
    var users = readJson(USERS_KEY, {});
    var knownEmails = Object.keys(users);

    root.innerHTML = storageWarning() +
      '<h1>毎日英単語テスト</h1>' +
      '<p class="muted">全 ' + WORD_COUNT + ' 語を 1 番から順に、1 日 ' + QUESTIONS_PER_TEST + ' 問ずつ。</p>' +
      '<div class="card">' +
        '<h2>ログイン</h2>' +
        '<label for="email">メールアドレス</label>' +
        '<input id="email" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com">' +
        '<div id="loginHint" class="muted stack-top-xs" hidden></div>' +
        '<label for="nickname">ニックネーム<span class="muted">（はじめてのときだけ）</span></label>' +
        '<input id="nickname" type="text" autocomplete="nickname" placeholder="たろう">' +
        '<div id="loginError" class="err" hidden></div>' +
        '<p class="muted stack-top">2 回目からはメールアドレスだけで入れます。' +
          '学習データはこの端末のブラウザ内に保存されます（パスワードはありません）。</p>' +
        '<button id="startButton" class="btn-primary btn-block stack-top-xs">はじめる</button>' +
      '</div>' +
      (knownEmails.length ? knownUsersCard(users, knownEmails) : '');

    bindLoginForm(users);
  }

  function knownUsersCard(users, emails) {
    return '<div class="card"><h2>この端末の記録</h2>' + emails.map(function (email) {
      return '<div class="row between user-row">' +
        '<div><strong>' + escapeHtml(users[email].nickname) + '</strong>' +
          '<div class="muted">' + escapeHtml(email) + '</div></div>' +
        '<button class="btn-sm" data-login="' + escapeHtml(email) + '">続ける</button>' +
      '</div>';
    }).join('') + '</div>';
  }

  /**
   * Enter で送信する。ただし日本語入力の「変換の確定」は送信しない。
   *
   * ローマ字 → スペースで変換 → Enter で確定、という流れの最後の Enter まで
   * 送信として扱うと、ニックネームを打ち終える前に次の画面へ進んでしまう。
   * 変換中かどうかの見分け方はブラウザによって違うので、両方に備える。
   *   Chrome 系 … 確定の Enter 自体に isComposing が立つ
   *   Safari 系 … 先に compositionend が起きてから Enter が来る（isComposing は立たない）
   * 後者は直前に変換が終わったかどうかで見分ける。人が押し直すには短すぎる間隔なので、
   * 本当に送信したい 2 回目の Enter を取りこぼすことはない。
   */
  var COMPOSITION_GRACE_MS = 50;

  function bindEnterToSubmit(input, submit) {
    var composing = false;
    var composedAt = -Infinity;

    input.addEventListener('compositionstart', function () {
      composing = true;
    });
    input.addEventListener('compositionend', function (event) {
      composing = false;
      composedAt = event.timeStamp;
    });
    input.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter') return;
      if (composing || event.isComposing || event.keyCode === 229) return;
      if (event.timeStamp - composedAt < COMPOSITION_GRACE_MS) return;
      submit();
    });
  }

  function bindLoginForm(users) {
    var emailInput = document.getElementById('email');
    var nicknameInput = document.getElementById('nickname');
    var errorBox = document.getElementById('loginError');
    var hintBox = document.getElementById('loginHint');

    // ニックネームは埋めない。2 回目からは入力しないのがふつうだと分かるように。
    var lastEmail = localStorage.getItem(LAST_EMAIL_KEY);
    if (lastEmail && users[lastEmail]) emailInput.value = lastEmail;

    function savedUser() {
      return users[emailInput.value.trim().toLowerCase()] || null;
    }

    /** 打ち込んだメールアドレスが登録済みかどうかを、その場で知らせる。 */
    function updateHint() {
      var user = savedUser();
      hintBox.hidden = !emailInput.value.trim();
      hintBox.textContent = user
        ? 'おかえりなさい、' + user.nickname + ' さん。ニックネームは入れなくて大丈夫です。'
        : 'はじめての方です。ニックネームも入れてください。';
      nicknameInput.placeholder = user ? '変えたいときだけ入力' : 'たろう';
    }

    function showError(message) {
      errorBox.textContent = message;
      errorBox.hidden = false;
    }

    function submit() {
      var email = emailInput.value.trim().toLowerCase();
      var typed = nicknameInput.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return showError('メールアドレスの形式が正しくありません。');
      }

      // 2 回目からはメールアドレスだけでよい。名前は保存してあるものを使う。
      // 打ち込まれていればそちらを優先するので、改名もここでできる。
      var saved = users[email];
      var nickname = typed || (saved && saved.nickname) || '';
      if (!nickname) return showError('はじめての方は、ニックネームも入力してください。');
      login(email, nickname);
    }

    emailInput.addEventListener('input', updateHint);
    updateHint();

    document.getElementById('startButton').addEventListener('click', submit);
    [emailInput, nicknameInput].forEach(function (input) {
      bindEnterToSubmit(input, submit);
    });
    onClickWithValue('data-login', function (email) {
      login(email, users[email].nickname);
    });
  }

  function login(email, nickname) {
    var users = readJson(USERS_KEY, {});
    users[email] = {
      email: email,
      nickname: nickname,
      since: (users[email] && users[email].since) || dateKey()
    };
    writeJson(USERS_KEY, users);
    localStorage.setItem(LAST_EMAIL_KEY, email);

    currentUser = { email: email, nickname: nickname };
    progress = loadProgress(email);
    showScreen('home');
  }

  function logout() {
    currentUser = null;
    progress = null;
    showScreen('login');
  }

  /* ============================================================ ホーム画面 */

  function renderHome() {
    var day = todayRecord();
    var nextTestId = currentTestId(day);
    var finishedCount = TEST_IDS.filter(function (id) {
      return day.tests[id] && day.tests[id].finished;
    }).length;

    root.innerHTML = headerBar() + navTabs('home') +
      '<div class="card">' +
        '<div class="row between card-head">' +
          '<h2>' + formatDateJa(dateKey()) + 'のテスト</h2>' +
          '<span class="muted">' +
            (nextTestId ? '残り ' + (TEST_IDS.length - finishedCount) + ' テスト' : 'すべて完了 🎉') +
          '</span>' +
        '</div>' +
        TEST_IDS.map(function (id) { return testRow(day, id, nextTestId); }).join('') +
      '</div>' +
      startButtonOrFinishedNote(day, nextTestId) +
      freeTestsCard(day) +
      statsCard();

    bindNav();
    onClickWithValue('data-start', function (testId) {
      showScreen('quiz', { testId: testId, questionIndex: null });
    });
    onClickWithValue('data-free', startFreeTest);
    onClickWithValue('data-result', function (testId) {
      showScreen('result', { testId: testId });
    });
  }

  /** ホームに並ぶ 3 本のテストのうち 1 行分。 */
  function testRow(day, testId, nextTestId) {
    var test = day.tests[testId];
    var score = testScore(test);
    var info = testInfo(testId);
    var isNext = testId === nextTestId;

    var description = testDescription(day, testId, test);
    if (test && test.finished && score.total) {
      description += ' / ' + score.correct + '/' + score.total + ' 正解';
    }

    var action = '';
    if (isNext) {
      action = '<button class="btn-primary btn-sm" data-start="' + testId + '">' +
        (score.answered ? '再開' : '開始') + '</button>';
    } else if (test && test.finished && score.total) {
      action = '<button class="btn-sm" data-result="' + testId + '">単語帳</button>';
    }

    var state = (test && test.finished) ? 'done' : (isNext ? 'active' : '');
    return '<div class="stage ' + state + '">' +
      '<div class="num">' + (test && test.finished ? '✓' : info.badge) + '</div>' +
      '<div class="grow">' +
        '<div class="title">' + info.title + '</div>' +
        '<div class="sub">' + escapeHtml(description) + '</div>' +
      '</div>' +
      '<div class="act">' + action + '</div>' +
    '</div>';
  }

  function testDescription(day, testId, test) {
    if (testId === 'today') {
      var first = WORDS[day.wordIndexes[0]];
      var last = WORDS[day.wordIndexes[day.wordIndexes.length - 1]];
      return first.en + ' 〜 ' + last.en + '（' + first.no + '〜' + last.no + ' 番）';
    }
    if (testId === 'previous') {
      if (test.skipped) return '前日のテスト記録がないため、今日はスキップされます。';
      return formatDateJa(test.sourceDate) + ' と同じ ' + test.questions.length + ' 問（' +
        (test.finished ? '完了' : '必須') + '）';
    }
    if (!test) return '①②を終えると、間違えた問題だけが出題されます。';
    if (test.noMistakes) return '間違いなし — 出題する問題はありません。';
    return '①②で間違えた ' + test.questions.length + ' 問';
  }

  /** 3 本のテストの下に並べる、自由に受けるテスト。 */
  function freeTestsCard(day) {
    return '<div class="card stack-top">' +
      '<div class="row between card-head">' +
        '<h2>自由に受けるテスト</h2>' +
        '<span class="muted">1 日に何回でも</span>' +
      '</div>' +
      FREE_TESTS.map(function (info) { return freeTestRow(day, info); }).join('') +
    '</div>';
  }

  function freeTestRow(day, info) {
    var size = freeTestSize(info.id);
    var test = day.tests[info.id];
    var score = testScore(test);
    var inProgress = test && !test.finished && test.questions.length;

    var description = size ? info.summary + '（' + size + ' 問）' : info.empty;
    if (inProgress) {
      description += ' / 途中（第 ' + (score.answered + 1) + ' 問から）';
    } else if (test && test.finished && score.total) {
      description += ' / 前回 ' + score.correct + '/' + score.total + ' 正解';
    }

    var buttons = [];
    if (test && test.finished && score.total) {
      buttons.push('<button class="btn-sm" data-result="' + info.id + '">単語帳</button>');
    }
    if (size || inProgress) {
      buttons.push('<button class="btn-primary btn-sm" data-free="' + info.id + '">' +
        (inProgress ? '再開' : '受ける') + '</button>');
    }

    return '<div class="stage' + (inProgress ? ' active' : '') + '">' +
      '<div class="num">' + info.badge + '</div>' +
      '<div class="grow">' +
        '<div class="title">' + info.title + '</div>' +
        '<div class="sub">' + escapeHtml(description) + '</div>' +
      '</div>' +
      '<div class="act">' + buttons.join('') + '</div>' +
    '</div>';
  }

  function startButtonOrFinishedNote(day, nextTestId) {
    if (!nextTestId) {
      var next = progress.nextWordIndex === 0
        ? WORD_COUNT + ' 語を一巡しました。明日は ' + WORDS[0].en + ' に戻って、はじめから出題されます。'
        : '明日は ' + WORDS[progress.nextWordIndex].en + ' から出題されます。';
      return '<div class="note">今日のテストは ' + TEST_IDS.length + ' 本すべて終わりました。' +
        next + '</div>';
    }
    var label = testScore(day.tests[nextTestId]).answered ? '再開' : '開始';
    return '<button class="btn-primary btn-block" data-start="' + nextTestId + '">' +
      testInfo(nextTestId).title + 'を' + label + 'する</button>';
  }

  function statsCard() {
    var finishedDays = Object.keys(progress.days).filter(function (key) {
      return isDayFinished(progress.days[key]);
    }).length;
    // 今の一巡で何語目まで進んだか。一巡し終えると先頭位置が 0 に戻るので、
    // 1 本目を一度でも終えていれば全語数、まだなら 0 とみなす。
    var studied = Object.keys(progress.days).some(function (key) {
      return isFirstTestFinished(progress.days[key]);
    });
    var studiedWords = progress.nextWordIndex || (studied ? WORD_COUNT : 0);
    var mistakeWords = Object.keys(progress.mistakeCounts).length;

    return '<div class="card stack-top"><h2>これまで</h2>' +
      '<div class="score">' +
        '<div><span>' + finishedDays + '</span><small>完了した日</small></div>' +
        '<div><span>' + studiedWords + '</span><small>進んだ語数</small></div>' +
        '<div><span>' + mistakeWords + '</span><small>間違えた単語</small></div>' +
      '</div></div>';
  }

  /* ============================================================ テスト画面 */

  var keyboardHandler = null;

  function renderQuiz() {
    var day = todayRecord();
    var testId = screen.testId;
    var test = testId === 'mistakes' ? buildMistakeTest(day) : day.tests[testId];

    // 3 本のテストは受ける順番が固定。順番違いや終了済みを開こうとしたらホームに戻す。
    // 自由テストは順番の縛りがないので、この確認から外す。
    if (!test || !test.questions.length || test.finished ||
        (!isFreeTest(testId) && currentTestId(day) !== testId)) {
      showScreen('home');
      return;
    }

    var questionIndex = screen.questionIndex;
    if (questionIndex === null || questionIndex === undefined) {
      questionIndex = firstUnansweredIndex(test);
      screen.questionIndex = questionIndex;
    }

    var question = test.questions[questionIndex];
    var word = WORDS[question.wordIndex];
    var answered = question.chosenIndex !== null;
    var isLast = questionIndex + 1 >= test.questions.length;

    root.innerHTML =
      quizHeader(testId, test) +
      quizProgress(questionIndex, test.questions.length, question) +
      quizPrompt(question, word) +
      choiceButtons(question, answered) +
      (answered ? feedback(question, isLast) : '<p class="muted hint">キーボードの 1〜4 でも回答できます</p>');

    bindNav();
    onClickWithValue('data-choice', function (value) {
      answerQuestion(test, question, Number(value));
    });
    var nextButton = document.getElementById('nextQuestion');
    if (nextButton) {
      nextButton.addEventListener('click', function () { goToNextQuestion(test, questionIndex); });
    }
    bindKeyboard(test, question, questionIndex, answered);
  }

  function firstUnansweredIndex(test) {
    for (var i = 0; i < test.questions.length; i++) {
      if (test.questions[i].chosenIndex === null) return i;
    }
    return 0;
  }

  function quizHeader(testId, test) {
    var subtitle = '';
    if (testId === 'previous') {
      subtitle = '<div class="who">' + formatDateJa(test.sourceDate) + 'の復習</div>';
    } else if (isFreeTest(testId)) {
      subtitle = '<div class="who">自由に受けるテスト</div>';
    }
    // テスト中こそ「保存できていない」ことに気づいてほしいので、ここにも出す
    return storageWarning() + '<div class="appbar">' +
      '<div><strong>' + testInfo(testId).title + '</strong>' + subtitle + '</div>' +
      '<button class="btn-sm btn-ghost" data-go="home">中断</button>' +
    '</div>';
  }

  function quizProgress(questionIndex, total, question) {
    var percent = Math.round((questionIndex / total) * 100);
    return '<div class="qhead">' +
        '<span>第 ' + (questionIndex + 1) + ' 問 / ' + total + ' 問</span>' +
        '<span>' + (question.format === ASK_MEANING ? '英語 → 意味' : '意味 → 英語') + '</span>' +
      '</div>' +
      '<div class="bar"><i style="width:' + percent + '%"></i></div>';
  }

  function quizPrompt(question, word) {
    var askingMeaning = question.format === ASK_MEANING;
    return '<div class="prompt">' +
      '<div class="kind">' + (askingMeaning ? '次の単語の意味は？' : '次の意味を表す単語は？') + '</div>' +
      '<div class="word' + (askingMeaning ? '' : ' ja') + '">' +
        escapeHtml(askingMeaning ? word.en : word.ja) +
      '</div>' +
    '</div>';
  }

  function choiceButtons(question, answered) {
    return '<div class="choices">' + question.choices.map(function (choice, index) {
      var classes = 'choice';
      if (answered && index === question.answerIndex) classes += ' correct';
      else if (answered && index === question.chosenIndex) classes += ' wrong';

      // 回答した後は、選ばなかった選択肢にも反対側と品詞を書き足す。
      // 外した 3 語もその場で覚えられるようにするため。
      var word = answered ? choiceWord(choice, question.format) : null;
      var counterpart = word ? choiceCounterpart(choice, question.format) : '';
      var sub = counterpart
        ? '<span class="sub">' + posTag(word) + escapeHtml(counterpart) + '</span>'
        : '';

      return '<button class="' + classes + '" data-choice="' + index + '"' +
          (answered ? ' disabled' : '') + '>' +
        '<span class="k">' + (index + 1) + '</span>' + escapeHtml(choice) + sub +
      '</button>';
    }).join('') + '</div>';
  }

  function feedback(question, isLast) {
    var correct = question.chosenIndex === question.answerIndex;
    // 正解の単語と意味は選択肢そのものに出ているので、ここでは繰り返さない
    var message = correct ? '◯ 正解' : '✗ 不正解';
    return '<div class="feedback ' + (correct ? 'ok' : 'ng') + '">' + message + '</div>' +
      '<button class="btn-primary btn-block stack-top" id="nextQuestion">' +
        (isLast ? '結果を見る' : '次の問題へ') +
      '</button>';
  }

  /** 1〜4 で回答、Enter／Space で次の問題へ。 */
  function bindKeyboard(test, question, questionIndex, answered) {
    if (keyboardHandler) document.removeEventListener('keydown', keyboardHandler);
    keyboardHandler = function (event) {
      if (screen.name !== 'quiz') return;
      if (!answered && event.key >= '1' && event.key <= String(CHOICE_COUNT)) {
        event.preventDefault();
        answerQuestion(test, question, Number(event.key) - 1);
      } else if (answered && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        goToNextQuestion(test, questionIndex);
      }
    };
    document.addEventListener('keydown', keyboardHandler);
  }

  function answerQuestion(test, question, chosenIndex) {
    if (question.chosenIndex !== null) return;   // 二重回答を防ぐ
    question.chosenIndex = chosenIndex;

    var correct = chosenIndex === question.answerIndex;
    if (!correct) recordMistake(WORDS[question.wordIndex]);
    saveProgress();
    render();
    // 次へ進むのは「次の問題へ」を押したときだけ。勝手には進めない。
  }

  function recordMistake(word) {
    var record = progress.mistakeCounts[word.en] || { count: 0 };
    record.count++;
    record.lastDate = dateKey();
    progress.mistakeCounts[word.en] = record;
  }

  function goToNextQuestion(test, questionIndex) {
    if (questionIndex + 1 < test.questions.length) {
      screen.questionIndex = questionIndex + 1;
      render();
      window.scrollTo(0, 0);
      return;
    }
    test.finished = true;
    test.finishedAt = new Date().toISOString();
    // 1 本目を終えて初めて、出題範囲が次の語へ進む。
    if (screen.testId === 'today') advanceWordRange(todayRecord());
    saveProgress();
    showScreen('result', { testId: screen.testId });
  }

  /* ============================================================ 結果（単語帳） */

  function renderResult() {
    var day = todayRecord();
    var test = day.tests[screen.testId];
    if (!test || !test.questions.length) {
      showScreen('home');
      return;
    }

    var score = testScore(test);
    var nextTestId = currentTestId(day);
    var results = resultsByWord(test);

    root.innerHTML =
      '<h1>' + testInfo(screen.testId).title + ' 終了</h1>' +
      '<div class="card"><div class="score">' +
        '<div><span>' + score.correct + '/' + score.total + '</span><small>正解</small></div>' +
        '<div><span>' + Math.round((score.correct / score.total) * 100) + '%</span><small>正答率</small></div>' +
        '<div><span>' + (score.total - score.correct) + '</span><small>間違い</small></div>' +
      '</div></div>' +
      (isFreeTest(screen.testId)
        ? freeTestResultPrompt(screen.testId)
        : nextTestPrompt(day, nextTestId)) +
      '<div class="card stack-top">' +
        '<h2>出題された単語（' + results.length + ' 語）</h2>' +
        '<div class="wb">' + results.map(function (result) {
          var mark = '<div class="mk ' + (result.correct ? 'ok' : 'ng') + '">' +
            (result.correct ? '◯' : '✗') + '</div>';
          return wordRow(result.word, mark, '<div class="pg">No.' + result.word.no + '</div>');
        }).join('') + '</div>' +
      '</div>' +
      '<button class="btn-block stack-top-xs" data-go="home">ホームに戻る</button>';

    bindNav();
    onClickWithValue('data-start', function (testId) {
      showScreen('quiz', { testId: testId, questionIndex: null });
    });
    onClickWithValue('data-free', startFreeTest);
  }

  /** 自由テストの結果の下。何回でも受けられるので、その場でもう一度始められる。 */
  function freeTestResultPrompt(testId) {
    if (!freeTestSize(testId)) {
      return '<div class="note">おつかれさまでした。</div>';
    }
    return '<button class="btn-primary btn-block" data-free="' + testId + '">' +
      'もう一度 ' + testInfo(testId).title + ' を受ける</button>' +
      '<p class="muted center stack-top-sm">毎回ちがう組み合わせで出題されます</p>';
  }

  /** 同じ単語が 2 問に出た場合は 1 行にまとめ、1 つでも間違えていれば ✗ にする。 */
  function resultsByWord(test) {
    var results = [];
    var byWordIndex = {};
    test.questions.forEach(function (question) {
      if (!byWordIndex[question.wordIndex]) {
        byWordIndex[question.wordIndex] = { word: WORDS[question.wordIndex], correct: true };
        results.push(byWordIndex[question.wordIndex]);
      }
      if (question.chosenIndex !== question.answerIndex) {
        byWordIndex[question.wordIndex].correct = false;
      }
    });
    return results;
  }

  function nextTestPrompt(day, nextTestId) {
    if (!nextTestId) {
      return '<div class="note">今日のテストはこれで終わりです。おつかれさまでした 🎉</div>';
    }
    var note = nextTestId === 'mistakes'
      ? '<p class="muted center stack-top-sm">①②で間違えた ' +
          buildMistakeTest(day).questions.length + ' 問が出題されます</p>'
      : '';
    return '<button class="btn-primary btn-block" data-start="' + nextTestId + '">' +
      '続けて ' + testInfo(nextTestId).title + ' へ</button>' + note;
  }

  /* ============================================================ 間違えた単語 */

  function renderWrongWords() {
    var counts = progress.mistakeCounts;
    var entries = Object.keys(counts)
      .filter(function (en) { return WORD_BY_EN[en]; })   // 単語リストから消えた語は飛ばす
      .sort(function (a, b) {
        return counts[b].count - counts[a].count || WORD_BY_EN[a].no - WORD_BY_EN[b].no;
      });

    root.innerHTML = headerBar() + navTabs('wrong') +
      '<div class="card">' +
        '<h2>間違えた単語（' + entries.length + ' 語）</h2>' +
        '<p class="muted">間違えた回数の多い順。テストで間違えるたびに 1 回加算されます。</p>' +
        (entries.length
          ? '<div class="wb">' + entries.map(function (en) {
              var word = WORD_BY_EN[en];
              var badge = '<div class="count-pill">' + counts[en].count + '回</div>';
              return wordRow(word, badge, '<div class="pg">No.' + word.no + '</div>');
            }).join('') + '</div>'
          : '<div class="empty">まだありません。</div>') +
      '</div>';
    bindNav();
  }

  /* ============================================================ 単語一覧 */

  /*
   * 単語には 1 番から WORD_COUNT 番までの通し番号（words.js の no）がついていて、
   * 出題される順番とそろえてある。一覧はこの番号で区切って見せる。
   * 2000 語あまりを一度に並べると、古い端末では開くまで待たされるため。
   */
  var LIST_CHUNK = 200;              // 一覧を何語ずつに区切るか

  function listChunks() {
    var chunks = [];
    for (var start = 0; start < WORD_COUNT; start += LIST_CHUNK) {
      chunks.push({ start: start, end: Math.min(start + LIST_CHUNK, WORD_COUNT) });
    }
    return chunks;
  }

  function renderWordList() {
    var chunks = listChunks();
    // 範囲外の番号で開かれても落ちないよう、端に寄せる
    var currentIndex = Math.min(Math.max(Number(screen.chunk) || 0, 0), chunks.length - 1);
    var chunk = chunks[currentIndex];

    root.innerHTML = headerBar() + navTabs('browse') +
      '<div class="card">' +
        '<div class="row between card-head">' +
          '<h2>単語一覧（全 ' + WORD_COUNT + ' 語）</h2>' +
          '<span class="muted">' + (chunk.start + 1) + '〜' + chunk.end + ' 番</span>' +
        '</div>' +
        '<p class="muted">出題される順に 1 番から ' + WORD_COUNT + ' 番まで通し番号をつけています。</p>' +
        '<div class="tabs">' + chunks.map(function (item, index) {
          var current = index === currentIndex ? ' aria-current="true"' : '';
          return '<button data-chunk="' + index + '"' + current + '>' +
            (item.start + 1) + '〜' + item.end + '</button>';
        }).join('') + '</div>' +
        '<div class="wb">' + WORDS.slice(chunk.start, chunk.end).map(function (word) {
          return wordRow(word, '<div class="no">' + word.no + '</div>', mistakeBadge(word));
        }).join('') + '</div>' +
      '</div>';

    bindNav();
    onClickWithValue('data-chunk', function (index) {
      showScreen('browse', { chunk: Number(index) });
    });
  }

  /* ============================================================ 履歴 */

  function renderHistory() {
    // 開いただけで 1 問も答えなかった日は、書くことがないので行を出さない。
    var dates = Object.keys(progress.days)
      .filter(function (date) { return !isUntouchedDay(progress.days[date]); })
      .sort()
      .reverse();

    root.innerHTML = headerBar() + navTabs('history') +
      '<div class="card"><h2>履歴</h2>' +
        (dates.length
          ? '<table class="hist"><tbody>' + dates.map(historyRow).join('') + '</tbody></table>' +
            '<p class="muted stack-top-sm">列は ①今日のテスト ②前日の復習 ③間違い直し</p>'
          : '<div class="empty">まだ記録がありません。</div>') +
      '</div>';
    bindNav();
  }

  function historyRow(date) {
    var day = progress.days[date];
    var cells = TEST_IDS.map(function (testId) {
      var test = day.tests[testId];
      if (!test) return '—';                  // その日はまだ作られていない
      if (test.skipped) return 'skip';        // 前日の記録がなく、受けずに済んだ
      if (test.noMistakes) return '—';        // 間違いがなく、出題するものがなかった
      var score = testScore(test);
      return (test.finished ? '' : '…') + score.correct + '/' + score.total;
    });
    return '<tr>' +
      '<td>' + date + (date === dateKey() ? '（今日）' : '') + '</td>' +
      cells.map(function (cell) { return '<td>' + cell + '</td>'; }).join('') +
      '<td>' + (isDayFinished(day) ? '✓' : '') + '</td>' +
    '</tr>';
  }

  /* ============================================================ 引き継ぎ */

  /*
   * 学習の記録はこの端末のブラウザの中にしかない。端末を変えたときや、
   * ブラウザの設定で消えてしまったときに続きから再開できるよう、
   * 進み具合を 1 本の文字列にして持ち出せるようにしておく。
   *
   * 4 択の中身は書き出さない。画面に出るのは単語と意味と ◯✗ だけで、
   * ダミーの選択肢はその場で作り直せるため、持たなくても見た目は変わらない。
   *
   *   VT1|次に出す単語の番号|開始日|日ごとの記録|間違えた回数
   *   日ごとの記録 … 日付,先頭の単語番号,語数,1本目,2本目,3本目   を ";" でつなぐ
   *   各テスト     … "-" 未了 / "s" スキップ / "n" 間違いなし / 間違えた問番号を "." でつないだもの
   */
  var TRANSFER_PREFIX = 'VT1';

  /** 間違えた問題の番号を "." でつないだもの。全問正解なら空文字。 */
  function wrongSpec(test) {
    var wrong = [];
    (test.questions || []).forEach(function (question, index) {
      if (question.chosenIndex !== null && question.chosenIndex !== question.answerIndex) {
        wrong.push(index);
      }
    });
    return wrong.join('.');
  }

  function exportCode() {
    var days = Object.keys(progress.days).sort().map(function (date) {
      var day = progress.days[date];
      var fields = [date, day.wordIndexes[0], day.wordIndexes.length];
      TEST_IDS.forEach(function (testId) {
        var test = day.tests[testId];
        if (!test || !test.finished) fields.push('-');
        else if (test.skipped) fields.push('s');
        else if (test.noMistakes) fields.push('n');
        else fields.push(wrongSpec(test));
      });
      return fields.join(',');
    });

    var mistakes = Object.keys(progress.mistakeCounts).map(function (en) {
      return en + ':' + progress.mistakeCounts[en].count;
    });

    return btoa([
      TRANSFER_PREFIX, progress.nextWordIndex, progress.createdAt,
      days.join(';'), mistakes.join(';')
    ].join('|'));
  }

  /** spec に入っている番号の問題を「間違えた」状態にし、残りを「正解」にする。 */
  function markAnswers(questions, spec) {
    var wrong = {};
    String(spec).split('.').forEach(function (number) {
      if (number !== '') wrong[Number(number)] = true;
    });
    questions.forEach(function (question, index) {
      question.chosenIndex = wrong[index]
        ? (question.answerIndex + 1) % CHOICE_COUNT   // 正解以外ならどれでもよい
        : question.answerIndex;
    });
  }

  function restoreTest(wordIndexes, spec, sourceDate) {
    var test = { questions: createQuestions(wordIndexes), finished: false };
    if (sourceDate) test.sourceDate = sourceDate;
    if (spec === undefined || spec === '-') return test;
    markAnswers(test.questions, spec);
    test.finished = true;
    return test;
  }

  function importCode(code) {
    var payload = atob(String(code).replace(/\s+/g, ''));
    var parts = payload.split('|');
    if (parts[0] !== TRANSFER_PREFIX) throw new Error('形式が違います');

    var restored = {
      version: PROGRESS_VERSION,
      nextWordIndex: Number(parts[1]) || 0,
      days: {},
      mistakeCounts: {},
      createdAt: parts[2] || dateKey()
    };

    var previousDay = null;
    var previousDate = null;

    (parts[3] ? parts[3].split(';') : []).forEach(function (row) {
      var field = row.split(',');
      var date = field[0];
      var start = Number(field[1]);
      var count = Number(field[2]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(count > 0)) return;

      var wordIndexes = [];
      for (var i = 0; i < count; i++) wordIndexes.push((start + i) % WORD_COUNT);

      var day = {
        wordIndexes: wordIndexes,
        previousDate: previousDate,
        tests: {
          today: restoreTest(wordIndexes, field[3]),
          previous: (field[4] === 's' || !previousDay)
            ? { questions: [], finished: true, skipped: true }
            : restoreTest(previousDay.wordIndexes, field[4], previousDate)
        }
      };

      if (field[5] === 'n') {
        day.tests.mistakes = { questions: [], finished: true, noMistakes: true };
      } else if (field[5] !== undefined && field[5] !== '-') {
        var questions = mistakeQuestions(day);
        markAnswers(questions, field[5]);
        day.tests.mistakes = {
          questions: questions,
          finished: true,
          noMistakes: questions.length === 0
        };
      }

      restored.days[date] = day;
      // 2 本目に出すのは、最後に 1 本目を終えた日。受けずに終わった日は飛ばす。
      if (day.tests.today.finished) {
        previousDay = day;
        previousDate = date;
      }
    });

    (parts[4] ? parts[4].split(';') : []).forEach(function (entry) {
      var pair = entry.split(':');
      var count = Number(pair[1]);
      if (!pair[0] || !WORD_BY_EN[pair[0]] || !(count > 0)) return;
      restored.mistakeCounts[pair[0]] = { count: count };
    });

    return restored;
  }

  function saveTextFile(name, text) {
    var url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    var link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function renderTransfer() {
    root.innerHTML = headerBar() + navTabs('transfer') +
      '<div class="card">' +
        '<h2>記録を持ち出す</h2>' +
        '<p class="muted">このコードを控えておくと、別の端末で続きから始められます。' +
          '記録が消えてしまったときにも、これがあれば元に戻せます。</p>' +
        '<textarea id="exportCode" class="code" rows="4" readonly>' +
          escapeHtml(exportCode()) +
        '</textarea>' +
        '<div class="row stack-top-sm">' +
          '<button class="btn-sm" id="copyCode">コピーする</button>' +
          '<button class="btn-sm" id="saveFile">ファイルに保存</button>' +
          '<span class="muted" id="copyNote"></span>' +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<h2>記録を取り込む</h2>' +
        '<p class="muted">持ち出したコードを貼り付けて「取り込む」を押します。' +
          '<strong>この端末にいまある記録は消えます。</strong></p>' +
        '<textarea id="importCode" class="code" rows="4" placeholder="コードを貼り付けてください"></textarea>' +
        '<label class="check"><input type="checkbox" id="importConfirm"> ' +
          'いまの記録を上書きしてよい</label>' +
        '<div class="row stack-top-sm">' +
          '<button class="btn-sm btn-primary" id="runImport">取り込む</button>' +
          '<button class="btn-sm" id="pickFile">ファイルから読み込む</button>' +
          '<input id="importFile" type="file" accept=".txt,text/plain" hidden>' +
        '</div>' +
        '<div id="importError" class="err" hidden></div>' +
      '</div>';
    bindNav();
    bindTransfer();
  }

  function bindTransfer() {
    var codeBox = document.getElementById('exportCode');
    var note = document.getElementById('copyNote');
    var input = document.getElementById('importCode');
    var fileInput = document.getElementById('importFile');
    var errorBox = document.getElementById('importError');

    document.getElementById('copyCode').addEventListener('click', function () {
      codeBox.focus();
      codeBox.select();
      var manual = function () { note.textContent = '選択しました。手でコピーしてください。'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(codeBox.value).then(function () {
          note.textContent = 'コピーしました。';
        }, manual);
      } else {
        manual();
      }
    });

    document.getElementById('saveFile').addEventListener('click', function () {
      saveTextFile('英単語テスト_引き継ぎ_' + dateKey() + '.txt', codeBox.value);
    });

    document.getElementById('pickFile').addEventListener('click', function () {
      fileInput.click();
    });

    fileInput.addEventListener('change', function () {
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { input.value = String(reader.result).trim(); };
      reader.readAsText(file);
    });

    document.getElementById('runImport').addEventListener('click', function () {
      errorBox.hidden = true;
      var showError = function (message) {
        errorBox.textContent = message;
        errorBox.hidden = false;
      };
      if (!document.getElementById('importConfirm').checked) {
        return showError('上書きの確認にチェックを入れてください。');
      }
      var restored;
      try {
        restored = importCode(input.value);
      } catch (error) {
        return showError('コードを読み取れませんでした。全体をもう一度貼り付けてください。');
      }
      if (!Object.keys(restored.days).length) {
        return showError('コードに学習の記録が入っていません。');
      }
      progress = restored;
      saveProgress();
      showScreen('home');
    });
  }

  /* ============================================================ 画面の振り分け */

  var SCREENS = {
    login:   renderLogin,
    home:    renderHome,
    quiz:    renderQuiz,
    result:  renderResult,
    wrong:   renderWrongWords,
    browse:  renderWordList,
    history: renderHistory,
    transfer: renderTransfer
  };

  function render() {
    if (!currentUser) {
      renderLogin();
      return;
    }
    (SCREENS[screen.name] || renderHome)();
  }

  /* ============================================================ 起動 */

  function restoreLastSession() {
    var lastEmail = localStorage.getItem(LAST_EMAIL_KEY);
    var users = readJson(USERS_KEY, {});
    if (!lastEmail || !users[lastEmail]) return;
    currentUser = { email: lastEmail, nickname: users[lastEmail].nickname };
    progress = loadProgress(lastEmail);
  }

  restoreLastSession();
  render();
})();
