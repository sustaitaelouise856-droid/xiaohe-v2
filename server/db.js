'use strict';
// SQLite 数据层：试点阶段只用测试数据
// 用 Node 24 自带的 node:sqlite，不再依赖 better-sqlite3（免编译，npm ci 纯 JS）
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dataDir = process.env.XH_DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

// 数据库文件名：环境变量可覆盖，默认 xiaohe.sqlite（备份脚本用同样规则解析，保持一致）
const DB_FILE = process.env.XH_DB_FILE || 'xiaohe.sqlite';
// 时间约定（2026-10-01 修）：所有时间列统一存 UTC（datetime('now')）。
// 正式库旧表的默认值本来就是 UTC，混用北京时间会出错。
// 北京时间只用于：两天制日期判断（shanghaiDay()）、日志时间戳、备份文件名。
const db = new DatabaseSync(path.join(dataDir, DB_FILE));
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS lessons (
  lesson_id  TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS readings (
  reading_id TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  body_en    TEXT NOT NULL,
  audio_id   TEXT,
  note       TEXT
);

CREATE TABLE IF NOT EXISTS items (
  item_id      TEXT PRIMARY KEY,   -- 例: u2r1-v1-q03, 修订必须换新 id
  lesson_id    TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  step_no      INTEGER NOT NULL,   -- 课内顺序
  kind         TEXT NOT NULL,      -- teach | mcq | short
  prompt       TEXT NOT NULL,
  options_json TEXT,               -- mcq: 4 个选项的 JSON 数组
  answer       TEXT,               -- mcq: 'A'|'B'|'C'|'D'; short: 关键词
  answer_pos   INTEGER,            -- mcq: 正确答案下标 0..3
  audio_id     TEXT,
  skill        TEXT,               -- 考查的能力, 如 notice-update
  reading_id   TEXT,
  teach_html   TEXT,               -- teach 步骤的讲解内容(已转义的安全 HTML)
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS attempts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id      TEXT NOT NULL,
  helped       INTEGER NOT NULL DEFAULT 0,  -- 1=用过"老师教我"
  correct      INTEGER NOT NULL,             -- 1=答对
  answer_given TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// 生词本（2026-10-08）：阅读时点词收藏，localStorage 为主、服务端尽力同步
db.exec(`
CREATE TABLE IF NOT EXISTS vocab_words (
  word       TEXT PRIMARY KEY,
  zh         TEXT NOT NULL DEFAULT '',
  ph         TEXT NOT NULL DEFAULT '',
  sent       TEXT NOT NULL DEFAULT '',
  added_at   TEXT NOT NULL DEFAULT (datetime('now'))
);`);
module.exports = db;

// ---- 轻量迁移（试点期，可直接补列） ----
function ensureColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
ensureColumn('attempts', 'verdict', "TEXT DEFAULT 'wrong'"); // correct|typo|chinese|wrong|correct_retry|wrong_retry
ensureColumn('attempts', 'detail_json', 'TEXT');              // 逐项判分明细
ensureColumn('attempts', 'session_id', "TEXT DEFAULT ''");     // 同一次走课的会话 id（重答判定用）
ensureColumn('attempts', 'independent', 'INTEGER DEFAULT 0');  // 1=独立完成（练习：答对且无帮助；验证：首次答对）
ensureColumn('attempts', 'elapsed_ms', 'INTEGER');             // 本次作答用时（毫秒）：从题目出现到提交
ensureColumn('attempts', 'pasted', 'INTEGER DEFAULT 0');       // 2026-10-12：1=粘贴作答（不算独立完成）
ensureColumn('vocab_words', 'sent', 'TEXT');                  // 2026-10-12：生词带原句
ensureColumn('items', 'grading_json', 'TEXT');                // 简答题判分规格
ensureColumn('items', 'phase', "TEXT DEFAULT 'practice'");     // practice|validate|teach
db.exec(`
CREATE TABLE IF NOT EXISTS help_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
ensureColumn('help_events', 'session_id', "TEXT DEFAULT ''");
ensureColumn('help_events', 'level', 'INTEGER DEFAULT 1'); // 三级提示（2026-10-02）：1 指方向，2 高亮原句，3 给答案讲原因
ensureColumn('help_events', 'stuck_note', 'TEXT'); // 2026-11-20 求助梯子：L1 前孩子说的卡点（选填，如“看不懂题目”）
// 看答案前的猜测（2026-11-21 先看答案三道关 Gate 2）：点开答案前必须先写一句自己的想法，
// 蒙一个也行。只记猜测，不记作答；判分/门禁不读本表。
db.exec(`
CREATE TABLE IF NOT EXISTS answer_guesses (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  guess      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 课程进度（服务端记录，防重做）：单课单行；p1_started_day 为上海自然日 YYYY-MM-DD
db.exec(`
CREATE TABLE IF NOT EXISTS lesson_state (
  lesson_id      TEXT PRIMARY KEY,
  p1_started_day TEXT,
  p1_done        INTEGER NOT NULL DEFAULT 0,
  p2_done        INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 续课进度（服务端落盘，按题目ID记录，不按序号；动态插入的复习题不影响续课位置）
// 旧版浏览器 localStorage（pos 序号）首次打开时自动迁移到这里，之后以服务端为准
db.exec(`
CREATE TABLE IF NOT EXISTS progress (
  lesson_id  TEXT NOT NULL,
  part       INTEGER NOT NULL,
  item_id    TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (lesson_id, part)
);`);
// 每日签到（2026-10-11）：day 为上海自然日 YYYY-MM-DD，一天一行，服务端落盘不清缓存不丢
db.exec(`
CREATE TABLE IF NOT EXISTS checkins (
  day        TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 2026-10-17迁移：签到和闯关分开记。kind='manual'(成长页签到) | 'challenge'(每日闯关通关)
try {
  const cols = db.prepare("PRAGMA table_info(checkins)").all();
  const hasKind = cols.some(c => c.name === 'kind');
  if (!hasKind) {
    // 重建表以支持 (day, kind) 复合主键
    db.exec(`
      CREATE TABLE checkins_new (
        day        TEXT NOT NULL,
        kind       TEXT NOT NULL DEFAULT 'manual',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (day, kind)
      );
      INSERT INTO checkins_new(day, kind, created_at)
        SELECT day, 'manual', created_at FROM checkins;
      DROP TABLE checkins;
      ALTER TABLE checkins_new RENAME TO checkins;
    `);
    console.log('[db] checkins migrated: added kind column');
  }
} catch (e) { console.log('[db] checkins migration skip:', e.message); }
// 弱点事件：如下节课要复习的"英文书写"
db.exec(`
CREATE TABLE IF NOT EXISTS weakness_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  tag        TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// 课末弱点小结（2026-11-09）：跨课记住已点出的弱点；同一知识点在后一课再出现标"还没学会"；独立答对后消退
db.exec(`
CREATE TABLE IF NOT EXISTS weak_point_notes (
  point_key    TEXT PRIMARY KEY,
  label        TEXT NOT NULL DEFAULT '',
  first_lesson TEXT NOT NULL DEFAULT '',
  last_lesson  TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'open',
  times_seen   INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at   TEXT
);
`);
// 称号系统（2026-10-12 Elouise：mastery-based，不是打卡）：孩子凭真实掌握度获得
db.exec(`
CREATE TABLE IF NOT EXISTS titles (
  title_id   TEXT PRIMARY KEY,
  earned_at  TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 复测通过记录（2026-11-18：真学会颁发依据；纸上复测不在 attempts 表里，靠 Elouise 确认后填表）
// point：错题点，如 u1r2-s43 / unless；pass_date：上海自然日 YYYY-MM-DD（隔日计数按此去重）；
// source：Elouise 口头 | 纸单 | 语音留言
db.exec(`
CREATE TABLE IF NOT EXISTS retest_passes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  point      TEXT NOT NULL,
  pass_date  TEXT NOT NULL,
  source     TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// 故事复述记录（2026-11-18：故事复述者颁发依据；纸上句框或语音留言，经确认后填表）
db.exec(`
CREATE TABLE IF NOT EXISTS story_retells (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  story       TEXT NOT NULL,
  retell_date TEXT NOT NULL,
  source      TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// 复测队列表（2026-10-03）：copied/看答案过 → 待复测 → 下次学习自动出同一知识点换材料复测题
// 零帮助独立答对才算解决。h 上线前的历史"看答案过"记录从 weakness_events 回填。
db.exec(`
CREATE TABLE IF NOT EXISTS retest_queue (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id          TEXT NOT NULL,  -- 原题
  knowledge_point  TEXT NOT NULL,  -- 知识点维度（如 time/src），历史记录可能为通用标记
  status           TEXT NOT NULL DEFAULT 'pending',  -- pending|resolved
  source_session   TEXT NOT NULL DEFAULT '',
  variant_item_id  TEXT,           -- 复测用的题（换材料，P1 内容储备后填充）
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at      TEXT
);`);
// 练完自评（2026-11-18，DeepTutor 借鉴）：复测/变式答对后一键自评记得牢不牢。
// recall_rating 是历史记录（每点一次自评一行）；retest_queue 上的 next_due/recall_rating
// 是最新一次自评算出来的下次复测日期，供老师排 1/3/7 时参考。门禁计数不读 next_due（见部署清单）。
db.exec(`
CREATE TABLE IF NOT EXISTS recall_rating (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL,
  source     TEXT NOT NULL,
  rating     INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
ensureColumn('retest_queue', 'next_due', 'TEXT'); // 下次复测日期 YYYY-MM-DD（上海日）；NULL=按原 1/3/7 计划
ensureColumn('retest_queue', 'recall_rating', 'INTEGER'); // 最新一次自评 1|2|3
// 客户端错误日志表（2026-10-03 k包）
db.exec(`
CREATE TABLE IF NOT EXISTS client_errors (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message    TEXT,
  source     TEXT,
  lineno     INTEGER,
  colno      INTEGER,
  stack      TEXT,
  url        TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 学生问题反馈（2026-10-19 Elouise：学生端截图+文字反馈入口，不用她再给手机）
db.exec(`
CREATE TABLE IF NOT EXISTS student_feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  lesson_id  TEXT,
  step_no    INTEGER,
  item_id    TEXT,
  text       TEXT,
  image_b64  TEXT,
  url        TEXT,
  user_agent TEXT,
  status     TEXT NOT NULL DEFAULT 'new',
  reply      TEXT,
  replied_at TEXT
);`);
ensureColumn('student_feedback', 'images_json', 'TEXT'); // 2026-10-23：多张截图（JSON 数组）；image_b64 保留首图兼容
ensureColumn('student_feedback', 'student_deleted', 'INTEGER NOT NULL DEFAULT 0'); // 2026-10-24：学生端删除历史（软删除，仅学生端隐藏，后台保留）
ensureColumn('student_feedback', 'audio_blob', 'BLOB'); // 2026-11-18：跟老师说语音留言本体（30秒内，随库备份走；沿用口语录音 BLOB 存库做法）
ensureColumn('student_feedback', 'audio_mime', 'TEXT'); // 2026-11-18：语音 mime，如 audio/webm、audio/mp4
ensureColumn('student_feedback', 'audio_duration_s', 'INTEGER'); // 2026-11-18：语音时长（秒，上限30）
// 摸底诊断（2026-10-03 P2）：广播站"新人能力检测"
// 3段×15-20分钟，自适应（连错3停），两套平行卷A/B
db.exec(`
CREATE TABLE IF NOT EXISTS diagnostic_sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  form       TEXT NOT NULL,  -- A|B
  section    INTEGER NOT NULL,  -- 1|2|3
  status     TEXT NOT NULL DEFAULT 'active',  -- active|completed|abandoned
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);`);
db.exec(`
CREATE TABLE IF NOT EXISTS diagnostic_results (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      INTEGER NOT NULL,
  knowledge_point TEXT NOT NULL,  -- 知识点ID，如 vocab-l3, phonics, grammar-tense
  category        TEXT NOT NULL,  -- 单词量|拼读|语法|阅读|听力|写作|朗读
  status          TEXT NOT NULL,  -- 会了|不稳|不会|没测到
  correct         INTEGER NOT NULL DEFAULT 0,
  total           INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (session_id) REFERENCES diagnostic_sessions(id)
);`);
// 诊断作答明细（2026-10-03 P2）：每次提交记一条，verdict=correct|wrong|gave_up
db.exec(`
CREATE TABLE IF NOT EXISTS diagnostic_answers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      INTEGER NOT NULL,
  step            INTEGER NOT NULL,
  knowledge_point TEXT,
  category        TEXT,
  verdict         TEXT NOT NULL,  -- correct|wrong|gave_up|not_tested
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (session_id) REFERENCES diagnostic_sessions(id)
);`);
// 知识点掌握追踪（2026-10-03 P2）：没学|学过|会了|牢固
db.exec(`
CREATE TABLE IF NOT EXISTS knowledge_mastery (
  knowledge_point TEXT PRIMARY KEY,
  status          TEXT NOT NULL DEFAULT '没学',  -- 没学|学过|会了|牢固
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 故事选择持久化（2026-10-02 总指挥补充条款）：广播站剧情里学生的选择（如选哪首歌），
// 后续课程用 {{choice:key|默认文本}} 占位回调。单课单 key 单行，重复选直接覆盖。
db.exec(`
CREATE TABLE IF NOT EXISTS story_choices (
  lesson_id  TEXT NOT NULL,
  choice_key TEXT NOT NULL,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (lesson_id, choice_key)
);`);
// 单词掌握度（2026-10-17 Elouise：单词学习区升级，5级掌握制）
// level: 0陌生 1眼熟 2会认 3会拼 4掌握；答对+1，答错-1
db.exec(`
CREATE TABLE IF NOT EXISTS word_mastery (
  word       TEXT PRIMARY KEY,
  level      INTEGER NOT NULL DEFAULT 0,
  correct_n  INTEGER NOT NULL DEFAULT 0,
  wrong_n    INTEGER NOT NULL DEFAULT 0,
  last_at    TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 今晚先练作答（2026-11-18：纸上教法单搬到平板，替代手抄；只练，不计门禁、不清错题本、不颁称号）
// section: s43|s49|s12|king；field: think|explained|variant1|variant2|mnemonic|mnemonic_audio|cloze|cloze_why|retell1|retell2|retell3|retell_audio|moral
// correct: 闭卷变式/完形由服务端判 1/0；开放题（想一想/口诀/复述）为 NULL，等 Muse 事后判
// 语音本体 BLOB 存库，随库备份走（沿用 /api/feedback 语音做法）
// pasted 列（2026-11-18）：1=粘贴作答，只留痕、不改判分；旧库由 ensureColumn 补列
db.exec(`
CREATE TABLE IF NOT EXISTS tonight_practice (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  date             TEXT NOT NULL,
  section          TEXT NOT NULL,
  field            TEXT NOT NULL,
  answer_text      TEXT,
  correct          INTEGER,
  pasted           INTEGER NOT NULL DEFAULT 0,
  audio_blob       BLOB,
  audio_mime       TEXT,
  audio_duration_s INTEGER,
  user_agent       TEXT
);`);
// 2026-11-20 修：这行原来在文件头（表还没建），新库启动会崩（no such table: tonight_practice）。
// 生产库表已存在所以没爆；移到建表之后，新库和旧库都通。
ensureColumn('tonight_practice', 'pasted', 'INTEGER DEFAULT 0'); // 2026-11-18：1=粘贴作答（只留痕、不改判分）
// 今晚先练完成标记（2026-11-24 首页清晰化：练习页全部题答对过一次即记“今天练完了”，只记完成、不发答案、不判分；一天一行，幂等）
db.exec(`CREATE TABLE IF NOT EXISTS practice_done (
  day              TEXT PRIMARY KEY,
  done_at          TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 今晚先练逐题进度（2026-11-25：做完不显示/重开空白的修复；每道答对立刻记一题，打开先读当天进度恢复；只记完成、不判分、不计门禁、不进错题本、不写 attempts 表）
db.exec(`CREATE TABLE IF NOT EXISTS practice_progress (
  day        TEXT NOT NULL,
  qid        TEXT NOT NULL,
  correct    INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (day, qid)
);`);
// 睡前故事收听（2026-11-20：睡前 21:30 左右一篇约 10 分钟，单独计时，绝不混进学习分钟）
// session_id：客户端一次播放的随机 id；同一 session 多次上报只更新一行（UPSERT）。
// seconds_listened：本次播放累计听到的秒数（audio.currentTime 下限）；completed：1=播完。
// 学习分钟只读 attempts 表，故事行永远加不进去；夜画像另从本表汇总“睡前故事 X 分钟”。
db.exec(`
CREATE TABLE IF NOT EXISTS story_listens (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id       TEXT NOT NULL UNIQUE,
  story_id         TEXT NOT NULL,
  seconds_listened INTEGER NOT NULL DEFAULT 0,
  completed        INTEGER NOT NULL DEFAULT 0,
  started_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// 每周目标（2026-12-05 B2 自设目标 + 个人最佳）：一周一行，孩子周日晚上三选一亲手定。
// week：周一日期 YYYY-MM-DD（上海）；goal_key：opens|writing|first_try；
// target：opens/writing=次数，first_try=百分比；status：pending|met|missed（周结束时服务端核算落盘）。
// 只跟自己比，不排名；PB 最佳纪录由服务端从 attempts 实时算，不另建表。
db.exec(`
CREATE TABLE IF NOT EXISTS weekly_goals (
  week       TEXT PRIMARY KEY,
  goal_key   TEXT NOT NULL,
  target     REAL NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
