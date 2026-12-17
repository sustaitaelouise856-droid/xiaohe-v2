'use strict';
// 小禾英语 V2 试点服务(本阶段:本机运行,不对外开放)
//
// Google Drive 恢复（必须在 require('./db') 之前）
//
require('./gdrive-restore');
//
// 进程守护（2026-09-30）：stop.ps1 主动停服务时会写 data/.stop-intent 标记；
// 服务每次成功启动都删掉这个标记。看门狗（scripts/watchdog.js）只在
// "3101 无监听且无标记"时才拉起服务，避免和主动停服打架。
try {
  const _dd = process.env.XH_DATA_DIR ||
    require('path').join(__dirname, '..', 'data');
  require('fs').unlinkSync(require('path').join(_dd, '.stop-intent'));
} catch { /* 没有标记很正常 */ }

const express = require('express');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const auth = require('./auth');
const grade = require('./grade');
const attempts = require('./attempts');
const review = require('./review');
const retest = require('./retest');
const exams = require('./exams');
const weakness = require('./weakness');
const seed = require('./seed');
const { shanghaiDay } = require('./time');
const map = require('./map'); // 2026-11-18：知识点地图（DeepTutor 借鉴）
const bedtime = require('./bedtime'); // 2026-11-20：睡前故事（只听、不判分、单独计时）
const writing = require('./writing'); // 2026-11-21：整篇写作训练（五步流程，只练、不判分，等老师批改）
const speaking = require('./speaking'); // 2026-11-21：听说模拟（三块大件之一；只练，录音等 Muse 判）
const mock = require('./mock'); // 2026-11-21：月度限时模考

const app = express();
require('./sync-upload')(app, db);
app.use('/api/feedback', express.json({ limit: '12mb' })); // 2026-10-23：反馈多图需大 body，先于全局解析
app.use('/api/exam/speech', express.json({ limit: '6mb' })); // 2026-10-23：口语录音 base64 上传（单段上限 4MB），同上
app.use('/api/practice-tonight', express.json({ limit: '12mb' })); // 2026-11-18：今晚先练作答+语音（30秒内），同 /api/feedback
app.use('/api/speaking/record', express.json({ limit: '6mb' })); // 2026-11-21：听说录音 base64 上传（单段上限 4MB 字符），同 /api/exam/speech；必须在全局 256kb 之前，否则先被 256kb 拦掉
app.use(express.json({ limit: '256kb' }));
app.set('trust proxy', false);

const bootTime = Date.now();

// ---- 时间统一走 server/time.js（北京时间 Asia/Shanghai，不跟服务器本地时区） ----
function lessonState(lessonId) {
  const lid = lessonId || 'u2r1';
  let row = db.prepare('SELECT * FROM lesson_state WHERE lesson_id=?').get(lid);
  if (!row) {
    db.prepare('INSERT INTO lesson_state(lesson_id) VALUES(?)').run(lid);
    row = db.prepare('SELECT * FROM lesson_state WHERE lesson_id=?').get(lid);
  }
  return row;
}
// ?lesson= 白名单（2026-10-02）：参数给了但不在已入库课程（lessons 表）里 -> 400，
// 且校验通过前不得调 lessonState()，免得垃圾 lesson_id 在 lesson_state 里留一行。
function validLesson(lid) {
  try { if (db.prepare('SELECT 1 FROM lessons WHERE lesson_id=?').get(lid)) return true; }
  catch {}
  // 兜底（2026-10-18）：draft 学科（yw-/sx-）若 DB 未入库但文件存在，也放行——
  // loadLesson 本就从文件读，validLesson 不应成为单点故障
  try {
    return /^(yw-[a-z0-9]+|sx\d+)$/.test(lid) &&
           fs.existsSync(path.join(seed.contentDir(), `lesson-${lid}.json`));
  } catch { return false; }
}
function badLesson(res) { return res.status(400).json({ ok: false, error: 'bad_lesson' }); }
// ---- 故事选择持久化（2026-10-02 总指挥补充条款）：第 4 课起，广播站剧情里学生的选择
// （如选哪首歌点播）存进 story_choices；后续步骤用 {{choice:key|默认文本}} 占位回调已选的值。
// substituteChoices 是纯函数（可测试）：choices 为 {key: value}；没有已存值（或空串）时用占位里的默认值。
function substituteChoices(text, choices) {
  return String(text == null ? '' : text).replace(/\{\{choice:([^{}|]+)\|([^{}]*)\}\}/g, function (m, key, def) {
    const k = String(key).trim();
    const v = choices ? choices[k] : undefined;
    return (v == null || v === '') ? def : String(v);
  });
}
function loadChoices(lid) {
  const map = {};
  try {
    for (const r of db.prepare('SELECT choice_key, value FROM story_choices WHERE lesson_id=?').all(lid)) {
      map[r.choice_key] = r.value;
    }
  } catch { /* 老库第一次启动表可能不存在，就空着 */ }
  return map;
}
// 用时过短的轻提醒阈值（毫秒）：有阅读材料的题，首次作答快于此时提醒"再看一遍通知"
const NUDGE_MS = 5000;

// ---- 课程内容：按 lesson_id 加载（content/lesson-{id}.json），常驻内存 ----
// lesson_id 只允许 u2r<数字>（正课）或 review<数字>（练习课），防止路径穿越
const LESSON_CACHE = {};
// 练习课（练习模式）：正课全部学完后开放，可反复练（豁免防重做）
function isReviewLesson(lid) { return /^review\d+$/.test(String(lid || '')); }
// 每课巩固练（u6r1-consolidate 等）：可反复练（豁免防重做），错题进错题本，不计入每日 10 道门禁（2026-11-01）
// 2026-11-04 补：u3-consolidate 同属巩固练，lessonOf 修好后它的步骤能被找到，
// 防重做豁免必须同样覆盖它，否则学完一轮后无法再练（此前步骤找不到、检查被跳过才没暴露）。
function isConsolidateLesson(lid) { return /^(u[1-8]r\d+-consolidate|u3-consolidate)$/.test(String(lid || '')); }
function loadLesson(lessonId) {
  const lid = String(lessonId || 'u2r1');
  if (!/^(?:u[1-8]r\d+-consolidate|u[1-8]r\d+|review\d+|u3-consolidate|deep\d+|moon\d+|sx\d+|dict\d+|write\d+|yw-[a-z0-9]+|yw\d+-[a-z]+)$/.test(lid)) return null;
  if (!LESSON_CACHE[lid]) {
    const fp = path.join(seed.contentDir(), `lesson-${lid}.json`);
    if (!fs.existsSync(fp)) return null;
    const lesson = JSON.parse(fs.readFileSync(fp, 'utf-8'));
    const stepsByItem = {};
    for (const s of lesson.steps) {
      if (s.kind === 'mcq' || s.kind === 'short') stepsByItem[`${lid}-v${lesson.version}-s${s.step}`] = s;
    }
    LESSON_CACHE[lid] = { lesson, stepsByItem };
  }
  return LESSON_CACHE[lid];
}
// 从 item_id 反查 lesson_id（格式如 u2r2-v1-s10）
// 2026-11-04 修：旧正则 [a-z0-9]+ 含不了连字符，u*-consolidate / yw-* 的题号
// 全部返回 null，导致这些课的 /api/help 与 /api/attempt 拿不到步骤、帮助与反馈全空
// （隔离验证发现：孩子 11-03 在 u6r1-consolidate s2 点帮助只拿到空）。改贪婪 .+，
// 取最后一个 -v<版>-s<步> 之前的全部当前缀，与 1430/1464 行的解析口径一致。
function lessonOf(itemId) {
  const m = /^(.+)-v\d+-s\d+$/i.exec(String(itemId || ''));
  return m ? m[1] : null;
}
// 逻辑题号：去掉 -v<版本>-，同一道题跨版本算同一题（u2r2-v1-s5 与 u2r2-v3-s5 同题）。
// 完成页统计按逻辑题号归一化，孩子在升版本前用旧版做的题不能凭空消失（2026-10-02）。
function logicalItemId(itemId) {
  return String(itemId || '').replace(/-v\d+(?=-s\d+$)/i, '');
}
// 一课的归一化聚合：以当前版本题目为准绳，attempts 按逻辑题号折叠取 MAX。
// 返回 { independent, helped, items, weaknesses, totalMs }
function lessonAgg(lid) {
  const L = loadLesson(lid);
  const ver = L ? L.lesson.version : null;
  const curRows = db.prepare(
    `SELECT item_id FROM items WHERE lesson_id=?${ver != null ? ' AND version=?' : ''}`
  ).all(...(ver != null ? [lid, ver] : [lid]));
  const curLogical = new Set(curRows.map(r => logicalItemId(r.item_id)));
  // u3-consolidate 只统计当前挑战轮次（u3_consolidation_session 之后），
  // 历史轮次的误标 helped 不能污染当前轮次的过关判定（2026-10-14 修）。
  let sessFilter = '';
  let sessArgs = [];
  if (lid === 'u3-consolidate') {
    const sess = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_session'").get();
    if (sess && sess.value) {
      sessFilter = ' AND created_at >= ?';
      sessArgs = [sess.value];
    }
  }
  const rows = db.prepare(
    `SELECT item_id, independent, helped, correct FROM attempts WHERE item_id LIKE ?${sessFilter}`
  ).all(lid + '-%', ...sessArgs);
  const byLogical = new Map();
  for (const r of rows) {
    const key = logicalItemId(r.item_id);
    if (!curLogical.has(key)) continue; // 已下架的题不计入
    const g = byLogical.get(key) || { ind: 0, helped: 0, correct: 0 };
    g.ind = Math.max(g.ind, r.independent || 0);
    g.helped = Math.max(g.helped, r.helped || 0);
    g.correct = Math.max(g.correct, r.correct || 0);
    byLogical.set(key, g);
  }
  let independent = 0, helped = 0;
  for (const g of byLogical.values()) {
    if (g.ind) independent++;
    if (g.helped && g.correct) helped++; // 中文作答的题会同时计入（内容独立、书写用了帮助）
  }
  let weak = db.prepare(
    'SELECT DISTINCT tag FROM weakness_events WHERE item_id LIKE ?'
  ).all(lid + '-%').map(r => r.tag);
  // 语文课过滤（2026-11-10）：英文书写/分清新旧通知/把时间地点写全是英语课概念，语文课总结里不显示
  if (/^yw-/.test(lid)) weak = weak.filter(t => !['英文书写', '分清新旧通知', '把时间地点写全', 'old_info', 'omission'].includes(t));
  const totalMs = db.prepare(
    'SELECT COALESCE(SUM(elapsed_ms),0) AS ms FROM attempts WHERE item_id LIKE ?'
  ).get(lid + '-%').ms || 0;
  return { independent, helped, items: curRows.length, weaknesses: weak, totalMs };
}
function publicStep(s, lessonId, version, choices) {
  // 下发给学生的步骤：去掉答案与判分规格
  const C = choices || {};
  // 剧情回调占位（2026-10-02）：teach_html/scene/stem/title 里的 {{choice:key|默认文本}}
  // 换成该课已存的学生选择，没有就换默认值
  const o = {
    step: s.step, kind: s.kind, phase: s.phase || 'practice',
    title: substituteChoices(s.title, C), scene: substituteChoices(s.scene, C),
    stem: substituteChoices(s.stem, C), task: s.task,
    teach_html: substituteChoices(s.teach_html, C), reading: s.reading, audio_id: s.audio_id,
  };
  if (s.kind === 'mcq' || s.kind === 'short' || s.kind === 'chunk') o.item_id = `${lessonId}-v${version}-s${s.item_step || s.step}`;
  if (s.kind === 'mcq') o.options = s.options;
  // 错因反馈下发（2026-10-19）：wrong_feedback 是给学生看的反馈文案，不是答案——
  // 随步骤下发，前端答错时可直接展示，不依赖服务端 stepsByItem 查找
  if (s.kind === 'mcq' && s.wrong_feedback) o.wrong_feedback = s.wrong_feedback;
  // 拼句题（2026-10-14）：下发打乱的词块，前端点选拼句；答案用 expects 判分
  if (s.kind === 'chunk') o.chunks = s.chunks;
  // choice 步骤：下发 choice_key 与选项（选项只有标签，没有答案可泄）；选择不记作答不判分
  if (s.kind === 'choice') { o.choice_key = s.choice_key; o.options = s.options; }
  // 第二天开场复习副本的标记（2026-10-02）：前端据此打"复习题"标
  if (s.review) o.review = true;
  // “再看材料”按钮与材料来源标签（2026-10-02）：see_also/material_label 是给孩子看的公开内容，原样透传；
  // help_line（指向答案那句）绝不随步骤下发，只由 /api/help 在孩子求助二级时揭示，
  // 免得答案行提前写进页面源码。
  if (s.see_also) o.see_also = s.see_also;
  if (s.material_label) o.material_label = s.material_label;
  return o;
}

// 公开：健康检查
// 开机自动入库的逐课报告：更新脚本用健康检查核对它（2026-09-30 二审三10）
let seedReport = [];
app.get('/api/health', (req, res) => {
  const lessons = {};
  try {
    for (const r of db.prepare('SELECT lesson_id, COUNT(*) c FROM items GROUP BY lesson_id').all()) {
      lessons[r.lesson_id] = r.c;
    }
  } catch { /* 表不存在时就空着 */ }
  const seedErrors = seedReport.filter(r => r.error).map(r => ({ lesson_id: r.lesson_id, error: r.error }));
  res.json({
    ok: true,
    uptime_secs: Math.floor((Date.now() - bootTime) / 1000),
    lessons,                       // 各课题目条数，如 {u2r1:20,u2r2:19}
    seed: { ok: seedErrors.length === 0, errors: seedErrors },  // 自动入库失败会在这里标出
    today: shanghaiDay(),          // 服务端认为的北京时间日期（供核对时区）
  });
});

// 公开：首次设置访问码（需一次性设置口令）
app.post('/api/setup', (req, res) => {
  const { setup_token, access_code } = req.body || {};
  const r = auth.trySetup(setup_token, access_code);
  if (!r.ok) return res.status(400).json({ ok: false, reason: r.reason });
  // 设置成功：删掉一次性口令文件
  try { fs.unlinkSync(path.join(process.env.XH_DATA_DIR || path.join(__dirname, '..', 'data'), 'setup_token.txt')); } catch {}
  res.json({ ok: true });
});

// 公开：访问码校验（限速）
app.post('/api/verify', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (auth.verifyRateLimited(ip)) {
    return res.status(429).json({ ok: false, error: 'too_many_attempts' });
  }
  const { access_code } = req.body || {};
  if (!auth.isSetupDone()) {
    return res.status(400).json({ ok: false, error: 'not_setup' });
  }
  if (!auth.checkVerifyCode(access_code)) {
    return res.status(401).json({ ok: false, error: 'bad_code' });
  }
  auth.verifyRateReset(ip);
  auth.issueAuthCookie(res);
  res.json({ ok: true });
});

// 需验证
app.get('/api/me', auth.requireAuth, (req, res) => res.json({ ok: true }));
// 学习地图用：返回服务器真实进度（lesson_state 表为准）
// completed: 两部分都完成的课；started: 学过但没学完的课（含作答时间）；
// current: 最近在学的那门课。2026-10-11 修复：attempts 表没有 lesson_id 列，
// 旧写法 SELECT DISTINCT lesson_id FROM attempts 直接报错被吞，永远返回 ok:false。
app.get('/api/done-lessons', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const rows = db.prepare(
      'SELECT lesson_id, p1_done, p2_done, p1_started_day, updated_at FROM lesson_state'
    ).all();
    const seen = new Set();
    const completed = [], started = [];
    let current = null, latestT = '';
    const touch = (id, t) => { if (id && t >= latestT) { latestT = t; current = id; } };
    for (const r of rows) {
      if (!r || !r.lesson_id || seen.has(r.lesson_id)) continue;
      seen.add(r.lesson_id);
      const done = r.p1_done === 1 && r.p2_done === 1;
      const active = r.p1_started_day || r.p1_done === 1 || r.p2_done === 1;
      const t = r.updated_at || '';
      if (done) { completed.push(r.lesson_id); }
      else if (active) { started.push({ id: r.lesson_id, updated_at: t }); touch(r.lesson_id, t); }
    }
    // 兜底：attempts 里有作答、但 lesson_state 没行的旧数据，也算 started
    try {
      const arows = db.prepare(
        "SELECT substr(item_id, 1, instr(item_id, '-') - 1) AS lid, MAX(created_at) AS mx " +
        "FROM attempts WHERE item_id LIKE '%-%' GROUP BY lid"
      ).all();
      for (const a of arows) {
        if (!a.lid || seen.has(a.lid)) continue;
        seen.add(a.lid);
        started.push({ id: a.lid, updated_at: a.mx || '' });
        touch(a.lid, a.mx || '');
      }
    } catch (e2) { console.error('[done-lessons] attempts 兜底失败:', e2.message); }
    completed.sort(); started.sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1));
    const plan = readDailyPlan();
    res.json({ ok: true, completed, started, current, lessons: completed,
      plan_current: plan ? (plan.focus_lesson || null) : null,
      plan_third: plan ? (plan.third_item || null) : null,
      plan_step_target: plan ? (plan.focus_step_target || null) : null,
      plan_third_desc: plan ? (plan.third_desc || null) : null });
  } catch (e) {
    console.error('[done-lessons]', e.message);
    res.json({ ok: false, error: 'db_error', completed: [], started: [], current: null, lessons: [], plan_current: null, plan_third: null });
  }
});

// ---- 当天计划（2026-11-22：首页改由当天计划驱动，不再只按“最近学过”排）----
// 存 app_state key='daily_plan'，值 JSON {day:'YYYY-MM-DD'(上海), focus_lesson, third_item}。
// 只允许管理端（BACKUP_TOKEN）写入；孩子端页面只读 plan_current/plan_third。
// 生效判断（课“没学完、没锁定”才指向）在前端 computeCurrent()/renderDailyPlan() 里做，
// 计划课一旦学完指针自动失效、往下走，不留僵尸指向。
function shanghaiToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function readDailyPlan() {
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key='daily_plan'").get();
    if (!row || !row.value) return null;
    const p = JSON.parse(row.value);
    if (!p || typeof p !== 'object' || p.day !== shanghaiToday()) return null;
    return p;
  } catch { return null; }
}
function checkBackupToken(req) {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  return !!process.env.BACKUP_TOKEN && token === process.env.BACKUP_TOKEN;
}
// 管理端：读当天计划（核查任务只读，不写）
app.get('/api/admin/plan', (req, res) => {
  if (!checkBackupToken(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const row = db.prepare("SELECT value FROM app_state WHERE key='daily_plan'").get();
  let plan = null;
  try { plan = row && row.value ? JSON.parse(row.value) : null; } catch { plan = null; }
  res.json({ ok: true, plan });
});
// 管理端：写当天计划（Muse 每天早上写当天计划；day 默认今天上海日期）
app.post('/api/admin/plan', (req, res) => {
  if (!checkBackupToken(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const b = req.body || {};
  const day = String(b.day || shanghaiToday());
  const focus = b.focus_lesson == null ? null : String(b.focus_lesson);
  const third = b.third_item == null ? null : String(b.third_item);
  const stepTarget = b.focus_step_target == null ? null : Number(b.focus_step_target);
  const thirdDesc = b.third_desc == null ? null : String(b.third_desc);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ ok: false, error: 'bad_day' });
  if (focus && !/^[a-z]+\d+r\d+$/.test(focus)) return res.status(400).json({ ok: false, error: 'bad_focus_lesson' });
  if (third && !['practice', 'consolidate'].includes(third)) return res.status(400).json({ ok: false, error: 'bad_third_item' });
  if (stepTarget != null && (!Number.isInteger(stepTarget) || stepTarget < 1 || stepTarget > 200)) return res.status(400).json({ ok: false, error: 'bad_step_target' });
  if (thirdDesc != null && thirdDesc.length > 100) return res.status(400).json({ ok: false, error: 'bad_third_desc' });
  db.prepare("INSERT INTO app_state(key, value) VALUES('daily_plan', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify({ day, focus_lesson: focus, third_item: third, focus_step_target: stepTarget, third_desc: thirdDesc }));
  res.json({ ok: true, plan: { day, focus_lesson: focus, third_item: third, focus_step_target: stepTarget, third_desc: thirdDesc } });
});

// ---- 老师的话（2026-11-22：监督闭环的最后一环——核查发现落下时，直接在孩子平板首页上提醒他本人）----
// 存 app_state key='teacher_note:YYYY-MM-DD'（2026-12-05 改按天存），值 JSON {day, text}。一天一条，写了就覆盖当天的。
// GET 公开只读（只返回当天）；POST 须 BACKUP_TOKEN。day 可显式指定（22:00 核查可预写明天的）。
// 老师的话按天读（2026-12-05：改按天存，今天和明天的并存，预写明天的 no longer 覆盖当晚的）。
function readTeacherNoteFor(dayStr) {
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key=?").get('teacher_note:' + dayStr);
    if (row && row.value) {
      const n = JSON.parse(row.value);
      if (n && typeof n.text === 'string' && n.text) return n;
    }
    // 兼容旧单键（2026-12-05 前只存一条时写的）
    const old = db.prepare("SELECT value FROM app_state WHERE key='teacher_note'").get();
    if (old && old.value) {
      const n = JSON.parse(old.value);
      if (n && n.day === dayStr && typeof n.text === 'string' && n.text) return n;
    }
  } catch {}
  return null;
}
function readTeacherNote() { return readTeacherNoteFor(shanghaiToday()); }
// 孩子端：读今天老师的话
app.get('/api/teacher-note', (req, res) => {
  const n = readTeacherNote();
  res.json({ ok: true, text: n ? n.text : null });
});
// 管理端：写/清老师的话（text 空串=清除；day 默认今天）
app.post('/api/admin/teacher-note', (req, res) => {
  if (!checkBackupToken(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const b = req.body || {};
  const day = String(b.day || shanghaiToday());
  const text = b.text == null ? '' : String(b.text);
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const realDay = dm && new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3])).toISOString().slice(0, 10) === day;
  if (!realDay) return res.status(400).json({ ok: false, error: 'bad_day' });
  if (text.length > 200) return res.status(400).json({ ok: false, error: 'text_too_long' });
  // 按天存（2026-12-05：今天和明天的并存，预写明天的 no longer 覆盖当晚的）
  db.prepare("INSERT INTO app_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run('teacher_note:' + day, JSON.stringify({ day, text }));
  res.json({ ok: true, note: { day, text } });
});

// ---- 任务看板（2026-12-05：Elouise 要求任务可视化——明天要做、已做完、之前的数据小字、今天任务图形化）----
// 待补清单存 app_state key='carry_over'，JSON {items:[{id, text, href, added_day, done}]}。
// 孩子端：GET /api/plan-view?day=YYYY-MM-DD（公开只读，默认今天上海日期）。
// 返回指定天的计划与老师的话（按天取，跨天不串）+ 未完成的待补清单。
function readCarryOver() {
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key='carry_over'").get();
    if (row && row.value) {
      const c = JSON.parse(row.value);
      if (c && Array.isArray(c.items)) return c;
    }
  } catch {}
  return { items: [] };
}
function writeCarryOver(cur) {
  db.prepare("INSERT INTO app_state(key, value) VALUES('carry_over', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify(cur));
}
// ---- 待补清单自动打勾（2026-12-06 Elouise：做完了要能自己识别到、打勾，不用人报）----
// detect 规则（add 时可带）：{type:'wordlisten'} 查 student_feedback 有无【单词听力成绩】；
// {type:'phraselisten'} 查【短语听力成绩】（2026-12-15：短语听力要有自己一行、能自动打勾）；
// {type:'writing', topic:'nb-lab'} 查 writing_answers 有无该 topic 提交；
// {type:'exam', exam_id:'exam-u1'} 查 exam_scores 有无该卷成绩。
// 未写 detect 的老项按 id 兜底：c-wordlisten / c-nblab / c-weektest（href 里取 exam_id）。
// 只认 added_day 当天及以后的完成信号（UTC 时间按 +8 小时换成上海日期再比）。
function carryOverRuleFor(it) {
  if (it.detect && typeof it.detect === 'object' && it.detect.type) return it.detect;
  if (it.id === 'c-wordlisten') return { type: 'wordlisten' };
  if (it.id === 'c-nblab') return { type: 'writing', topic: 'nb-lab' };
  if (it.id === 'c-weektest') {
    const m = String(it.href || '').match(/exam=([A-Za-z0-9-]+)/);
    if (m) return { type: 'exam', exam_id: m[1] };
  }
  return null;
}
function carryOverIsDone(rule, addedDay) {
  try {
    if (!rule) return false;
    const day = String(addedDay || '2000-01-01');
    if (rule.type === 'wordlisten') {
      const r = db.prepare("SELECT COUNT(*) c FROM student_feedback WHERE text LIKE '【单词听力成绩】%' AND date(datetime(created_at,'+8 hours')) >= ?").get(day);
      return r && r.c > 0;
    }
    if (rule.type === 'phraselisten') {
      const r = db.prepare("SELECT COUNT(*) c FROM student_feedback WHERE text LIKE '【短语听力成绩】%' AND date(datetime(created_at,'+8 hours')) >= ?").get(day);
      return r && r.c > 0;
    }
    if (rule.type === 'writing') {
      const r = db.prepare("SELECT COUNT(*) c FROM writing_answers WHERE topic_id=? AND date(datetime(created_at,'+8 hours')) >= ?").get(String(rule.topic || ''), day);
      return r && r.c > 0;
    }
    if (rule.type === 'exam') {
      const r = db.prepare("SELECT COUNT(*) c FROM exam_scores WHERE exam_id=? AND date(datetime(created_at,'+8 hours')) >= ?").get(String(rule.exam_id || ''), day);
      return r && r.c > 0;
    }
  } catch (e) { console.error('[carry-over-check]', e.message); }
  return false;
}
// 扫一遍未完成项，有完成信号的改 done。返回改了几项；内部已兜底，调用点可直接调。
function checkCarryOverDone() {
  try {
    const cur = readCarryOver();
    let changed = 0;
    cur.items = cur.items.map(i => {
      if (!i.done && carryOverIsDone(carryOverRuleFor(i), i.added_day)) { changed++; return Object.assign({}, i, { done: true }); }
      return i;
    });
    if (changed) writeCarryOver(cur);
    return changed;
  } catch (e) { console.error('[carry-over-check]', e.message); return 0; }
}
// ---- 今日任务清单 + 到期末进度（2026-12-12 Elouise：孩子说"做完了"其实漏了两样——
// 重教单两句藏在 practice_done 里（选择题做完就打勾）、待补清单在小栏里，没有一句话结论，
// 页面等于告诉他已经 finished。plan-view 附带 today_items（每样一行，写句单独一行、
// 只认真发出去的）与 finals_progress（骨架课进度、到期末天数、超前/落后），
// 首页渲染成大面板：还剩几样一眼看清，做多了后面少学、做少了按平均赶上来。）----
// 骨架课顺序（2026-12-15 U2 重建：U1 15 节 + U2 15 节 + U3–U8 各 5 节 = 60 节，每天 1 节；
// 锚点 u1r13=2026-12-13（12-15 批准新排期），u2r1 排 12-16、u2r15 排 12-30，
// u8r5 排 2027-01-28——到期末（01-18）学不完是排期决策问题，面板 pace 如实显示每天要学几节，
// 不靠挪锚点把落后藏起来；排期改了再改锚点）
function unitLessonCount(u) { return (u === 1 || u === 2) ? 15 : 5; }
const SKELETON_SEQ = (() => {
  const seq = [];
  for (let u = 1; u <= 8; u++) for (let r = 1; r <= unitLessonCount(u); r++) seq.push('u' + u + 'r' + r);
  return seq;
})();
// U2 重建后旧轮次完成不算数：u2r1–r15 的"学完"只认重学时段内（>=2026-12-13）
// 两部分都完成（skeletonLessonRedone）。顺序解锁/当前课/unitLessonsDone 共用此口径，
// 否则旧 p2_done=1 会让 u2r6 跳过新 r1–r5 直接开放、review1/2 在 r5 后就冒出来。
// 其余单元保持旧口径（p2_done），不顺手改 U3–U8 行为。
function mainlineLessonDone(lid) {
  if (/^u2r\d+$/.test(lid)) return skeletonLessonRedone(lid);
  const st = lessonState(lid);
  return !!(st && st.p2_done === 1);
}
const SKELETON_ANCHOR = { lesson: 'u1r13', day: '2026-12-13' }; // 2026-12-15 Elouise approved: new U2 12-16..12-30 one/day
function skeletonScheduledDay(idx) {
  return addDaysStr(SKELETON_ANCHOR.day, idx - SKELETON_SEQ.indexOf(SKELETON_ANCHOR.lesson));
}
// 重学时段起点：U2–U8 在 10–11 月走过一遍，lesson_state 早就是完成，不能算进追赶进度。
// U1 这一轮从 2026-11-01 起算（u1r1 重学完成 11-14）；U2 以后从 2026-12-13 起
// （U1 收尾后开始重学，提前冲进 U2 也算这一轮的）。
function lessonEraStart(lid) {
  if (/^u1r\d+$/.test(lid)) return '2026-11-01';
  if (/^u[2-8]r\d+$/.test(lid)) return '2026-12-13';
  return null;
}
function shanghaiDateOfUtc(ts) {
  if (!ts) return null;
  return new Date(new Date(String(ts).replace(' ', 'T') + 'Z').getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
// 一节骨架课算不算"这一轮认真学完了"：两部分都完成，且完成时间在重学时段内
function skeletonLessonRedone(lid) {
  try {
    const st = db.prepare('SELECT p1_done, p2_done, updated_at FROM lesson_state WHERE lesson_id=?').get(lid);
    if (!st || st.p1_done !== 1 || st.p2_done !== 1) return false;
    const era = lessonEraStart(lid);
    if (!era) return true;
    const doneDay = shanghaiDateOfUtc(st.updated_at);
    return !!doneDay && doneDay >= era;
  } catch { return false; }
}
function buildFinalsProgress(plan) {
  const today = shanghaiToday();
  // 实际进度：从头数连续学完的骨架课（按顺序推进，跳过的课不算超前）
  let actual = 0;
  while (actual < SKELETON_SEQ.length && skeletonLessonRedone(SKELETON_SEQ[actual])) actual++;
  // 计划进度：排到今天（含）应该学完几节
  let expected = 0;
  for (let i = 0; i < SKELETON_SEQ.length; i++) if (skeletonScheduledDay(i) <= today) expected++;
  const total = SKELETON_SEQ.length;
  const remaining = total - actual;
  const diff = actual - expected;
  const finalsDay = '2027-01-18';
  const daysLeft = Math.round((new Date(finalsDay + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000);
  // 学习日：今天的课还没学就把今天算进去，学完了从明天算——这样"还剩节数 vs 学习日"每天对得上
  let focusPending = false;
  if (plan && plan.focus_lesson && SKELETON_SEQ.includes(plan.focus_lesson)) {
    focusPending = !skeletonLessonRedone(plan.focus_lesson);
  }
  const studyDays = Math.max(0, daysLeft + (focusPending ? 1 : 0));
  let statusText;
  if (remaining <= 0) statusText = '骨架课全部学完了，期末前复习巩固';
  else if (diff > 0) statusText = '超前 ' + diff + ' 节，后面可以少学一点';
  else if (diff === 0) statusText = '进度正常，每天学 1 节正好赶上';
  else if (diff === -1) statusText = '今天这节还没学，学完就跟上进度';
  else statusText = '落后 ' + (-diff) + ' 节，要赶上来';
  let paceText;
  if (remaining <= 0) paceText = '离期末还有 ' + Math.max(0, daysLeft) + ' 天，骨架课已学完';
  else if (studyDays <= 0) paceText = '期末到了，还剩 ' + remaining + ' 节没学';
  else if (remaining <= studyDays) {
    paceText = '到期末还有 ' + studyDays + ' 个学习日，还剩 ' + remaining + ' 节，每天学 1 节'
      + (remaining === studyDays ? '正好学完' : '还能提前 ' + (studyDays - remaining) + ' 天学完');
  } else {
    paceText = '到期末还有 ' + studyDays + ' 个学习日，还剩 ' + remaining + ' 节；按新排期先把 U2 学透，U3–U8 压缩合并、溢出挪寒假，不用一天赶两节';
  }
  return { lessons_done: actual, lessons_total: total, remaining, days_left: daysLeft,
    study_days: studyDays, diff, expected, status_text: statusText, pace_text: paceText,
    next_lesson: actual < total ? SKELETON_SEQ[actual] : null, finals_day: finalsDay };
}
// 待补项完成信号的最近日期（上海日期）：今天刚做完的要在清单里打勾，旧的已完成不显示
function carrySignalDay(it) {
  try {
    const rule = carryOverRuleFor(it);
    if (!rule) return null;
    let row = null;
    if (rule.type === 'wordlisten') {
      row = db.prepare("SELECT MAX(date(datetime(created_at,'+8 hours'))) d FROM student_feedback WHERE text LIKE '【单词听力成绩】%'").get();
    } else if (rule.type === 'phraselisten') {
      row = db.prepare("SELECT MAX(date(datetime(created_at,'+8 hours'))) d FROM student_feedback WHERE text LIKE '【短语听力成绩】%'").get();
    } else if (rule.type === 'writing') {
      row = db.prepare("SELECT MAX(date(datetime(created_at,'+8 hours'))) d FROM writing_answers WHERE topic_id=?").get(String(rule.topic || ''));
    } else if (rule.type === 'exam') {
      row = db.prepare("SELECT MAX(date(datetime(created_at,'+8 hours'))) d FROM exam_scores WHERE exam_id=?").get(String(rule.exam_id || ''));
    }
    return row && row.d ? row.d : null;
  } catch { return null; }
}
// 一课的步数进度（与 /api/lesson-progress 同口径，但作答只算重学时段内的——
// U2 以后旧作答早已到末步，不滤掉的话没重学就显示学完，正是今晚要修的那类假完成）
function lessonStepInfo(lid) {
  const L = loadLesson(lid);
  if (!L) return null;
  const stepNums = (L.lesson.steps || []).map(s => s.step || 0);
  const total = stepNums.length ? Math.max.apply(null, stepNums) : 0;
  const era = lessonEraStart(lid);
  let answered = 0, started = false;
  const rows = era
    ? db.prepare("SELECT item_id FROM attempts WHERE item_id LIKE ? AND date(created_at,'+8 hours') >= ?").all(lid + '-v%-s%', era)
    : db.prepare('SELECT item_id FROM attempts WHERE item_id LIKE ?').all(lid + '-v%-s%');
  for (const r of rows) {
    started = true;
    const m = /-s(\d+)$/.exec(String(r.item_id || ''));
    if (m) { const n = parseInt(m[1], 10); if (n > answered) answered = n; }
  }
  let done = false;
  if (SKELETON_SEQ.includes(lid)) {
    done = skeletonLessonRedone(lid);
  } else {
    done = total > 0 && answered >= total;
    try {
      const st = db.prepare('SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id=?').get(lid);
      if (st && st.p1_done === 1 && st.p2_done === 1) done = true;
      if (st && (st.p1_done === 1 || st.p2_done === 1)) started = true;
    } catch {}
  }
  return { title: L.lesson.title || lid, total, answered, done, started };
}
function buildTodayItems(plan, carryAll) {
  const today = shanghaiToday();
  const items = [];
  // 1) 清错题（口径与门禁一致：做够数算过关；指定题没清完的在详情里点名，不藏）
  let mistakesOk = true;
  let mistakesLeft = 0;
  try {
    const dm = getDailyMistakeProgress();
    const tm = getTodayMistakes();
    const done = !!tm.done || !!dm.ok;
    mistakesOk = done;
    mistakesLeft = done ? 0 : Math.max(0, (tm.target || 0) - Math.max(tm.cleared || 0, Math.min(dm.done || 0, tm.target || 0)));
    let detail;
    if (!tm.target) {
      detail = '今天没有要清的错题';
    } else {
      detail = '今日 ' + tm.target + ' 道，已清 ' + tm.cleared + ' 道';
      const rem = tm.remaining || [];
      if (!done && rem.length) {
        detail += '，还剩 ' + rem.length + ' 道：' + rem.slice(0, 3).map(r => r.label).join('、') + (rem.length > 3 ? ' 等' : '');
      } else if (done && rem.length) {
        detail += '（做够数了，还有 ' + rem.length + ' 道在错题本，明天继续）';
      }
    }
    const mFrac = done ? 1 : (tm.target ? Math.min(1, Math.max(tm.cleared, Math.min(dm.done || 0, tm.target)) / tm.target) : 1);
    // href 必须直达能做这件事的页（2026-12-15 事故：指 /progress.html，他点进去
    // 没有错题入口、新课又锁着，等于没课上；面板行链接按点击路径验，不只看行文案）
    // 2026-12-16 feedback75：已清完且无剩余时按钮明说已清完、去看已攻克，不再送他进空闯关
    const mDoneEmpty = done && !(tm.remaining && tm.remaining.length);
    items.push({ key: 'mistakes', label: '清错题', done, detail, frac: mFrac,
      href: mDoneEmpty ? '/progress.html' : '/lesson?lesson=daily-retest',
      btn: mDoneEmpty ? '已清完，看已攻克 →' : '去每日闯关 →' });
  } catch {}
  // 2) 今天的新课（计划指定）
  if (plan && plan.focus_lesson) {
    try {
      const lid = plan.focus_lesson;
      const info = lessonStepInfo(lid);
      if (info) {
        const target = plan.focus_step_target || info.total;
        const done = info.done || (target > 0 && info.answered >= target);
        const locked = !done && !mistakesOk && !info.started;
        let detail = done
          ? (target + '/' + target + ' 步，学完了')
          : ('做到第 ' + Math.min(info.answered, target) + ' 步，共 ' + target + ' 步');
        if (locked) detail += '；这节课还锁着：清完今天还剩的 ' + mistakesLeft + ' 道错题就开锁，点下面按钮直接去做错题';
        items.push({ key: 'lesson', label: '新课 ' + lid + '《' + info.title + '》', done, detail,
          frac: done ? 1 : (target > 0 ? Math.min(1, info.answered / target) : 0),
          href: locked ? '/lesson?lesson=daily-retest' : '/lesson?lesson=' + lid,
          btn: locked ? '🔒 先清错题开锁 →' : '去上课 →' });
      }
    } catch {}
  }
  // 3) 第三件：练习或巩固练。练习只占一行（2026-12-15 面板唯一账本：12-14 两行指同一页、
  //    写句行只认死 Q6:/Q7: 标签永远不打勾，他做完 16/18 却显示没写）。
  //    行名用 third_desc；打勾认当天真实信号：practice_done（题全对）+ 写句反馈已收到
  //    （标签含 practice/写句/当天日期，不再认死 Q6/Q7，旧 Q6/Q7 标签仍算）。
  //    third_desc 写明要写句时两样都齐才打勾（只做一样时详情点名还差哪样、按钮还在，
  //    不把没做的藏起来——12-12 的教训）；没写明写句的练习日任一样信号即打勾。
  if (plan && plan.third_item === 'practice') {
    let pDone = false, sent = false;
    try { pDone = !!db.prepare('SELECT day FROM practice_done WHERE day=?').get(today); } catch {}
    try {
      const r = db.prepare(
        "SELECT COUNT(*) c FROM student_feedback WHERE date(datetime(created_at,'+8 hours')) = ? " +
        "AND (text LIKE '%practice%' OR text LIKE '%写句%' OR text LIKE '%Q6:%' OR text LIKE ?)"
      ).get(today, '%' + today + '%');
      sent = !!(r && r.c > 0);
    } catch {}
    const desc = plan.third_desc || '今天先练';
    const needSent = /写句|重写|两句|造句/.test(desc);
    const done = needSent ? (pDone && sent) : (pDone || sent);
    const frac = done ? 1 : ((pDone ? 0.5 : 0) + (sent ? 0.5 : 0));
    let detail;
    if (done) detail = needSent ? '选择题做完了，写句也发了 ✓' : '做完了 ✓';
    else if (pDone && needSent) detail = '选择题做完了 ✓；写句还没发——照骨架写成完整句子发给老师';
    else if (sent && needSent) detail = '写句已发 ✓；选择题还没做完——进页面看顶上已做对几题';
    else detail = '还没做完——进页面看顶上已做对几题/共几题，做完发出去才打勾';
    items.push({ key: 'practice', label: desc, done, frac, detail,
      href: '/practice-tonight.html', btn: '去练 →' });
  } else if (plan && plan.third_item === 'consolidate') {
    try {
      const files = fs.readdirSync(seed.contentDir())
        .filter(f => /^lesson-(u[1-8]r\d+-consolidate|u3-consolidate)\.json$/.test(f));
      const ids = files.map(f => f.replace(/^lesson-/, '').replace(/\.json$/, ''));
      const rank = id => { const m = /^u(\d+)r(\d+)-consolidate$/.exec(id); return m ? (+m[1] * 10 + (+m[2])) : 35; };
      ids.sort((a, b) => rank(a) - rank(b));
      const doneSet = new Set(db.prepare('SELECT lesson_id FROM lesson_state WHERE p1_done=1 AND p2_done=1').all().map(r => r.lesson_id));
      const pick = ids.find(id => !doneSet.has(id)) || ids[0];
      const doneToday = ids.some(id => {
        const st = db.prepare('SELECT p1_done, p2_done, updated_at FROM lesson_state WHERE lesson_id=?').get(id);
        return st && st.p1_done === 1 && st.p2_done === 1 && shanghaiDateOfUtc(st.updated_at) === today;
      });
      if (pick) {
        const m = /^u(\d+)r(\d+)-consolidate$/.exec(pick);
        items.push({ key: 'consolidate',
          label: '巩固练' + (m ? '（Unit ' + m[1] + ' 第 ' + m[2] + ' 课）' : '（Unit 3 专项）'),
          done: doneToday, frac: doneToday ? 1 : 0,
          detail: doneToday ? '今天练完了' : '可反复做，练完一门算今天做了',
          href: '/lesson?lesson=' + pick, btn: '去练 →' });
      }
    } catch {}
  }
  // 4) 待补清单并进同一张清单：未做的全部列出（不再藏小栏），今天刚做完的打勾，
  //    以前做完的不显示，免得清单被历史项淹没
  for (const c of (carryAll || [])) {
    if (!c || !c.text || c.done) continue;
    items.push({ key: 'carry-' + c.id, label: c.text, done: false, frac: 0,
      detail: c.added_day === today ? '今天这一样，做完自动打勾' : '之前落下的，今天补上',
      href: c.href || '', btn: '去做 →' });
  }
  // 今天刚做完的待补打勾显示；同一完成信号对应多条旧待补时只显示最新一条
  // （如单词听力小测+重测），免得重复打勾
  const doneTodayByKey = new Map();
  for (const c of (carryAll || [])) {
    if (!c || !c.text || !c.done || carrySignalDay(c) !== today) continue;
    const rule = carryOverRuleFor(c);
    const sigKey = rule ? (rule.type + ':' + (rule.exam_id || rule.topic || '')) : c.id;
    doneTodayByKey.set(sigKey, c);
  }
  for (const c of doneTodayByKey.values()) {
    items.push({ key: 'carry-' + c.id, label: c.text, done: true, frac: 1,
      detail: '今天已完成', href: c.href || '', btn: '去做 →' });
  }
  return items;
}
app.get('/api/plan-view', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = String(req.query.day || '');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : shanghaiToday();
  let plan = null;
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key='daily_plan'").get();
    if (row && row.value) {
      const p = JSON.parse(row.value);
      if (p && p.day === day) plan = p;
    }
  } catch {}
  const note = readTeacherNoteFor(day);
  checkCarryOverDone(); // 2026-12-06：看板打开时自检，有完成信号的项当场打勾
  const carryAll = readCarryOver().items;
  const carry = carryAll.filter(i => !i.done);
  const out = { ok: true, day, plan, note: note ? note.text : null, carry_over: carry };
  // 今日任务清单 + 到期末进度（2026-12-12）：只给今天算，明天预告不带，
  // 免得把明天的计划算成今天的完成情况；算失败就省略字段，前端回落旧卡片
  if (day === shanghaiToday()) {
    try { out.today_items = buildTodayItems(plan, carryAll); } catch (e) { console.error('[today-items]', e.message); }
    try { out.finals_progress = buildFinalsProgress(plan); } catch (e) { console.error('[finals-progress]', e.message); }
  }
  res.json(out);
});
// 管理端：维护待补清单（Muse 写；BACKUP_TOKEN）。
// POST {action:'add', text, href?, id?} / {action:'done', id} / {action:'clear', id?}
app.post('/api/admin/carry-over', (req, res) => {
  if (!checkBackupToken(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const b = req.body || {};
  const action = String(b.action || '');
  const cur = readCarryOver();
  if (action === 'add') {
    const text = String(b.text || '').slice(0, 100);
    if (!text) return res.status(400).json({ ok: false, error: 'bad_text' });
    const href = String(b.href || '').slice(0, 200);
    const id = String(b.id || ('c' + Date.now()));
    // 2026-12-06：add 时可带 detect（自动打勾规则），只认三类且字段白名单
    let detect = null;
    if (b.detect && typeof b.detect === 'object') {
      const t = String(b.detect.type || '');
      if (t === 'wordlisten' || t === 'phraselisten') detect = { type: t };
      else if (t === 'writing') detect = { type: t, topic: String(b.detect.topic || '').slice(0, 64) };
      else if (t === 'exam') detect = { type: t, exam_id: String(b.detect.exam_id || '').slice(0, 64) };
    }
    if (!cur.items.some(i => i.id === id)) {
      cur.items.push(Object.assign({ id, text, href, added_day: shanghaiToday(), done: false }, detect ? { detect } : {}));
    }
  } else if (action === 'done') {
    const id = String(b.id || '');
    cur.items = cur.items.map(i => (i.id === id ? Object.assign({}, i, { done: true }) : i));
  } else if (action === 'clear') {
    const id = String(b.id || '');
    cur.items = id ? cur.items.filter(i => i.id !== id) : [];
  } else {
    return res.status(400).json({ ok: false, error: 'bad_action' });
  }
  writeCarryOver(cur);
  res.json({ ok: true, items: cur.items });
});

// ---- 实时监督：最近活动（2026-11-23：值班表每 5 分钟读一次，判断他卡没卡住）----
// 只读。attempts 表没有 lesson_id 列，lesson_id 经 items JOIN 取；时间列全是 UTC。
app.get('/api/admin/recent-activity', (req, res) => {
  if (!checkBackupToken(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  try {
    const attempts = db.prepare(`
      SELECT a.id, a.item_id, i.lesson_id, a.created_at, a.verdict, a.pasted, a.independent, a.session_id, a.correct, a.answer_given
      FROM attempts a LEFT JOIN items i ON i.item_id = a.item_id
      ORDER BY a.id DESC LIMIT 40`).all();
    const helps = db.prepare(`
      SELECT id, item_id, session_id, level, created_at FROM help_events
      ORDER BY id DESC LIMIT 20`).all();
    const reveals = db.prepare(`
      SELECT id, item_id, session_id, created_at FROM answer_guesses
      ORDER BY id DESC LIMIT 10`).all();
    res.json({ ok: true, now_utc: new Date().toISOString(),
      last_attempt_at: attempts.length ? attempts[0].created_at : null,
      attempts, helps, reveals, plan: readDailyPlan(),
      daily: { pending: getPendingReviews(), dailyMistakes: getDailyMistakeProgress() } });
  } catch (e) {
    console.error('[recent-activity]', e.message);
    res.status(500).json({ ok: false, error: 'db_error' });
  }
});

// ---- 老师轻推（2026-11-23：实时监督——卡住/发呆时直接在做题页上弹一句老师的话）----
// 与 teacher_note 同款做法，独立 key='teacher_nudge'，绝不能覆盖 teacher_note。
// 值 {day, text, reason, created_at(ISO UTC), expires_at(ISO UTC)}；有效期只认 expires_at，不按 day 过滤。
function readTeacherNudge() {
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key='teacher_nudge'").get();
    if (!row || !row.value) return null;
    const n = JSON.parse(row.value);
    if (!n || typeof n !== 'object' || typeof n.text !== 'string' || !n.text) return null;
    const exp = n.expires_at ? Date.parse(n.expires_at) : NaN;
    if (!isFinite(exp) || Date.now() > exp) return null;
    return n;
  } catch { return null; }
}
// 孩子端：读当前轻推（无记录/已过期 → text:null）
app.get('/api/teacher-nudge', (req, res) => {
  const n = readTeacherNudge();
  res.json({ ok: true, text: n ? n.text : null, created_at: n ? n.created_at : null,
    reason: n ? (n.reason || null) : null, expires_at: n ? n.expires_at : null });
});
// 管理端：写/清轻推（text 空串=清除；day 默认今天；expires_in_minutes 默认 30、上限 120）
app.post('/api/admin/teacher-nudge', (req, res) => {
  if (!checkBackupToken(req)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const b = req.body || {};
  const day = String(b.day || shanghaiToday());
  const text = b.text == null ? '' : String(b.text);
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const realDay = dm && new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3])).toISOString().slice(0, 10) === day;
  if (!realDay) return res.status(400).json({ ok: false, error: 'bad_day' });
  if (text.length > 200) return res.status(400).json({ ok: false, error: 'text_too_long' });
  let minutes = b.expires_in_minutes == null ? 30 : Number(b.expires_in_minutes);
  if (!isFinite(minutes) || minutes <= 0) return res.status(400).json({ ok: false, error: 'bad_expires' });
  minutes = Math.min(minutes, 120);
  const reason = b.reason == null ? '' : String(b.reason).slice(0, 64);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + minutes * 60000).toISOString();
  const value = text
    ? JSON.stringify({ day, text, reason, created_at: now.toISOString(), expires_at: expiresAt })
    : JSON.stringify({ day, text: '' });
  db.prepare("INSERT INTO app_state(key, value) VALUES('teacher_nudge', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(value);
  res.json({ ok: true, nudge: text ? { day, text, reason, created_at: now.toISOString(), expires_at: expiresAt } : { day, text: '' } });
});

// ---- 每日签到（2026-10-11 Elouise 要加）：上海自然日，一天一行，服务端落盘 ----
function addDaysStr(dayStr, n) {
  const parts = String(dayStr).split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]) + n * 86400000).toISOString().slice(0, 10);
}
function weekdayLabel(dayStr) {
  const wd = new Date(dayStr + 'T12:00:00+08:00').getDay();
  return ['日', '一', '二', '三', '四', '五', '六'][wd];
}
function checkinStatus() {
  const today = shanghaiDay();
  const set = new Set();
  try {
    for (const r of db.prepare('SELECT day FROM checkins').all()) {
      if (r && r.day) set.add(r.day);
    }
  } catch (e) { console.error('[checkin] read', e.message); }
  const checked_today = set.has(today);
  // 连续天数：今天已签就从今天往回数，还没签就从昨天往回数
  let streak = 0;
  let cursor = checked_today ? today : addDaysStr(today, -1);
  let guard = 0;
  while (set.has(cursor) && guard++ < 3650) { streak++; cursor = addDaysStr(cursor, -1); }
  // 最近7天（含今天）- 保留兼容
  const week = [];
  for (let i = 6; i >= 0; i--) {
    const day = addDaysStr(today, -i);
    week.push({ day, label: '周' + weekdayLabel(day), checked: set.has(day), isToday: day === today });
  }
  // 本月日历（2026-10-12加）：返回本月每天的签到状态
  const [y, m] = today.split('-').map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const firstWeekday = new Date(y, m - 1, 1).getDay(); // 0=周日
  const month = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dayStr = `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    month.push({ day: d, date: dayStr, checked: set.has(dayStr), isToday: dayStr === today, isFuture: dayStr > today });
  }
  return { ok: true, today, checked_today, streak, total: set.size, week, month, monthLabel: `${y}年${m}月`, firstWeekday };
}
app.get('/api/checkin', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(checkinStatus()); }
  catch (e) { console.error('[checkin]', e.message); res.json({ ok: false }); }
});
app.post('/api/checkin', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    db.prepare("INSERT OR IGNORE INTO checkins(day, kind, created_at) VALUES(?, 'manual', datetime('now'))").run(shanghaiDay());
  } catch (e) { console.error('[checkin] write', e.message); }
  const newTitles = checkTitles(); // 签到可能触发"坚持小勇士"
  try { res.json({ ...checkinStatus(), newTitles }); }
  catch (e) { console.error('[checkin]', e.message); res.json({ ok: false }); }
});
app.get('/api/lessons', auth.requireAuth, (req, res) => {
  // 2026-10-11：课程数据修好后浏览器仍显示旧版（u2r5 事件），动态接口一律禁缓存，
  // 以后更新孩子直接刷新页面就行，永远不需要清缓存/强制刷新
  res.set('Cache-Control', 'no-store');
  const rows = db.prepare('SELECT lesson_id, title, status FROM lessons ORDER BY created_at').all();
  // 2026-10-12：返回每门课是否解锁，前端用于显示🔒和过滤"继续学习"
  const lessons = rows.map(r => ({ ...r, open: lessonOpen(r.lesson_id) }));
  res.json({ lessons });
});

// 学习小结：默认按一次走课（session_id）统计；带 ?lesson= 时按整课聚合（完成页用）
// 2026-10-02：完成页原先用浏览器 localStorage 里的 session_id 查，存储一丢就显示 0；
// 改为按课向服务器查，不依赖浏览器，清数据/换浏览器结果也一致。
app.get('/api/summary', auth.requireAuth, (req, res) => {
  if (req.query.lesson) {
    const lid = String(req.query.lesson);
    if (!validLesson(lid)) return badLesson(res);
    const agg = lessonAgg(lid);
    return res.json({
      independent: agg.independent, helped: agg.helped,
      items: agg.items, weaknesses: agg.weaknesses,
    });
  }
  const sid = String(req.query.session_id || '');
  const rows = db.prepare(
    `SELECT item_id, MAX(independent) AS ind, MAX(helped) AS helped, MAX(correct) AS correct
     FROM attempts WHERE session_id=? GROUP BY item_id`
  ).all(sid);
  let independent = 0, helped = 0;
  for (const r of rows) {
    if (r.ind) independent++;
    if (r.helped && r.correct) helped++; // 中文作答的题会同时计入（内容独立、书写用了帮助）
  }
  const weak = db.prepare(
    'SELECT DISTINCT tag FROM weakness_events WHERE session_id=?').all(sid).map(r => r.tag);
  res.json({ independent, helped, items: rows.length, weaknesses: weak });
});

// 家长一句话报告（2026-10-02，真人老师规范第 8 条）：课末给家长一句话——
// 学会了什么（独立/有帮助完成数）、哪里还弱（弱点译成给家长看的话）、用了多久。
// 聚合口径与 /api/summary?lesson= 一致（版本归一化）。
const WEAK_PARENT = { old_info: '分清新旧通知', spelling: '单词拼写', omission: '把时间地点写全' };
const WEAK_PARENT_SX = { old_info: '审题看条件', spelling: '计算准确性', omission: '步骤写完整' };
const WEAK_PARENT_YW = { old_info: '分清新旧信息', spelling: '字词书写', omission: '要点写全' };
app.get('/api/parent-report', auth.requireAuth, (req, res) => {
  const lid = String(req.query.lesson || '');
  if (!lid || !validLesson(lid)) return badLesson(res);
  const L = loadLesson(lid);
  const agg = lessonAgg(lid);
  const st = lessonState(lid);
  const done = st.p1_done === 1 && st.p2_done === 1;
  // 弱点：先从作答明细归因（旧信息/拼写/漏项），再加上弱点事件标签（如英文书写）
  const kindByItem = new Map(
    db.prepare('SELECT item_id, kind FROM items WHERE lesson_id=?').all(lid)
      .map(r => [r.item_id, r.kind]));
  const attRows = db.prepare(
    'SELECT item_id, verdict, detail_json FROM attempts WHERE item_id LIKE ? ORDER BY id'
  ).all(lid + '-%');
  const byWeak = { old_info: 0, spelling: 0, omission: 0 };
  for (const r of attRows) {
    const w = review.classify(kindByItem.get(r.item_id), r);
    if (w in byWeak) byWeak[w]++;
  }
  const weaknesses = [];
  const WP = /^sx-/.test(lid) ? WEAK_PARENT_SX : (/^yw-/.test(lid) ? WEAK_PARENT_YW : WEAK_PARENT);
  for (const w of ['old_info', 'spelling', 'omission']) {
    // 语文课跳过 old_info（2026-11-12）："分清新旧信息"是英语阅读课概念（用错旧通知的信息），
    // 语文选择题答错并不代表这个弱点；review.classify 对所有 mcq 都返回 old_info，语文课上是误报
    if (/^yw-/.test(lid) && w === 'old_info') continue;
    if (byWeak[w] > 0) weaknesses.push(WP[w]);
  }
  for (const t of agg.weaknesses) {
    // 语文课过滤（2026-10-18）："英文书写"是英语课概念，yw- 课不显示
    if (/^yw-/.test(lid) && t === '英文书写') continue;
    const label = t === '英文书写' ? '用英文把句子写出来' : (t === '拼写' ? '单词拼写'
      : (t === '看答案过' ? '看过答案的题要重练' : t));
    if (!weaknesses.includes(label)) weaknesses.push(label);
  }
  const minutes = Math.round((agg.totalMs || 0) / 60000);
  const title = (L && L.lesson.title) || lid;
  let sentence;
  if (!attRows.length) {
    sentence = '孩子还没有开始这一课。';
  } else {
    const learn = done
      ? `孩子学完了《${title}》`
      : `孩子正在学《${title}》`;
    const timePart = minutes >= 1 ? `一共用了大约 ${minutes} 分钟` : '一共用时不到 1 分钟（多半是试一点就停了）';
    const weakPart = weaknesses.length
      ? `还要多练：${weaknesses.slice(0, 3).join('、')}`
      : '暂时没有发现明显的薄弱点';
    sentence = `${learn}：${agg.items} 道题里独立完成 ${agg.independent} 道、看提示后完成 ${agg.helped} 道；${weakPart}；${timePart}。`;
  }
  res.json({
    lesson: lid, title, done,
    independent: agg.independent, helped: agg.helped, items: agg.items,
    weaknesses: weaknesses.slice(0, 3), minutes, sentence,
  });
});

// 课末弱点小结（2026-11-09，Idea：每节课末说清哪一点没学会）：
// 只用当节课自己的答错和求助记录；无错漏时 points 为空，前端不写弱点。
app.get('/api/lesson-weakness', auth.requireAuth, (req, res) => {
  const lid = String(req.query.lesson || '');
  if (!lid || !validLesson(lid)) return badLesson(res);
  try {
    const out = weakness.computeLessonWeakness({ db, lid, loadLesson, contentDir: seed.contentDir() });
    res.json({ ok: true, lesson: out.lesson, title: out.title, points: out.points, total_weak_items: out.total_weak_items });
  } catch (e) {
    console.log('[lesson-weakness] error:', e && e.message);
    res.status(500).json({ ok: false, error: 'weakness_error' });
  }
});

// 改访问码（需已登录 + 现码验证）：换码同时轮换 Cookie 签名密钥，老 Cookie 立即失效，
// 本人拿新签发的 Cookie 继续（Elouise 2026-10-02：只有改码才让老登录失效）。
app.post('/api/change-access-code', auth.requireAuth, (req, res) => {
  const { current_code, new_code } = req.body || {};
  if (!auth.checkVerifyCode(current_code)) {
    return res.status(401).json({ ok: false, error: 'bad_code' });
  }
  if (!new_code || String(new_code).length < auth.CODE_MIN_LEN) {
    return res.status(400).json({ ok: false, error: 'weak_code' });
  }
  auth.changeAccessCode(String(new_code));
  auth.issueAuthCookie(res); // 给改码的人换发新 Cookie
  res.json({ ok: true });
});

// 课程进度（服务端记录）：完成即学 + 防重做
// 第二部分开放规则（2026-10-02 总任务书取消两天制）：第一部分完成即可学第二部分，
// 前端版本检测（2026-10-14）：服务端重启/重新部署后，前端自动重载拿新JS，避免"修了但浏览器还是旧代码"
const SERVER_BOOT_TIME = Date.now();
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, version: SERVER_BOOT_TIME });
});

// 2026-10-18：学习活跃度探针（给推送门禁 watch 用）
// 返回最近一次作答时间（UTC），推送前判断孩子是否正在学，避免重启打断
app.get('/api/activity', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = db.prepare('SELECT MAX(created_at) AS m FROM attempts').get();
    res.json({ ok: true, last_attempt: r && r.m ? r.m : null });
  } catch { res.json({ ok: true, last_attempt: null }); }
});

// 不再等到第二天。p1_started_day 仍记录（历史数据），只是不再作为开放条件。
app.get('/api/state', auth.requireAuth, (req, res) => {
  if (req.query.lesson && !validLesson(String(req.query.lesson))) return badLesson(res);
  const lid = String(req.query.lesson || 'u2r1');
  const st = lessonState(lid);
  const today = shanghaiDay();
  const p2_open = st.p1_done === 1;
  res.json({
    p1_done: st.p1_done === 1, p2_done: st.p2_done === 1,
    p2_open: !!p2_open, today,
    p2_note: st.p1_done ? '' : '完成第一部分后，就可以学第二部分',
  });
});

// 开始一部分：记录第一部分开始的上海自然日（只记第一次）
app.post('/api/start', auth.requireAuth, (req, res) => {
  const part = Number((req.body || {}).part);
  if ((req.body || {}).lesson && !validLesson(String((req.body || {}).lesson))) return badLesson(res);
  const lid = String((req.body || {}).lesson || 'u2r1');
  if (part === 1) {
    const st = lessonState(lid);
    if (!st.p1_started_day) {
      db.prepare("UPDATE lesson_state SET p1_started_day=?, updated_at=datetime('now') WHERE lesson_id=?")
        .run(shanghaiDay(), lid);
    }
  }
  res.json({ ok: true });
});

// 完成一部分：服务端记 done；之后该部分的作答一律拒绝（清浏览器数据/换浏览器也一样）
app.post('/api/complete', auth.requireAuth, (req, res) => {
  const part = Number((req.body || {}).part);
  if ((req.body || {}).lesson && !validLesson(String((req.body || {}).lesson))) return badLesson(res);
  const lid = String((req.body || {}).lesson || 'u2r1');
  if (part === 1) db.prepare("UPDATE lesson_state SET p1_done=1, updated_at=datetime('now') WHERE lesson_id=?").run(lid);
  else if (part === 2) db.prepare("UPDATE lesson_state SET p2_done=1, updated_at=datetime('now') WHERE lesson_id=?").run(lid);
  else return res.status(400).json({ ok: false, error: 'bad_part' });
  // Unit 3 专项巩固过关检查（2026-10-11 Elouise：零求助、独立手写正确率≥85%才解锁Unit 4）
  let consolidationPassed = null;
  if (lid === 'u3-consolidate' && part === 2) {
    consolidationPassed = checkConsolidationPass();
    if (consolidationPassed) {
      db.prepare("INSERT OR REPLACE INTO app_state(key, value) VALUES('u3_consolidation_done', '1')").run();
    }
  }
  // 称号检查（2026-10-12）：课程完成时判定 mastery-based 称号
  const newTitles = checkTitles();
  res.json({ ok: true, consolidationPassed, newTitles });
});

// 2026-11-02 Elouise：U7/U8 单词称号——词表以 public/words/unit7.json、unit8.json 的 en 字段为准
// 词表稳定，硬编码防漂移；改词表时须同步此处，否则称号计数会漏词。
const UNIT7_WORDS = ['regularly', 'repeat', 'note', 'visual', 'mentally', 'link', 'list', 'especially', 'diet', 'maintain', 'nut', 'relax', 'stressed', 'tend', 'normal', 'loss', 'fork', 'onion', 'ant', 'context', 'image', 'sense', 'summary', 'contain', 'particular', 'chemistry', 'flash card', 'make a point of doing something', 'last but not least', 'natural disaster', 'figure out'];
const UNIT8_WORDS = ['attack', 'faithful', 'hold', 'responsible', 'awake', 'flat', 'choice', 'advise', 'cause', 'complain', 'litter', 'unlikely', 'relieve', 'indoors', 'magical', 'wealth', 'queen', 'servant', 'pride', 'among', 'relationship', 'grow up', 'care for', 'in short', 'have no choice but to do', 'run free', 'lie around', 'complain about', 'in addition', 'catch the eye of somebody'];
const UNIT78_WORDS = [...UNIT7_WORDS, ...UNIT8_WORDS];

// 达到掌握级（4级）的词数（word_mastery.word 与词表 en 字段原文比对，含短语）
function countMasteredUnitWords(words) {
  try {
    const placeholders = words.map(() => '?').join(',');
    const r = db.prepare(`SELECT COUNT(*) c FROM word_mastery WHERE level>=4 AND word IN (${placeholders})`).get(...words);
    return r ? r.c : 0;
  } catch { return 0; }
}

// 已完成某单元的巩固练节数（巩固课未上线时为 0，不触发）
function countDoneConsolidate(unit) {
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id LIKE ?").get(`u${unit}r%-consolidate`);
    return r ? r.c : 0;
  } catch { return 0; }
}

// 称号列表：返回全部称号定义 + 已获得状态
// 2026-10-18 史诗级：称号进度计算（供 /api/titles 和 checkTitles 共用）
function getTitleProgressMap() {
  const progressData = {};
  try {
    const mistakeCount = db.prepare("SELECT COUNT(DISTINCT item_id) as c FROM retest_queue WHERE status='resolved'").get();
    progressData.mistake = mistakeCount ? mistakeCount.c : 0;
    const qCount = db.prepare("SELECT COUNT(*) as c FROM attempts").get();
    progressData.questions = qCount ? qCount.c : 0;
    const qcCount = db.prepare("SELECT COUNT(*) as c FROM attempts WHERE correct=1").get();
    progressData.correct = qcCount ? qcCount.c : 0;
    const cCount = db.prepare("SELECT COUNT(*) as c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%'").get();
    progressData.courses = cCount ? cCount.c : 0;
    const wCount = db.prepare("SELECT COUNT(*) as c FROM word_mastery WHERE level>=4").get();
    progressData.words = wCount ? wCount.c : 0;
    const sCount = db.prepare("SELECT COUNT(DISTINCT day) as c FROM checkins WHERE kind='manual'").get();
    progressData.signin = sCount ? sCount.c : 0;
    const chCount = db.prepare("SELECT COUNT(DISTINCT day) as c FROM checkins WHERE kind='challenge'").get();
    progressData.challenge = chCount ? chCount.c : 0;
    const rCount = db.prepare("SELECT COUNT(*) as c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id LIKE '%review%'").get();
    progressData.review = rCount ? rCount.c : 0;
    const weCount = db.prepare("SELECT COUNT(*) as c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND strftime('%w', datetime(updated_at, '+8 hours')) IN ('0', '6')").get();
    progressData.weekend = weCount ? weCount.c : 0;
    progressData.minutes = (progressData.questions || 0) * 1.5;
  } catch (e) {}
  return {
    'mistake_10': { current: progressData.mistake || 0, target: 10 },
    'mistake_50': { current: progressData.mistake || 0, target: 50 },
    'mistake_200': { current: progressData.mistake || 0, target: 200 },
    'mistake_500': { current: progressData.mistake || 0, target: 500 },
    'mistake_slayer': { current: progressData.mistake || 0, target: 100 },
    'questions_100': { current: progressData.questions || 0, target: 100 },
    'questions_500': { current: progressData.questions || 0, target: 500 },
    'questions_1000': { current: progressData.questions || 0, target: 1000 },
    'questions_2000': { current: progressData.questions || 0, target: 2000 },
    'century': { current: progressData.correct || 0, target: 1000 },
    'courses_5': { current: progressData.courses || 0, target: 5 },
    'courses_10': { current: progressData.courses || 0, target: 10 },
    'courses_15': { current: progressData.courses || 0, target: 15 },
    'courses_20': { current: progressData.courses || 0, target: 20 },
    'word_50': { current: progressData.words || 0, target: 50 },
    'word_150': { current: progressData.words || 0, target: 150 },
    'word_250': { current: progressData.words || 0, target: 250 },
    'word_350': { current: progressData.words || 0, target: 350 },
    'vocab_master_50': { current: progressData.words || 0, target: 50 },
    'vocab_master_100': { current: progressData.words || 0, target: 100 },
    'signin_14': { current: progressData.signin || 0, target: 14 },
    'signin_21': { current: progressData.signin || 0, target: 21 },
    'signin_36': { current: progressData.signin || 0, target: 36 },
    'signin_100': { current: progressData.signin || 0, target: 100 },
    'signin_120': { current: progressData.signin || 0, target: 120 },
    'streak_warrior': { current: progressData.signin || 0, target: 7 },
    'challenge_streak_3': { current: progressData.challenge || 0, target: 3 },
    'challenge_streak_7': { current: progressData.challenge || 0, target: 7 },
    'challenge_streak_14': { current: progressData.challenge || 0, target: 14 },
    'challenge_streak_30': { current: progressData.challenge || 0, target: 30 },
    'challenge_streak_60': { current: progressData.challenge || 0, target: 60 },
    'daily_7': { current: progressData.challenge || 0, target: 7 },
    'daily_30': { current: progressData.challenge || 0, target: 30 },
    'daily_challenger': { current: progressData.challenge || 0, target: 3 },
    'review_3': { current: progressData.review || 0, target: 3 },
    'review_10': { current: progressData.review || 0, target: 10 },
    'weekend_50': { current: progressData.weekend || 0, target: 50 },
    'weekend_100': { current: progressData.weekend || 0, target: 100 },
    'minutes_60': { current: Math.floor(progressData.minutes || 0), target: 60 },
    'minutes_300': { current: Math.floor(progressData.minutes || 0), target: 300 },
    'minutes_900': { current: Math.floor(progressData.minutes || 0), target: 900 },
    'minutes_1800': { current: Math.floor(progressData.minutes || 0), target: 1800 },
    'minutes_3600': { current: Math.floor(progressData.minutes || 0), target: 3600 },
    'word_u7_master': { current: countMasteredUnitWords(UNIT7_WORDS), target: 31 },
    'word_u8_master': { current: countMasteredUnitWords(UNIT8_WORDS), target: 30 },
    'word_u78_master': { current: countMasteredUnitWords(UNIT78_WORDS), target: 61 },
    'unit7_consolidation': { current: countDoneConsolidate(7), target: 5 },
    'unit8_consolidation': { current: countDoneConsolidate(8), target: 5 },
  };
}

app.get('/api/titles', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const earned = new Set(db.prepare('SELECT title_id FROM titles').all().map(r => r.title_id));
    const progressMap = getTitleProgressMap();
    res.json({
      ok: true,
      titles: TITLE_DEFS.map(t => ({
        ...t,
        earned: earned.has(t.id),
        progress: progressMap[t.id] || null,
      })),
    });
  } catch (e) {
    res.json({ ok: false, titles: [] });
  }
});

// 成长档案（2026-10-12）：给家长看的学生画像+趋势+弱点，大白话
// 2026-10-18：每晚深度画像覆盖（定时任务 23 点写入 nightly_profile，36 小时内优先显示）
function nightlyProfileOverride(fallback) {
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key='nightly_profile'").get();
    if (!row || !row.value) return fallback;
    const p = JSON.parse(row.value);
    if (!p || !p.date) return fallback;
    const ageH = (Date.now() - new Date(p.date + 'T23:59:59+08:00').getTime()) / 36e5;
    if (!(ageH > -3 && ageH < 36)) return fallback; // 允许当天提前写入（负数）
    return {
      summary: p.summary || fallback.summary,
      weaknesses: (Array.isArray(p.weaknesses) && p.weaknesses.length) ? p.weaknesses : fallback.weaknesses,
      strengths: (Array.isArray(p.strengths) && p.strengths.length) ? p.strengths : fallback.strengths,
      nightly_date: p.date,
    };
  } catch { return fallback; }
}

app.get('/api/growth', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // --- 弱点清单：按出现次数排序 ---
    const wrows = db.prepare(
      `SELECT tag, COUNT(*) as c, MAX(date(created_at)) as last
       FROM weakness_events GROUP BY tag ORDER BY c DESC`
    ).all();
    const weakness_list = wrows.map(r => ({
      tag: r.tag, count: r.c, last: r.last || '',
    }));

    // --- 近7天趋势：每天做题数、正确率 ---
    const trows = db.prepare(
      `SELECT date(created_at) as d, COUNT(*) as n,
              ROUND(100.0 * SUM(correct) / COUNT(*)) as rate
       FROM attempts
       WHERE date(created_at) >= date('now', '-6 days')
       GROUP BY d ORDER BY d`
    ).all();
    // 补全7天（含0做题的日子），日期显示 MM-DD
    const trend = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5);
      const key = d.toISOString().slice(0, 10);
      const label = key.slice(5); // MM-DD
      const row = trows.find(r => r.d === key);
      trend.push({
        date: label,
        attempts: row ? row.n : 0,
        rate: row ? Math.round(row.rate) : null,
      });
    }

    // --- 本周（周一起）汇总 ---
    const wrow = db.prepare(
      `SELECT COUNT(*) as n,
              ROUND(100.0 * SUM(correct) / COUNT(*)) as rate
       FROM attempts
       WHERE date(created_at) >= date('now', 'weekday 0', '-7 days')`
    ).get() || { n: 0, rate: null };
    const lessonsDone = db.prepare(
      `SELECT COUNT(*) as c FROM lesson_state
       WHERE p2_done = 1 AND date(updated_at) >= date('now', 'weekday 0', '-7 days')`
    ).get();
    const weekly = {
      minutes: Math.round((wrow.n || 0) * 1.5), // 估算：每题1.5分钟
      lessons: (lessonsDone && lessonsDone.c) || 0,
      avg_rate: wrow.rate != null ? Math.round(wrow.rate) : null,
      attempts: wrow.n || 0,
    };

    // --- 画像：弱点 top3 + 强项 ---
    const topWeak = weakness_list.slice(0, 3).map(w => w.tag);
    // 强项：从已获称号推导；没有称号就看坚持情况
    const earnedTitles = db.prepare('SELECT title_id FROM titles').all().map(r => r.title_id);
    const titleToStrength = {
      comparative_master: '比较级掌握牢固',
      superlative_slayer: '最高级拿手',
      spelling_star: '拼写过关',
      streak_warrior: '学习习惯好',
      unit3_conqueror: 'Unit 3 已吃透',
    };
    const strengths = earnedTitles
      .map(id => titleToStrength[id])
      .filter(Boolean);
    if (strengths.length === 0) {
      const chk = db.prepare('SELECT COUNT(*) as c FROM checkins').get();
      if (chk && chk.c >= 3) strengths.push('坚持学习');
      // 选择题正确率高也算强项
      const mcq = db.prepare(
        `SELECT ROUND(100.0*SUM(correct)/COUNT(*)) as r FROM attempts
         WHERE item_id LIKE '%-t%' AND date(created_at) >= date('now','-14 days')`
      ).get();
      if (mcq && mcq.r != null && mcq.r >= 80) strengths.push('选择题识别能力不错');
    }

    // --- 一句话总结 ---
    let summary = '还在积累数据，多做几天就能看出画像。';
    if (topWeak.length > 0) {
      const weakStr = topWeak.join('、');
      // 看当前在攻哪块：最近学的课
      const cur = db.prepare(
        `SELECT lesson_id FROM lesson_state WHERE p2_done = 0
         ORDER BY updated_at DESC LIMIT 1`
      ).get();
      const lessonName = cur ? cur.lesson_id : '';
      if (/u3/.test(lessonName)) {
        summary = `正在巩固 Unit 3（比较级/最高级），${weakStr}是目前的短板。`;
      } else if (/u4/.test(lessonName)) {
        summary = `正在学 Unit 4（被动语态），${weakStr}需要多注意。`;
      } else {
        summary = `目前${weakStr}是短板，正在针对性加强。`;
      }
    } else if (strengths.length > 0) {
      summary = `学得不错，${strengths.join('、')}，继续保持。`;
    }

    res.json({
      ok: true,
      profile: nightlyProfileOverride({ summary, weaknesses: topWeak, strengths }),
      trend,
      weakness_list,
      weekly,
    });
  } catch (e) {
    res.json({ ok: false, error: String(e && e.message || e) });
  }
});

// ---- 称号系统（2026-10-12 Elouise：mastery-based，不是打卡）----
// 称号必须绑定真实掌握度，孩子看到称号就知道"我真学会了什么"
const TITLE_DEFS = [
  {
    id: 'comparative_master', name: '比较级小达人', icon: '🏅',
    desc: '完成 Unit 3 专项巩固，零求助、独立正确率≥85%', cat: '突破', rarity: '稀有' },
  {
    id: 'superlative_slayer', name: '最高级终结者', icon: '⚔️',
    desc: '完成最高级专项复习（加练3），正确率≥90%', cat: '突破', rarity: '稀有' },
  {
    id: 'spelling_star', name: '拼写小能手', icon: '✏️',
    desc: '连续答对20道拼写题（零求助）', cat: '突破', rarity: '普通' },
  {
    id: 'streak_warrior', name: '坚持小勇士', icon: '🔥',
    desc: '连续签到7天', cat: '坚持', rarity: '普通' },
  {
    id: 'unit3_conqueror', name: 'Unit 3 征服者', icon: '👑',
    desc: 'u3r1-u3r5全部完成，平均正确率≥80%', cat: '学业', rarity: '稀有' },
  // 2026-10-13 Elouise要求：称号墙补到U4/U5/U6
  {
    id: 'passive_voice_pro', name: '被动语态达人', icon: '🔧',
    desc: 'u4r1-u4r5全部完成，平均正确率≥80%', cat: '学业', rarity: '稀有' },
  {
    id: 'unit4_conqueror', name: 'Unit 4 征服者', icon: '🏭',
    desc: '完成 Unit 4 全部课程（发明主题）', cat: '学业', rarity: '稀有' },
  {
    id: 'present_perfect_master', name: '现在完成时高手', icon: '⏳',
    desc: 'u5r1-u5r5全部完成，平均正确率≥80%', cat: '学业', rarity: '稀有' },
  {
    id: 'unit5_conqueror', name: 'Unit 5 征服者', icon: '✈️',
    desc: '完成 Unit 5 全部课程（交流主题）', cat: '学业', rarity: '稀有' },
  {
    id: 'unit6_conqueror', name: 'Unit 6 征服者', icon: '🏛️',
    desc: 'u6r1-u6r5全部完成，平均正确率≥80%', cat: '学业', rarity: '史诗' },
  // 2026-11-02 Elouise要求：U7/U8 称号（课程+单词+巩固练）
  {
    id: 'conditional_master', name: '条件句高手', icon: '🔀',
    desc: 'u7r1-u7r5全部完成，平均正确率≥80%', cat: '学业', rarity: '稀有' },
  {
    id: 'unit7_conqueror', name: 'Unit 7 征服者', icon: '🧠',
    desc: '完成 Unit 7 全部课程（记忆主题）', cat: '学业', rarity: '史诗' },
  {
    id: 'adverb_master', name: '副词达人', icon: '🌀',
    desc: 'u8r1-u8r5全部完成，平均正确率≥80%', cat: '学业', rarity: '稀有' },
  {
    id: 'unit8_conqueror', name: 'Unit 8 征服者', icon: '🐾',
    desc: '完成 Unit 8 全部课程（宠物主题）', cat: '学业', rarity: '史诗' },
  {
    id: 'units78_conqueror', name: '双单元征服者', icon: '👑',
    desc: 'u7r1-u7r5 与 u8r1-u8r5 全部完成，平均正确率≥80%', cat: '学业', rarity: '史诗' },
  {
    id: 'word_u7_master', name: 'U7 单词通', icon: '📝',
    desc: 'Unit 7 全部 31 个词达到掌握级', cat: '探索', rarity: '稀有' },
  {
    id: 'word_u8_master', name: 'U8 单词通', icon: '📝',
    desc: 'Unit 8 全部 30 个词达到掌握级', cat: '探索', rarity: '稀有' },
  {
    id: 'word_u78_master', name: '单词双通', icon: '📚',
    desc: 'Unit 7 + Unit 8 共 61 个词全部达到掌握级', cat: '探索', rarity: '史诗' },
  {
    id: 'unit7_consolidation', name: 'U7 巩固达人', icon: '🔄',
    desc: '完成 Unit 7 全部 5 节巩固练', cat: '学业', rarity: '普通' },
  {
    id: 'unit7_consolidation_master', name: 'U7 巩固高手', icon: '🏅',
    desc: 'Unit 7 巩固练平均独立正确率≥85% 且零求助', cat: '突破', rarity: '稀有' },
  {
    id: 'unit8_consolidation', name: 'U8 巩固达人', icon: '🔄',
    desc: '完成 Unit 8 全部 5 节巩固练', cat: '学业', rarity: '普通' },
  {
    id: 'unit8_consolidation_master', name: 'U8 巩固高手', icon: '🏅',
    desc: 'Unit 8 巩固练平均独立正确率≥85% 且零求助', cat: '突破', rarity: '稀有' },
  // 2026-10-14 Elouise要求：错题成就（2026-10-14 19:05加难度：太容易，提10-20倍）
  {
    id: 'mistake_slayer', name: '错题克星', icon: '🗡️',
    desc: '累计消灭100道待复测错题（零帮助独立答对）', cat: '探索', rarity: '稀有' },
  {
    id: 'comeback_kid', name: '知错就改', icon: '💪',
    desc: '从错题本重做20道题并答对', cat: '探索', rarity: '普通' },
  {
    id: 'daily_challenger', name: '闯关达人', icon: '🎯',
    desc: '完成3次每日闯关', cat: '坚持', rarity: '普通' },
  // 2026-10-15 Elouise要求：连闯/签到系列称号
  {
    id: 'challenge_streak_7', name: '连闯七天', icon: '🔥',
    desc: '连续7天完成今日闯关', cat: '坚持', rarity: '稀有' },
  {
    id: 'signin_14', name: '半月坚持', icon: '📅',
    desc: '连续签到14天', cat: '坚持', rarity: '普通' },
  {
    id: 'signin_21', name: '三周习惯', icon: '🌱',
    desc: '连续签到21天', cat: '坚持', rarity: '普通' },
  {
    id: 'signin_36', name: '月余不辍', icon: '🏵️',
    desc: '连续签到36天', cat: '坚持', rarity: '稀有' },
  {
    id: 'signin_100', name: '百日筑基', icon: '💯',
    desc: '连续签到100天', cat: '坚持', rarity: '史诗' },
  {
    id: 'signin_120', name: '百廿持恒', icon: '👑',
    desc: '连续签到120天', cat: '坚持', rarity: '史诗' },
  {
    id: 'irregular_slayer', name: '不规则克星', icon: '⚡',
    desc: '不规则变化6道题全部独立答对', cat: '突破', rarity: '普通' },
  // 2026-10-16 Elouise要求：加20个成就（连胜闯关/单词学习/错题累积/做题数/课程数）
  // ——— 每天连胜闯关（4） ———
  { id: 'challenge_streak_3', name: '连闯三天', icon: '🔥', desc: '连续3天完成今日闯关', cat: '坚持', rarity: '普通' },
  { id: 'challenge_streak_14', name: '连闯两周', icon: '🌟', desc: '连续14天完成今日闯关', cat: '坚持', rarity: '史诗' },
  { id: 'challenge_streak_30', name: '月度闯关王', icon: '👑', desc: '连续30天完成今日闯关', cat: '坚持', rarity: '史诗' },
  { id: 'challenge_streak_60', name: '闯关传奇', icon: '💎', desc: '连续60天完成今日闯关', cat: '传奇', rarity: '传说' },
  // ——— 单词学习（4） ———
  { id: 'word_50', name: '单词新秀', icon: '📝', desc: '单词学习累计掌握50个词', cat: '探索', rarity: '稀有' },
  { id: 'word_150', name: '单词能手', icon: '📚', desc: '单词学习累计掌握150个词', cat: '探索', rarity: '史诗' },
  { id: 'word_250', name: '单词大师', icon: '🎓', desc: '单词学习累计掌握250个词', cat: '探索', rarity: '史诗' },
  { id: 'word_350', name: '单词王者', icon: '👑', desc: '单词学习累计掌握350个词（全掌握）', cat: '传奇', rarity: '传说' },
  // ——— 错题累积（4） ———
  { id: 'mistake_10', name: '初露锋芒', icon: '🗡️', desc: '累计消灭10道错题', cat: '探索', rarity: '普通' },
  { id: 'mistake_50', name: '错题猎人', icon: '🏹', desc: '累计消灭50道错题', cat: '探索', rarity: '稀有' },
  { id: 'mistake_200', name: '错题终结者', icon: '⚔️', desc: '累计消灭200道错题', cat: '探索', rarity: '史诗' },
  { id: 'mistake_500', name: '错题传奇', icon: '🌟', desc: '累计消灭500道错题', cat: '传奇', rarity: '传说' },
  // ——— 整体做题数（4） ———
  { id: 'questions_100', name: '小试牛刀', icon: '🎯', desc: '累计做题100道', cat: '学业', rarity: '普通' },
  { id: 'questions_500', name: '渐入佳境', icon: '📈', desc: '累计做题500道', cat: '学业', rarity: '稀有' },
  { id: 'questions_1000', name: '题海无涯', icon: '🌊', desc: '累计做题1000道', cat: '学业', rarity: '史诗' },
  { id: 'questions_2000', name: '题王', icon: '👑', desc: '累计做题2000道', cat: '传奇', rarity: '传说' },
  // ——— 做完课程数（4） ———
  { id: 'courses_5', name: '初涉课堂', icon: '🚪', desc: '累计完成5节课', cat: '学业', rarity: '普通' },
  { id: 'courses_10', name: '学有所成', icon: '📖', desc: '累计完成10节课', cat: '学业', rarity: '稀有' },
  { id: 'courses_15', name: '学富五车', icon: '🎒', desc: '累计完成15节课', cat: '学业', rarity: '稀有' },
  { id: 'courses_20', name: '全部征服', icon: '🏆', desc: '累计完成20节课', cat: '传奇', rarity: '史诗' },
  // 2026-10-16 Elouise要求：加4个累计学习分钟数成就 + 10个其他新成就
  // ——— 累计学习分钟数（4） ———
  { id: 'minutes_60', name: '初涉学海', icon: '⏱️', desc: '累计学习60分钟', cat: '坚持', rarity: '普通' },
  { id: 'minutes_300', name: '渐入佳境', icon: '⏰', desc: '累计学习300分钟（5小时）', cat: '坚持', rarity: '普通' },
  { id: 'minutes_900', name: '持之以恒', icon: '🕐', desc: '累计学习900分钟（15小时）', cat: '坚持', rarity: '普通' },
  { id: 'minutes_1800', name: '学霸本色', icon: '👑', desc: '累计学习1800分钟（30小时）', cat: '坚持', rarity: '普通' },
  // ——— 其他新成就（10） ———
  { id: 'review_3', name: '复习达人', icon: '📝', desc: '完成3节复习课', cat: '学业', rarity: '普通' },
  { id: 'independent_5', name: '自力更生', icon: '💪', desc: '零求助完成5节课', cat: '突破', rarity: '普通' },
  { id: 'streak_15', name: '连对高手', icon: '🔥', desc: '连续答对15道题（零求助）', cat: '突破', rarity: '普通' },
  { id: 'retry_10', name: '知错能改', icon: '🔄', desc: '重做答对10道题', cat: '探索', rarity: '普通' },
  { id: 'vocab_30', name: '生词收藏家', icon: '📚', desc: '生词本收藏30个词', cat: '探索', rarity: '普通' },
  { id: 'perfect_1', name: '满分闯关', icon: '💯', desc: '每日闯关获得满分', cat: '突破', rarity: '普通' },
  { id: 'morning_1', name: '早起鸟', icon: '🌅', desc: '早上7点前完成一节课', cat: '坚持', rarity: '普通' },
  { id: 'night_1', name: '夜读星', icon: '🌙', desc: '晚上22点后完成一节课', cat: '坚持', rarity: '普通' },
  { id: 'weekend_50', name: '周末学霸', icon: '📅', desc: '周末累计完成50节课', cat: '坚持', rarity: '普通' },
  { id: 'no_typo_50', name: '火眼金睛', icon: '👁️', desc: '连续50道题无错误', cat: '突破', rarity: '普通' },

  // 2026-10-17 Elouise：补齐到80个——等级制+新类别
  { id: 'streak_30', name: '连对大师', icon: '🔥', desc: '连续答对30道（零求助）', cat: '突破', rarity: '普通' },
  { id: 'streak_50', name: '连对宗师', icon: '💥', desc: '连续答对50道（零求助）', cat: '突破', rarity: '普通' },
  { id: 'minutes_3600', name: '学霸本色·金', icon: '⏰', desc: '累计学习3600分钟（60小时）', cat: '坚持', rarity: '普通' },
  { id: 'vocab_100', name: '生词大户', icon: '📚', desc: '生词本100个词', cat: '探索', rarity: '普通' },
  { id: 'review_10', name: '复习专家', icon: '🔄', desc: '完成10节复习课', cat: '学业', rarity: '普通' },
  { id: 'independent_10', name: '独立大师', icon: '💪', desc: '零求助完成10节课', cat: '突破', rarity: '普通' },
  { id: 'retry_30', name: '知错能改·金', icon: '🛠️', desc: '重做答对30道', cat: '探索', rarity: '普通' },
  { id: 'perfect_3', name: '满分常客', icon: '💯', desc: '每日闯关满分3次', cat: '突破', rarity: '普通' },
  { id: 'vocab_master_50', name: '词汇小成', icon: '📖', desc: '50个单词达到掌握级', cat: '探索', rarity: '普通' },
  { id: 'vocab_master_100', name: '词汇大师', icon: '👑', desc: '100个单词达到掌握级', cat: '探索', rarity: '普通' },
  { id: 'morning_7', name: '早起习惯', icon: '🌅', desc: '7天早上7点前学习', cat: '坚持', rarity: '普通' },
  { id: 'night_7', name: '夜读习惯', icon: '🌙', desc: '7天晚上22点后学习', cat: '坚持', rarity: '普通' },
  { id: 'daily_7', name: '闯关一周', icon: '🎯', desc: '完成7天每日闯关', cat: '坚持', rarity: '普通' },
  { id: 'daily_30', name: '闯关一月', icon: '🏆', desc: '完成30天每日闯关', cat: '坚持', rarity: '普通' },
  { id: 'no_typo_100', name: '火眼金睛·金', icon: '👁️', desc: '连续100道无错误', cat: '突破', rarity: '普通' },
  { id: 'help_free_20', name: '独立20连', icon: '🚀', desc: '连续20道零求助', cat: '突破', rarity: '普通' },
  { id: 'weekend_100', name: '周末战神', icon: '⚔️', desc: '周末累计完成100节课', cat: '坚持', rarity: '普通' },
  { id: 'midnight_oil', name: '夜猫子', icon: '🦉', desc: '凌晨0-5点完成学习（隐藏）', cat: '传奇', rarity: '普通' },
  { id: 'first_light', name: '破晓者', icon: '🌄', desc: '早上5-6点完成学习（隐藏）', cat: '传奇', rarity: '普通' },
  { id: 'marathon', name: '马拉松', icon: '🏃', desc: '单日学习超过120分钟', cat: '坚持', rarity: '普通' },
  { id: 'comeback', name: '卷土重来', icon: '💫', desc: '同一道错题重做3次后答对', cat: '探索', rarity: '普通' },
  { id: 'perfectionist', name: '完美主义', icon: '✨', desc: '单节课100%正确率（20题+）', cat: '突破', rarity: '普通' },
  { id: 'explorer', name: '探索者', icon: '🧭', desc: '使用过全部4种单词模式', cat: '探索', rarity: '普通' },
  { id: 'social', name: '分享达人', icon: '💌', desc: '分享学习报告给家长（隐藏）', cat: '传奇', rarity: '普通' },
  { id: 'lucky_7', name: '幸运七', icon: '🍀', desc: '7月7日完成学习（隐藏）', cat: '传奇', rarity: '普通' },
  { id: 'century', name: '百年大计', icon: '💯', desc: '累计答对1000道题', cat: '学业', rarity: '传说' },
  // 2026-11-18 Elouise：新增三个掌握型称号（先教再考/产出/复述）
  { id: 'true_mastery', name: '真学会', icon: '✅', desc: '同一错题点三次隔日新变式都过，且能讲出为什么', cat: '突破', rarity: '稀有' },
  { id: 'write_it_myself', name: '自己写出来', icon: '✍️', desc: '新课产出题一次答对率达到 70%', cat: '突破', rarity: '稀有' },
  { id: 'story_reteller', name: '故事复述者', icon: '📖', desc: '听完故事能用句框复述三句，且能讲出寓意', cat: '探索', rarity: '普通' },
];

// 计算某课程的独立正确率（每题取最后一次作答，helped=0才算独立）
function lessonIndependentRate(lidPrefix) {
  try {
    const rows = db.prepare(
      "SELECT item_id, correct, helped, pasted FROM attempts WHERE item_id LIKE ?"
    ).all(lidPrefix + '%');
    if (rows.length === 0) return { rate: 0, count: 0, helpedAny: false };
    const last = {};
    for (const r of rows) last[r.item_id] = r;
    const ids = Object.keys(last);
    // 2026-11-18：粘贴答对不算独立正确（pasted=1 的 correct 不计入分子）
    const correct = ids.filter(id => last[id].correct === 1 && last[id].pasted !== 1).length;
    const helpedAny = ids.some(id => last[id].helped === 1);
    // 也查 help_events 表（旧数据可能只记在这里）
    let he = { c: 0 };
    try {
      he = db.prepare("SELECT COUNT(*) c FROM help_events WHERE item_id LIKE ?").get(lidPrefix + '%');
    } catch {}
    return { rate: ids.length ? correct / ids.length : 0, count: ids.length, helpedAny: helpedAny || (he.c > 0) };
  } catch { return { rate: 0, count: 0, helpedAny: false }; }
}

function lessonDone(lid) {
  try {
    const st = db.prepare('SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id=?').get(lid);
    return st && st.p1_done === 1 && st.p2_done === 1;
  } catch { return false; }
}

// 检查并颁发称号，返回新获得的称号 id 列表
function checkTitles() {
  const newly = [];
  let earned = new Set();
  try {
    for (const r of db.prepare('SELECT title_id FROM titles').all()) earned.add(r.title_id);
  } catch {}
  const grant = (id) => {
    if (earned.has(id)) return;
    try {
      db.prepare('INSERT OR IGNORE INTO titles(title_id) VALUES(?)').run(id);
      earned.add(id);
      newly.push(id);
    } catch {}
  };
  // 1. 比较级小达人：u3-consolidate 零求助、独立正确率≥85%
  try {
    const s = lessonIndependentRate('u3-consolidate');
    if (s.count > 0 && !s.helpedAny && s.rate >= 0.85) grant('comparative_master');
  } catch {}
  // 2. 最高级终结者：review3 正确率≥90%（允许求助，但正确率高）
  try {
    const s = lessonIndependentRate('review3');
    if (s.count >= 10 && s.rate >= 0.90) grant('superlative_slayer');
  } catch {}
  // 3. 拼写小能手：连续20道拼写题全对且零求助（按时间顺序）
  try {
    const rows = db.prepare(
      "SELECT correct, helped, pasted FROM attempts ORDER BY id DESC LIMIT 60"
    ).all();
    let streak = 0;
    for (const r of rows) {
      // 2026-11-18：粘贴答对不断连对——粘贴的 correct 不计入连胜
      if (r.correct === 1 && r.helped === 0 && r.pasted !== 1) streak++;
      else break;
    }
    if (streak >= 20) grant('spelling_star');
  } catch {}
  // 4. 坚持小勇士：连续签到7天
  // 2026-10-15 Elouise：加签到系列称号（14/21/36/100/120天）+ 连闯7天
  try {
    const st = checkinStatus();
    if (st && st.streak >= 7) grant('streak_warrior');
    if (st && st.streak >= 7) grant('challenge_streak_7');
    if (st && st.streak >= 14) grant('signin_14');
    if (st && st.streak >= 21) grant('signin_21');
    if (st && st.streak >= 36) grant('signin_36');
    if (st && st.streak >= 100) grant('signin_100');
    if (st && st.streak >= 120) grant('signin_120');
  } catch {}
  // 5. Unit 3 征服者：u3r1-u3r5全完成，平均独立正确率≥80%
  try {
    const lids = ['u3r1', 'u3r2', 'u3r3', 'u3r4', 'u3r5'];
    if (lids.every(lessonDone)) {
      let sum = 0, n = 0;
      for (const lid of lids) {
        const s = lessonIndependentRate(lid);
        if (s.count > 0) { sum += s.rate; n++; }
      }
      if (n > 0 && sum / n >= 0.80) grant('unit3_conqueror');
    }
  } catch {}
  // 2026-10-13 Elouise要求：U4/U5/U6称号
  const unitConqueror = (unit, titleId) => {
    try {
      const lids = Array.from({ length: unitLessonCount(unit) }, (_, i) => `u${unit}r${i + 1}`);
      if (lids.every(lessonDone)) {
        let sum = 0, n = 0;
        for (const lid of lids) {
          const s = lessonIndependentRate(lid);
          if (s.count > 0) { sum += s.rate; n++; }
        }
        if (n > 0 && sum / n >= 0.80) grant(titleId);
      }
    } catch {}
  };
  // 2026-12-15 U2 重建：U2 征服者按新 15 节算（此前无 unit2 称号；lessonDone 旧口径
  // 下旧轮次 r1–r5 全完成也凑不齐 15 节，不会误颁）
  unitConqueror(2, 'unit2_conqueror');
  unitConqueror(4, 'passive_voice_pro');
  unitConqueror(4, 'unit4_conqueror');
  unitConqueror(5, 'present_perfect_master');
  unitConqueror(5, 'unit5_conqueror');
  unitConqueror(6, 'unit6_conqueror');
  // 2026-11-02 Elouise要求：U7/U8 课程称号（与 U4/U5/U6 同口径：五节全完成 + 平均独立正确率≥80%）
  unitConqueror(7, 'conditional_master');
  unitConqueror(7, 'unit7_conqueror');
  unitConqueror(8, 'adverb_master');
  unitConqueror(8, 'unit8_conqueror');
  // 双单元征服者：U7+U8 十课全完成，平均独立正确率≥80%
  try {
    const lids = [1, 2, 3, 4, 5].flatMap(i => [`u7r${i}`, `u8r${i}`]);
    if (lids.every(lessonDone)) {
      let sum = 0, n = 0;
      for (const lid of lids) {
        const s = lessonIndependentRate(lid);
        if (s.count > 0) { sum += s.rate; n++; }
      }
      if (n > 0 && sum / n >= 0.80) grant('units78_conqueror');
    }
  } catch {}
  // U7/U8 单词：全部达到掌握级（4级）
  try {
    if (countMasteredUnitWords(UNIT7_WORDS) >= 31) grant('word_u7_master');
    if (countMasteredUnitWords(UNIT8_WORDS) >= 30) grant('word_u8_master');
    if (countMasteredUnitWords(UNIT78_WORDS) >= 61) grant('word_u78_master');
  } catch {}
  // U7/U8 巩固练：5 节全完成 / 平均独立正确率≥85% 且零求助（巩固课未上线时自然不触发）
  const consolidateMaster = (unit, titleId) => {
    try {
      const lids = [1, 2, 3, 4, 5].map(i => `u${unit}r${i}-consolidate`);
      if (!lids.every(lessonDone)) return;
      let sum = 0, n = 0, helpedAny = false;
      for (const lid of lids) {
        const s = lessonIndependentRate(lid);
        if (s.count > 0) { sum += s.rate; n++; }
        helpedAny = helpedAny || s.helpedAny;
      }
      if (n > 0 && !helpedAny && sum / n >= 0.85) grant(titleId);
    } catch {}
  };
  try { if (countDoneConsolidate(7) >= 5) grant('unit7_consolidation'); } catch {}
  try { if (countDoneConsolidate(8) >= 5) grant('unit8_consolidation'); } catch {}
  consolidateMaster(7, 'unit7_consolidation_master');
  consolidateMaster(8, 'unit8_consolidation_master');
  // 2026-10-14 Elouise要求：错题成就
  // 1. 错题克星：累计 resolved 100道待复测（零帮助独立答对才会计入 resolved）——2026-10-14 19:05加难度（10倍）
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM retest_queue WHERE status='resolved'").get();
    if (r && r.c >= 100) grant('mistake_slayer');
  } catch {}
  // 2. 知错就改：从错题本单题重做20道并答对——2026-10-14 19:05加难度（20倍）
  // 判定：有 attempts 的 item_id 来自单题重做且 correct=1。单题重做的 session 特征：URL 带 retry_item，
  // 服务端无法直接区分，改用：错题本展示过的 item（attempts correct=0 过）后来 correct=1 且 independent=1
  try {
    const r = db.prepare(`
      SELECT COUNT(DISTINCT a.item_id) c FROM attempts a
      WHERE a.correct=1 AND a.independent=1
      AND EXISTS (SELECT 1 FROM attempts b WHERE b.item_id=a.item_id AND b.correct=0)
    `).get();
    if (r && r.c >= 20) grant('comeback_kid');
  } catch {}
  // 3. 闯关达人：完成3次每日闯关
  try {
    const r = db.prepare("SELECT value FROM app_state WHERE key='daily_retest_count'").get();
    if (r && (parseInt(r.value, 10) || 0) >= 3) grant('daily_challenger');
  } catch {}
  // 4. 不规则克星：6道不规则题全部独立答对（取最后一次作答）
  try {
    const irregularIds = ['u3-consolidate-v1-s3','u3-consolidate-v1-s6','u3r2-v1-s20','u3r2-v1-s19','review3-v1-s5','review3-v1-s10','review3-v1-s1'];
    let okCount = 0;
    for (const iid of irregularIds) {
      const r = db.prepare("SELECT correct, helped, pasted FROM attempts WHERE item_id=? ORDER BY rowid DESC LIMIT 1").get(iid);
      // 2026-11-18：粘贴答对不算独立答对
      if (r && r.correct === 1 && r.helped === 0 && r.pasted !== 1) okCount++;
    }
    if (okCount >= 6) grant('irregular_slayer');
  } catch {}
  // 2026-10-16 Elouise要求：20个新成就（连胜闯关/单词/错题累积/做题数/课程数）
  // ——— 连胜闯关：查每日闯关完成天数 ———
  try {
    const r = db.prepare("SELECT COUNT(DISTINCT date(created_at)) c FROM daily_challenge WHERE completed=1").get();
    const days = r ? r.c : 0;
    if (days >= 3) grant('challenge_streak_3');
    if (days >= 14) grant('challenge_streak_14');
    if (days >= 30) grant('challenge_streak_30');
    if (days >= 60) grant('challenge_streak_60');
  } catch {}
  // ——— 单词学习：查服务端同步的掌握词数 ———
  try {
    const r = db.prepare("SELECT value FROM app_state WHERE key='word_mastered_count'").get();
    const wc = r ? (parseInt(r.value, 10) || 0) : 0;
    if (wc >= 50) grant('word_50');
    if (wc >= 150) grant('word_150');
    if (wc >= 250) grant('word_250');
    if (wc >= 350) grant('word_350');
  } catch {}
  // ——— 错题累积：resolved 计数 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM retest_queue WHERE status='resolved'").get();
    const mc = r ? r.c : 0;
    if (mc >= 10) grant('mistake_10');
    if (mc >= 50) grant('mistake_50');
    if (mc >= 200) grant('mistake_200');
    if (mc >= 500) grant('mistake_500');
  } catch {}
  // ——— 整体做题数 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM attempts").get();
    const qc = r ? r.c : 0;
    if (qc >= 100) grant('questions_100');
    if (qc >= 500) grant('questions_500');
    if (qc >= 1000) grant('questions_1000');
    if (qc >= 2000) grant('questions_2000');
  } catch {}
  // ——— 做完课程数 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%'").get();
    const cc = r ? r.c : 0;
    if (cc >= 5) grant('courses_5');
    if (cc >= 10) grant('courses_10');
    if (cc >= 15) grant('courses_15');
    if (cc >= 20) grant('courses_20');
  } catch {}
  // 2026-10-16 Elouise要求：4个累计学习分钟数 + 10个其他新成就
  // ——— 累计学习分钟数 ———
  try {
    const r = db.prepare("SELECT COALESCE(SUM(elapsed_ms),0) ms FROM attempts").get();
    const mins = Math.round((r ? r.ms : 0) / 60000);
    if (mins >= 60) grant('minutes_60');
    if (mins >= 300) grant('minutes_300');
    if (mins >= 900) grant('minutes_900');
    if (mins >= 1800) grant('minutes_1800');
  } catch {}
  // ——— 复习达人：完成3节复习课 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE lesson_id LIKE 'review%' AND p1_done=1 AND p2_done=1").get();
    if (r && r.c >= 3) grant('review_3');
  } catch {}
  // ——— 自力更生：零求助完成5节课 ———
  try {
    const r = db.prepare(`
      SELECT COUNT(DISTINCT ls.lesson_id) c FROM lesson_state ls
      WHERE ls.p1_done=1 AND ls.p2_done=1
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.item_id LIKE ls.lesson_id || '%' AND a.helped=1)
      AND NOT EXISTS (SELECT 1 FROM help_events h WHERE h.item_id LIKE ls.lesson_id || '%')
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.item_id LIKE ls.lesson_id || '%' AND a.pasted=1)
    `).get();
    if (r && r.c >= 5) grant('independent_5');
  } catch {}
  // ——— 连对高手：连续答对15道题（零求助） ———
  try {
    const rows = db.prepare("SELECT correct, helped, pasted FROM attempts ORDER BY id DESC LIMIT 30").all();
    let streak = 0;
    for (const r of rows) {
      // 2026-11-18：粘贴答对不计入连胜
      if (r.correct === 1 && r.helped === 0 && r.pasted !== 1) streak++;
      else break;
    }
    if (streak >= 15) grant('streak_15');
  } catch {}
  // ——— 知错能改：重做答对10道题 ———
  try {
    const r = db.prepare("SELECT COUNT(DISTINCT item_id) c FROM attempts WHERE verdict='correct_retry' AND pasted=0").get();
    if (r && r.c >= 10) grant('retry_10');
  } catch {}
  // ——— 生词收藏家：生词本收藏30个词 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM vocab_words").get();
    if (r && r.c >= 30) grant('vocab_30');
  } catch {}
  // ——— 满分闯关：每日闯关获得满分 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM daily_challenge WHERE completed=1 AND score=100").get();
    if (r && r.c >= 1) grant('perfect_1');
  } catch {}
  // ——— 早起鸟：早上7点前完成学习 ———
  // ——— 早起鸟：早上7点前完成一节课（2026-10-17 Elouise：按完成课程数） ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND CAST(strftime('%H', datetime(updated_at, '+8 hours')) AS INTEGER) < 7").get();
    if (r && r.c >= 1) grant('morning_1');
  } catch {}
  // ——— 夜读星：晚上22点后完成一节课 ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND CAST(strftime('%H', datetime(updated_at, '+8 hours')) AS INTEGER) >= 22").get();
    if (r && r.c >= 1) grant('night_1');
  } catch {}
  // ——— 周末学霸：周末累计完成50节课（2026-10-17 Elouise：按完成课程数，不是答题数） ———
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND strftime('%w', datetime(updated_at, '+8 hours')) IN ('0','6')").get();
    if (r && r.c >= 50) grant('weekend_50');
  } catch {}
  // ——— 火眼金睛：连续50道题无拼写错误 ———
  try {
    const rows = db.prepare("SELECT verdict, pasted FROM attempts ORDER BY id DESC LIMIT 60").all();
    let streak = 0;
    for (const r of rows) {
      // 2026-11-18：粘贴的答案没有拼写可言，不计入"无拼写错误"连胜
      if (r.verdict !== 'typo' && r.pasted !== 1) streak++;
      else break;
    }
    if (streak >= 50) grant('no_typo_50');
  } catch {}
  // ——— 2026-10-17新增26个：等级制 ———
  // 连对30/50
  try {
    const rows = db.prepare("SELECT correct, helped, pasted FROM attempts ORDER BY id DESC LIMIT 60").all();
    let s = 0;
    // 2026-11-18：粘贴答对不计入连胜
    for (const r of rows) { if (r.correct === 1 && r.helped === 0 && r.pasted !== 1) s++; else break; }
    if (s >= 30) grant('streak_30');
    if (s >= 50) grant('streak_50');
  } catch {}
  // 3600分钟
  try {
    const r = db.prepare("SELECT COALESCE(SUM(elapsed_ms),0) ms FROM attempts").get();
    if (r && r.ms >= 3600 * 60 * 1000) grant('minutes_3600');
  } catch {}
  // 生词100
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM vocab_words").get();
    if (r && r.c >= 100) grant('vocab_100');
  } catch {}
  // 复习10节
  try {
    const r = db.prepare("SELECT COUNT(DISTINCT lesson_id) c FROM lesson_state WHERE p2_done=1 AND lesson_id LIKE 'review%'").get();
    if (r && r.c >= 10) grant('review_10');
  } catch {}
  // 零求助10节
  try {
    const r = db.prepare(`SELECT COUNT(*) c FROM (
      SELECT lesson_id FROM attempts GROUP BY lesson_id HAVING SUM(helped)=0 AND COUNT(*)>=5
    )`).get();
    if (r && r.c >= 10) grant('independent_10');
  } catch {}
  // 重做30道
  try {
    const r = db.prepare("SELECT COUNT(DISTINCT item_id) c FROM attempts WHERE verdict='correct_retry' AND pasted=0").get();
    if (r && r.c >= 30) grant('retry_30');
  } catch {}
  // 满分3次
  try {
    const r = db.prepare("SELECT value FROM app_state WHERE key='daily_retest_perfect'").get();
    if (r && parseInt(r.value) >= 3) grant('perfect_3');
  } catch {}
  // 掌握50/100词
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM word_mastery WHERE level>=4").get();
    if (r && r.c >= 50) grant('vocab_master_50');
    if (r && r.c >= 100) grant('vocab_master_100');
  } catch {}
  // 早起7次/夜读7次（按天去重，2026-10-17：按完成课程数）
  try {
    const r1 = db.prepare("SELECT COUNT(DISTINCT date(updated_at, '+8 hours')) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND CAST(strftime('%H', datetime(updated_at, '+8 hours')) AS INTEGER) < 7").get();
    if (r1 && r1.c >= 7) grant('morning_7');
    const r2 = db.prepare("SELECT COUNT(DISTINCT date(updated_at, '+8 hours')) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND CAST(strftime('%H', datetime(updated_at, '+8 hours')) AS INTEGER) >= 22").get();
    if (r2 && r2.c >= 7) grant('night_7');
  } catch {}
  // 闯关7/30天
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM checkins WHERE kind='challenge'").get();
    if (r && r.c >= 7) grant('daily_7');
    if (r && r.c >= 30) grant('daily_30');
  } catch {}
  // 100道无拼写错
  try {
    const rows = db.prepare("SELECT verdict FROM attempts ORDER BY id DESC LIMIT 120").all();
    let streak = 0;
    for (const r of rows) { if (r.verdict !== 'typo') streak++; else break; }
    if (streak >= 100) grant('no_typo_100');
  } catch {}
  // 连续20道零求助
  try {
    const rows = db.prepare("SELECT helped FROM attempts ORDER BY id DESC LIMIT 25").all();
    let s = 0;
    for (const r of rows) { if (r.helped === 0) s++; else break; }
    if (s >= 20) grant('help_free_20');
  } catch {}
  // 周末100次
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND strftime('%w', datetime(updated_at, '+8 hours')) IN ('0','6')").get();
    if (r && r.c >= 100) grant('weekend_100');
  } catch {}
  // 凌晨0-5点（隐藏，2026-10-17：按完成课程数）
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND CAST(strftime('%H', datetime(updated_at, '+8 hours')) AS INTEGER) BETWEEN 0 AND 4").get();
    if (r && r.c >= 1) grant('midnight_oil');
  } catch {}
  // 早上5-6点（隐藏）
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM lesson_state WHERE p1_done=1 AND p2_done=1 AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%' AND CAST(strftime('%H', datetime(updated_at, '+8 hours')) AS INTEGER) BETWEEN 5 AND 5").get();
    if (r && r.c >= 1) grant('first_light');
  } catch {}
  // 单日120分钟
  try {
    const r = db.prepare(`SELECT MAX(ms) m FROM (SELECT SUM(elapsed_ms) ms FROM attempts GROUP BY date(created_at, '+8 hours'))`).get();
    if (r && r.m >= 120 * 60 * 1000) grant('marathon');
  } catch {}
  // 累计1000道
  try {
    const r = db.prepare("SELECT COUNT(*) c FROM attempts WHERE correct=1").get();
    if (r && r.c >= 1000) grant('century');
  } catch {}
  // 2026-11-18：三个新称号（先教再考/产出/复述）
  // 真学会：retest_passes 里某错题点攒够 3 个不同通过日期（隔日）即颁发。
  // 复测在纸上做，不在 attempts 表里，靠 Elouise 确认后由 /api/admin/record-retest-pass 填表；
  // checkTitles 只读表，绝不直接往 titles 表手写 INSERT。
  try {
    const r = db.prepare(
      "SELECT point, COUNT(DISTINCT pass_date) c FROM retest_passes GROUP BY point HAVING c >= 3"
    ).all();
    if (r && r.length > 0) grant('true_mastery');
  } catch {}
  // 故事复述者：story_retells 里有一次经确认的完整复述（三句框全带对词 + 能讲寓意）即颁发；
  // 记录由 /api/admin/record-retell 填表（Elouise 确认）。
  try {
    const r = db.prepare('SELECT COUNT(*) c FROM story_retells').get();
    if (r && r.c >= 1) grant('story_reteller');
  } catch {}
  // 自己写出来：最近一节已完成的英语正课（u1r1-u8r5），产出题首次答对率 >= 70%。
  // 口径（2026-11-18 定）：产出题 = items.kind='short'（lesson JSON 没有 type 字段，kind 即题型）；
  // 只计该课当前最高版本的题；首次作答 = 每题 MIN(attempts.id)，答对须 correct=1 且 helped=0 且 pasted=0；
  // 已尝试的当前版本产出题 < 该课产出题总数一半时不判定（防升版后只做了几道就误判）。
  // 上线前核查（2026-11-18）：最近已完成课 u1r2 产出首次答对率 v1 40.0%（8/20）、v2 0%（0/3），
  // u1r1 60.0%（12/20），均 <70%，上线后不会立即误颁；u1r3 完成后才首次有机会触发。
  function checkWriteItMyself(lidGlob) {
    try {
      const last = db.prepare(`
        SELECT lesson_id FROM lesson_state
        WHERE p1_done=1 AND p2_done=1 AND lesson_id GLOB ?
        ORDER BY updated_at DESC LIMIT 1
      `).get(lidGlob);
      if (!last) return false;
      const lid = last.lesson_id;
      const total = db.prepare(
        "SELECT COUNT(*) c FROM items WHERE lesson_id=? AND kind='short' AND version=(SELECT MAX(version) FROM items WHERE lesson_id=?)"
      ).get(lid, lid);
      const r = db.prepare(`
        SELECT COUNT(*) n,
               SUM(CASE WHEN a.correct=1 AND a.helped=0 AND a.pasted=0 THEN 1 ELSE 0 END) ok
        FROM (SELECT item_id, MIN(id) AS first_id FROM attempts GROUP BY item_id) f
        JOIN attempts a ON a.id = f.first_id
        JOIN items i ON i.item_id = a.item_id
        WHERE i.lesson_id=? AND i.kind='short'
          AND i.version=(SELECT MAX(version) FROM items WHERE lesson_id=?)
      `).get(lid, lid);
      return !!(r && total && total.c > 0 && r.n >= Math.ceil(total.c / 2) && r.ok / r.n >= 0.70);
    } catch { return false; }
  }
  try {
    // 2026-11-27：自己写出来·语文版（口径照搬英语版，按 yw- 课产出题算；同一枚称号，任一学科达标即颁发）。
    // 上线前核查（2026-11-27 真站库实测）：最近已完成语文正课 yw-u2r1（11-22 学完）产出首次独立答对率 50.0%（1/2），<70%，上线后不会立即误颁。
    if (checkWriteItMyself('u[1-8]r[1-5]') || checkWriteItMyself('yw-u[1-4]r[1-4]')) grant('write_it_myself');
  } catch {}
  // 2026-10-18修：进度条类称号，进度达标自动颁发（防"934/300还未获得"bug）
  try {
    const progressMap = getTitleProgressMap();
    for (const [id, p] of Object.entries(progressMap)) {
      if (p.current >= p.target) grant(id);
    }
  } catch {}
  return newly;
}

// 检查 Unit 3 专项巩固是否过关：零求助、纯独立手写正确率 ≥ 85%
// 2026-10-12修：按session统计。孩子重做一次就是新的一轮，只看本轮的求助和正确率，
// 不再因很久以前用过一次HELP就永远卡死。
function getConsolidationSessionStart() {
  try {
    const r = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_session'").get();
    return r ? r.value : null;
  } catch { return null; }
}

function checkConsolidationPass() {
  try {
    const sessStart = getConsolidationSessionStart();
    const timeFilter = sessStart ? `AND created_at >= '${sessStart}'` : '';
    // 取本轮的作答
    const attempts = db.prepare(
      `SELECT item_id, correct, pasted FROM attempts WHERE item_id LIKE 'u3-consolidate%' ${timeFilter}`
    ).all();
    if (attempts.length === 0) return false;
    // 检查本轮是否有求助记录
    const helps = db.prepare(
      `SELECT COUNT(*) as c FROM help_events WHERE item_id LIKE 'u3-consolidate%' ${timeFilter}`
    ).get();
    if (helps && helps.c > 0) return false; // 本轮用过求助，不算过关
    // 计算独立正确率（每题取最后一次作答）
    // 2026-11-18：粘贴答对不算掌握——最后一次作答是粘贴的，该题按未掌握计
    const lastAttempt = {};
    for (const a of attempts) lastAttempt[a.item_id] = (a.correct === 1 && a.pasted !== 1) ? 1 : 0;
    const ids = Object.keys(lastAttempt);
    const correct = ids.filter(id => lastAttempt[id] === 1).length;
    const rate = ids.length > 0 ? correct / ids.length : 0;
    return rate >= 0.85;
  } catch { return false; }
}

// 开始新的巩固轮次：记录开始时间
function startConsolidationSession() {
  try {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    db.prepare("INSERT OR REPLACE INTO app_state(key, value) VALUES('u3_consolidation_session', ?)").run(now);
  } catch (e) { console.error('[consolidation] startSession', e.message); }
}

// 课程步骤（去答案版；需验证）。?lesson=u2r2 取第 2 课；第 2 课的步骤 1 开场与复盘题由服务端动态生成/筛选
app.get('/api/lesson', auth.requireAuth, (req, res) => {
  // 2026-10-11：课程数据修好后浏览器仍显示旧版（u2r5 事件），禁缓存，
  // 以后更新孩子直接刷新页面就行，永远不需要清缓存/强制刷新
  res.set('Cache-Control', 'no-store');
  const qlid = String(req.query.lesson || 'u2r1');
  // 5 分钟快练（2026-11-11 Elouise 批准，试 3–4 晚）：虚拟课程，10 道题，
  // 错题 + 复习题混着来，每组现取现洗；只练不记——不走门禁、不调 /api/complete、
  // 不写打卡、不判称号、不动错题本（隔离见 attempts.js 与门禁查询的 quick-drill 排除）。
  if (qlid === 'quick-drill') {
    const gen = retest.generateQuickDrill();
    if (!gen.steps.length) return res.status(404).json({ ok: false, error: 'no_items' });
    const choices = {};
    const steps = gen.steps.map((g, idx) => {
      const pub = publicStep(g.step, g.origLessonId, g.origVersion, choices);
      pub.step = idx + 1;
      pub.quick_drill = true;
      pub.knowledge_point = g.knowledge_point;
      return pub;
    });
    return res.json({
      lesson_id: 'quick-drill', version: 1, title: '5 分钟快练',
      home_subtitle: '10 道题，5 分钟，做完立刻看到分',
      practice_end: steps.length, part1_desc: '', part2_desc: '',
      steps, quick_drill: true,
    });
  }
  // 每日闯关（2026-10-14）：虚拟课程，画像驱动动态选题，不走文件和门禁
  if (qlid === 'daily-retest') {
    // 2026-12-17 计数统一修：轮次只认今日剩余清单（与面板“还剩 N 道”、门禁同源），
    // 不再从 pending+weakness 回填池选题——回填题（如 s49）不在今日冻结清单里，
    // 混进来就出现面板 7 道、闯关 8 步。回填入队的题 created=今天，明天进清单。
    const gen = retest.generateDailyRetestFromItems(getTodayMistakes().remaining.map(r => r.item_id));
    const choices = {};
    const steps = gen.steps.map((g, idx) => {
      // 用原始 lessonId 生成 item_id，保证作答记到原题、复测能解决
      const pub = publicStep(g.step, g.origLessonId, g.origVersion, choices);
      pub.step = idx + 1;
      pub.daily_retest = true;
      pub.knowledge_point = g.knowledge_point;
      return pub;
    });
    return res.json({
      lesson_id: 'daily-retest', version: 1, title: '今日闯关',
      home_subtitle: '每天开始先闯关，补上昨天的短板',
      practice_end: steps.length, part1_desc: '', part2_desc: '',
      steps, daily_retest: true,
    });
  }
  // 批量重做（2026-10-15 Elouise）：错题本多选一起做，items=逗号分隔的 item_id 列表
  // 虚拟课程，不走文件和门禁，每道题用原 lesson 的判分
  if (qlid === 'batch-retry') {
    const itemsParam = String(req.query.items || '');
    const itemIds = itemsParam.split(',').map(s => s.trim()).filter(Boolean).slice(0, 20);
    if (!itemIds.length) return res.status(400).json({ ok: false, error: 'no_items' });
    const steps = [];
    const choices = {};
    for (const iid of itemIds) {
      const m = /^([a-z0-9-]+)-v(\d+)-s(\d+)$/i.exec(iid);
      if (!m) continue;
      const origLid = m[1], origVer = Number(m[2]), stepNum = Number(m[3]);
      const OL = loadLesson(origLid);
      if (!OL) continue;
      const origStep = (OL.lesson.steps || []).find(s => s.step === stepNum && (s.kind === 'mcq' || s.kind === 'short' || s.kind === 'chunk'));
      if (!origStep) continue;
      const pub = publicStep(origStep, origLid, origVer, choices);
      pub.step = steps.length + 1;
      pub.batch_retry = true;
      pub.review = true;
      pub.retry_item = iid;
      steps.push(pub);
    }
    if (!steps.length) return res.status(404).json({ ok: false, error: 'no_valid_items' });
    return res.json({
      lesson_id: 'batch-retry', version: 1, title: '错题批量重做',
      home_subtitle: `共 ${steps.length} 道，一道一道来`,
      practice_end: steps.length, part1_desc: '', part2_desc: '',
      steps, batch_retry: true,
    });
  }
  if (req.query.lesson && !validLesson(qlid)) return badLesson(res);
  const lid = qlid;
  const L = loadLesson(lid);
  if (!L) return res.status(404).json({ ok: false, error: 'no_lesson' });
  // 2026-10-16修：单题重做（retry_item）豁免课程解锁检查——错题本是复习，不是新学；
  // 否则"做错题解锁新课"和"做错题需先解锁新课"形成死锁，永远解不了锁。
  const isSingleRetry = !!String(req.query.retry_item || '');
  // 二审三1：前面的课没做完，这门课不开放（直接拼 URL 也进不来）；单题重做豁免
  if (!isSingleRetry && !lessonOpen(lid)) return res.status(403).json({ ok: false, error: 'lesson_locked' });
  // 单题重做（2026-10-14）：错题本"重做这道题"，只返回这一道题，不进整课流程
  const retryItem = String(req.query.retry_item || '');
  if (retryItem) {
    const m = /^([a-z0-9-]+)-v(\d+)-s(\d+)$/i.exec(retryItem);
    if (m) {
      const stepNum = Number(m[3]);
      const origStep = (L.lesson.steps || []).find(s => s.step === stepNum && (s.kind === 'mcq' || s.kind === 'short'));
      if (origStep) {
        const choices = loadChoices(lid);
        const pub = publicStep(origStep, lid, L.lesson.version, choices);
        pub.step = 1;
        pub.single_retry = true;
        pub.review = true;
        return res.json({
          lesson_id: lid, version: L.lesson.version,
          title: '错题重做', home_subtitle: '只做这一道，做对就消掉',
          practice_end: 1, part1_desc: '', part2_desc: '',
          steps: [pub], single_retry: true, retry_item: retryItem,
        });
      }
    }
    // 找不到题目：返回 404，前端会提示
    return res.status(404).json({ ok: false, error: 'retry_item_not_found' });
  }
  // 2026-10-12：u3-consolidate 新一轮开始时重置session计时
  // 如果上次已学完（p1+p2都done），这次打开就是新的一轮
  if (lid === 'u3-consolidate') {
    try {
      const sess = getConsolidationSessionStart();
      // 2026-10-14修：取消"打开已完成课就自动清零"的逻辑（导致"做完→刷新→又没做完"死循环，用户体验极差）
      // 新逻辑：做完就稳定显示完成；想重挑战（刷过关）点"重新挑战"按钮手动重置
      // 只需确保 session 存在（用于过关判定），不重置 p1/p2
      if (!sess) {
        startConsolidationSession();
      }
    } catch (e) { console.error('[consolidation] session', e.message); }
  }
  // 2026-12-15 U2 重建：新 u2r2（v5 起，老人与国王故事阅读）不再走旧广播复盘注入。
  // 旧注入按旧 r2 的 review_weakness/dynamic_opening 步筛选+插复习副本，新课没有这些
  // 字段本已是 no-op，但显式按版本关掉，防以后新课加同名字段被旧逻辑误伤；
  // 回滚到旧 v4 内容时注入自动恢复。
  const steps = (lid === 'u2r2' && Number(L.lesson.version) < 5) ? review.serveU2r2(L.lesson) : L.lesson.steps;
  const choices = loadChoices(lid); // 剧情回调：该课学生已做的选择
  res.json({
    lesson_id: lid, version: L.lesson.version, title: L.lesson.title,
    practice_end: L.lesson.practice_end || 22,
    home_subtitle: L.lesson.home_subtitle || '',
    goal_line: L.lesson.goal_line || '',
    part1_desc: L.lesson.part1_desc || '',
    part2_desc: L.lesson.part2_desc || '',
    // 数学课标记（前端按需加载 KaTeX）+ 多学科品牌/kicker 数据驱动（2026-10-08 数学课上线）
    math: !!L.lesson.math,
    brand: L.lesson.brand || '',
    kicker_story: L.lesson.kicker_story || '',
    kicker_teach: L.lesson.kicker_teach || '',
    answer_placeholder: L.lesson.answer_placeholder || '',
    // 2026-11-01：正课有无对应巩固练（前端完成页显示入口）
    has_consolidate: /^(u[1-8]r\d+)$/.test(lid) ? fs.existsSync(path.join(seed.contentDir(), `lesson-${lid}-consolidate.json`)) : false,
    steps: steps.map(s => publicStep(s, lid, L.lesson.version, choices)),
    // 2026-10-14：u3-consolidate 过关状态（供前端显示"重新挑战"）
    consolidation_passed: lid === 'u3-consolidate' ? (() => {
      try {
        const pr = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_done'").get();
        return !!(pr && pr.value === '1');
      } catch { return false; }
    })() : undefined,
    // 2026-10-14：u3-consolidate 当前轮次开始时间（供前端检测新一轮，清掉旧 sid）
    consolidation_session: lid === 'u3-consolidate' ? (() => {
      try {
        const sr = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_session'").get();
        return sr ? sr.value : null;
      } catch { return null; }
    })() : undefined,
  });
});

// ---- B3 只做 1 题（2026-12-09，极小起步）：一次只给 1 道题 ----
// 选题：待复测错题（英语，/api/retest/pending 同口径）优先，否则当前课的下一道未做题。
// 无新表；作答走正常 /api/attempt（session_id 前缀 tiny-，打卡挂钩见 /api/attempt 内）。
// 公开安全：只下发 publicStep（去掉答案与判分规格），与 /api/lesson 同口径。
// 不做：不弹窗挽留、不追问、不接语法刷题、不计连胜以外的奖励。
function tinyLessonDone(lid) {
  try {
    const r = db.prepare('SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id=?').get(lid);
    return !!(r && r.p1_done === 1 && r.p2_done === 1);
  } catch { return false; }
}
function tinyAttemptedSteps(lid) {
  const set = new Set();
  try {
    const rows = db.prepare('SELECT item_id FROM attempts WHERE item_id LIKE ?').all(lid + '-v%');
    for (const r of rows) {
      const m = /^(.+)-v\d+-s(\d+)$/i.exec(String(r.item_id || ''));
      if (m && m[1] === lid) set.add(Number(m[2]));
    }
  } catch (e) { console.error('[tiny] attempted', e.message); }
  return set;
}
// 当前课的第一道未做题（mcq/short；任何版本下做过都算做过，按步号判）。
// 跳过会触发防重做 403 的步（p1 已完成时的 practice 步、p2 已完成时的非 practice 步）。
function tinyNextStep(lid) {
  const L = loadLesson(lid);
  if (!L) return null;
  const done = tinyAttemptedSteps(lid);
  let p1 = 0, p2 = 0;
  try {
    const st = db.prepare('SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id=?').get(lid);
    if (st) { p1 = st.p1_done === 1 ? 1 : 0; p2 = st.p2_done === 1 ? 1 : 0; }
  } catch {}
  for (const s of (L.lesson.steps || [])) {
    if (s.kind !== 'mcq' && s.kind !== 'short') continue;
    if (done.has(Number(s.step))) continue;
    const ph = s.phase || 'practice';
    if (p1 === 1 && ph === 'practice') continue;
    if (p2 === 1 && ph !== 'practice') continue;
    return s;
  }
  return null;
}
// 当前课：今日计划 focus_lesson 优先；其次最近开过未学完的英语正课；
// 最后按 U1→U8 顺序第一门未学完的正课（U1 不在 orderedLessons() 里，须单独排）。
// 只返回“已开放且有未做题”的课；全做完或锁住的往下找。
function tinyCurrentLesson() {
  const cands = [];
  try {
    const plan = readDailyPlan();
    if (plan && plan.focus_lesson && validLesson(plan.focus_lesson)) cands.push(plan.focus_lesson);
  } catch {}
  try {
    const rows = db.prepare(
      "SELECT lesson_id FROM lesson_state WHERE lesson_id GLOB 'u[0-9]r[0-9]*' ORDER BY updated_at DESC"
    ).all();
    for (const r of rows) { if (r.lesson_id && !cands.includes(r.lesson_id)) cands.push(r.lesson_id); }
  } catch {}
  for (let u = 1; u <= 8; u++) for (let r = 1; r <= unitLessonCount(u); r++) {
    const lid = `u${u}r${r}`;
    if (!cands.includes(lid)) cands.push(lid);
  }
  for (const lid of cands) {
    if (!validLesson(lid)) continue;
    if (tinyLessonDone(lid)) continue;
    if (!tinyNextStep(lid)) continue;
    if (!lessonOpen(lid)) continue;
    return lid;
  }
  return null;
}
app.get('/api/tiny-next', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // ① 待复测错题优先（取最早 pending 的 1 道；loadOriginalStep 失败则落到新课分支）
    try { retest.normalizeRetestQueueVersions(); retest.backfillWrongToRetest(); } catch {}
    const pending = retest.getPending();
    if (pending.length) {
      const it = pending[0];
      const orig = retest.loadOriginalStep(it.item_id);
      if (orig) {
        const pub = publicStep(orig.step, orig.lessonId, orig.version, loadChoices(orig.lessonId));
        pub.step = 1;
        pub.tiny = true;
        pub.review = true;
        pub.retry_item = it.item_id;
        const OL = loadLesson(orig.lessonId);
        return res.json({ ok: true, source: 'retest', lesson_id: orig.lessonId,
          lesson_title: (OL && OL.lesson.title) || orig.lessonId,
          item_id: it.item_id, knowledge_point: it.knowledge_point || 'general', step: pub });
      }
    }
    // ② 当前课的下一道未做题
    const lid = tinyCurrentLesson();
    if (lid) {
      const L = loadLesson(lid);
      const next = tinyNextStep(lid);
      if (L && next) {
        const pub = publicStep(next, lid, L.lesson.version, loadChoices(lid));
        pub.step = 1;
        pub.tiny = true;
        return res.json({ ok: true, source: 'lesson', lesson_id: lid,
          lesson_title: L.lesson.title || lid, item_id: pub.item_id, step: pub });
      }
    }
    return res.json({ ok: false, error: 'no_items' });
  } catch (e) { console.error('[tiny-next]', e.message); res.status(500).json({ ok: false, error: 'tiny_failed' }); }
});

// 续课进度（h 版）：按题目ID记录，落盘服务端；动态插入的复习题不挤占续课位置
app.get('/api/progress', auth.requireAuth, (req, res) => {
  const lid = String(req.query.lesson || '');
  if (!lid || !validLesson(lid)) return badLesson(res);
  const rows = db.prepare('SELECT part, item_id FROM progress WHERE lesson_id=?').all(lid);
  const progress = { p1: null, p2: null };
  for (const r of rows) progress['p' + r.part] = r.item_id;
  res.json({ ok: true, lesson: lid, progress });
});
app.post('/api/progress', auth.requireAuth, (req, res) => {
  const body = req.body || {};
  const lid = String(body.lesson || '');
  const part = parseInt(body.part, 10);
  const itemId = String(body.item_id || '');
  if (!lid || !validLesson(lid) || (part !== 1 && part !== 2) || !itemId) {
    return res.status(400).json({ ok: false, error: 'bad_progress' });
  }
  db.prepare(`INSERT INTO progress(lesson_id, part, item_id, updated_at)
    VALUES(?,?,?,datetime('now'))
    ON CONFLICT(lesson_id, part) DO UPDATE SET item_id=excluded.item_id, updated_at=datetime('now')`)
    .run(lid, part, itemId);
  res.json({ ok: true });
});

// 记录"老师教我"（点击帮助按钮时调用；判分时记为有帮助完成），同时下发提示语
// 三级提示（2026-10-02，永不卡死硬规则）：
// - level=1（默认）：指方向的现有 help 文本；
// - level=2（仅练习阶段）：同屏材料原文的原句 help_line，要求答案指向该行；
// - level=3（仅练习阶段）：正确答案 + 讲解原因，孩子照写后记有帮助完成（走 saw_feedback 机制）；
// - 验证阶段 level 一律钳制为 1（只指方向），返回中注明 level 实际为 1。
// 复测闭环（2026-10-03）：待复测列表与解决
app.get('/api/retest/pending', auth.requireAuth, (req, res) => {
  // 每次查询时顺带回填历史，确保 h 上线前的"看答案过"记录可被读取
  retest.normalizeRetestQueueVersions();
  retest.backfillFromHistory();
  // 2026-10-14补画像：多次答错（2+次）但未进队列的也回填
  retest.backfillWrongToRetest();
  res.json({ ok: true, pending: retest.getPending() });
});
// 每日闯关状态（2026-10-14）：今日题数、是否已通关、连续闯关天数
app.get('/api/daily-retest/status', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    retest.normalizeRetestQueueVersions();
    // 2026-12-17：题数与面板/闯关轮次同源（今日剩余清单），不再用回填池选题数
    const items = getTodayMistakes().remaining;
    const today = shanghaiDay();
    // 今日是否已通关：checkins 有今天，且今天做过 daily-retest 的题
    const checked = db.prepare("SELECT 1 FROM checkins WHERE day=? AND kind='challenge'").get(today);
    let doneCount = 0;
    try {
      doneCount = db.prepare(`SELECT COUNT(DISTINCT item_id) AS c FROM attempts
        WHERE date(created_at, '+8 hours') = ? AND item_id IN (
          SELECT item_id FROM retest_queue WHERE status IN ('pending','resolved')
        )`).get(today).c || 0;
    } catch {}
    // 连续天数：从今天（或昨天）往前数 checkins 连续的天数
    let streak = 0;
    try {
      const days = db.prepare("SELECT day FROM checkins WHERE kind='challenge' ORDER BY day DESC").all().map(r => r.day);
      const set = new Set(days);
      let d = new Date(today + 'T12:00:00');
      if (!set.has(today)) d.setDate(d.getDate() - 1); // 今天没打卡，从昨天算
      while (true) {
        const ds = d.toISOString().slice(0, 10);
        if (set.has(ds)) { streak++; d.setDate(d.getDate() - 1); }
        else break;
      }
    } catch {}
    res.json({ ok: true, today, question_count: items.length,
      checked_in: !!checked, streak,
      has_questions: items.length > 0 });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
// 每日闯关通关（2026-10-14）：记打卡，返回连续天数（供前端庆祝）
app.post('/api/daily-retest/complete', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // 2026-10-17防线：当天没做过闯关题，拒绝写通关记录（防前端误调）
    const today = shanghaiDay();
    const ansCount = db.prepare(`
      SELECT COUNT(*) c FROM attempts
      WHERE date(created_at, '+8 hours') = ?
      AND session_id LIKE '%daily-retest%'
    `).get(today);
    if (!ansCount || ansCount.c === 0) {
      return res.json({ ok: false, error: 'no_answers_today' });
    }
    db.prepare("INSERT OR IGNORE INTO checkins(day, kind, created_at) VALUES(?, 'challenge', datetime('now'))").run(today);
    // 2026-10-14：记录每日闯关完成次数（供"闯关达人"称号）
    try {
      const cur = db.prepare("SELECT value FROM app_state WHERE key='daily_retest_count'").get();
      const n = cur ? (parseInt(cur.value, 10) || 0) + 1 : 1;
      db.prepare("INSERT OR REPLACE INTO app_state(key, value) VALUES('daily_retest_count', ?)").run(String(n));
    } catch {}
    const newTitles = checkTitles();
    // 重算连续天数
    const s = db.prepare('SELECT day FROM checkins ORDER BY day DESC').all().map(r => r.day);
    const set = new Set(s);
    let streak = 0;
    const d = new Date(shanghaiDay() + 'T12:00:00');
    while (true) {
      const ds = d.toISOString().slice(0, 10);
      if (set.has(ds)) { streak++; d.setDate(d.getDate() - 1); }
      else break;
    }
    // 2026-12-16：闯关一轮只有 8 道、门禁目标可为 10 道——回传门禁进度，
    // 前端没做够时不许庆祝“闯关成功”，要明说还差几道（今晚保障走查抓到）
    let gate = null;
    try { const dm = getDailyMistakeProgress(); gate = { done: dm.done, target: dm.target, ok: dm.ok }; } catch {}
    res.json({ ok: true, streak, newTitles, gate });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
// 专项巩固重新挑战（2026-10-14）：手动重置，开始新一轮（替代之前的自动重置）
// 2026-10-14 18:55修：彻底清空——逐题进度(progress表)也要删，否则从第13步续上
app.post('/api/consolidation/retry', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // 2026-11-01：支持每课巩固练（body.lesson_id），缺省仍为 u3-consolidate（兼容旧前端调用）
    const body = req.body || {};
    const target = body.lesson_id ? String(body.lesson_id) : 'u3-consolidate';
    if (target !== 'u3-consolidate' && !isConsolidateLesson(target)) {
      return res.json({ ok: false, error: 'bad_lesson' });
    }
    db.prepare("UPDATE lesson_state SET p1_done=0, p2_done=0, updated_at=datetime('now') WHERE lesson_id=?").run(target);
    db.prepare("DELETE FROM progress WHERE lesson_id=?").run(target);
    if (target === 'u3-consolidate') startConsolidationSession();
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
// 单元测验卷（2026-10-12）：广州新中考140分制
exams.setDb(db);
exams.initTable();
exams.initProgressTable();
exams.initSpeechTable();
exams.initWritingTable();
writing.initWritingTable(db); // 2026-11-21：整篇写作 writing_answers 表
// 月度限时模考（2026-11-21）：每月一套限时模拟卷，题型覆盖听说读写；
// 模考是测量，不计门禁、不消错题、不颁称号；成绩存库，主观题走已有管理端回填
mock.setDb(db);
mock.initTable();
app.post('/api/mock/start', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(mock.startMock());
});
app.post('/api/mock/submit', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { attempt_id, answers, elapsed_sec } = req.body || {};
  res.json(mock.submitMock(attempt_id, answers, elapsed_sec));
});
app.get('/api/mock/latest', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(mock.latestMock());
});
app.get('/api/exams', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, exams: exams.getExamList() });
});
app.get('/api/exam/:id', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const r = exams.getExam(req.params.id);
  if (!r.ok) return res.status(404).json(r);
  // 检查解锁：本单元5节课学完即可考
  // 2026-10-13 Elouise定：测验卷不再被每日复习门锁定（学完就能考），新课继续锁
  const m = req.params.id.match(/exam-u(\d)/);
  if (m && !exams.isUnitDone(parseInt(m[1]))) {
    return res.status(403).json({ ok: false, error: 'locked' });
  }
  res.json(r);
});
// 今日错题本口径（2026-11-24 首页清晰化：只算“今天这批”）
// target=早上冻结的目标；cleared=今早之前建队、今天销号的英语错题；
// remaining=今天到期的待复测英语错题（next_due<=今天，或 next_due 为空且今天之前建队）。
// 今晚新添的错题（今天建队）不算今天的，是明天的。
function mistakeLabel(itemId) {
  const m = /^(.+)-v\d+-s(\d+)$/i.exec(String(itemId || ''));
  if (!m) return String(itemId || '');
  return m[1] + ' 第 ' + m[2] + ' 题';
}
function getTodayMistakes() {
  try {
    const today = shanghaiToday();
    const dm = getDailyMistakeProgress();
    const clearedRows = db.prepare(`
      SELECT DISTINCT item_id FROM retest_queue
      WHERE status='resolved' AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'
      AND date(resolved_at, '+8 hours') = ?
      AND date(created_at, '+8 hours') < ?`).all(today, today);
    const remRows = db.prepare(`
      SELECT item_id FROM retest_queue
      WHERE status='pending' AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'
      AND ((next_due IS NOT NULL AND next_due <= ?) OR (next_due IS NULL AND date(created_at, '+8 hours') < ?))
      ORDER BY COALESCE(next_due, '9999-99-99'), id`).all(today, today);
    const cleared = clearedRows.length;
    let remaining = remRows.map(r => ({ item_id: r.item_id, label: mistakeLabel(r.item_id) }));
    // 2026-12-17：到期剩余为空但门禁未过、待复测池还有题（未到期/今日新入队）时，
    // 从池里取最早到期的补进今日清单——否则面板还剩 0、闯关空页、新课还锁着，
    // 又是死锁。补进清单后面板/闯关/门禁仍是同一个数。
    if (!remaining.length && !dm.ok && dm.pending > 0) {
      const need = Math.max(1, (dm.target || 0) - (dm.done || 0));
      const extra = db.prepare(`
        SELECT item_id FROM retest_queue
        WHERE status='pending' AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'
        ORDER BY COALESCE(next_due, '9999-99-99'), id LIMIT ?`).all(need);
      remaining = extra.map(r => ({ item_id: r.item_id, label: mistakeLabel(r.item_id) }));
    }
    const target = dm.target;
    return { target, cleared, remaining, done: remaining.length === 0 && cleared >= target };
  } catch { return { target: 0, cleared: 0, remaining: [], done: false }; }
}
// 每日待复习项（首页显示）
app.get('/api/daily-reviews', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, pending: getPendingReviews(), dailyMistakes: getDailyMistakeProgress(), todayMistakes: getTodayMistakes() });
});
// 一课的学习进度（2026-11-24 首页清晰化：新课行要写清从哪步续、做到哪步、还剩多少）
// total/answered 均按“步号”算（最大步号），不是可判题数——课里有讲课步，没有题号的不计入。
app.get('/api/lesson-progress', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const lid = String(req.query.lesson || '');
    const L = loadLesson(lid);
    if (!L) return res.status(404).json({ ok: false, error: 'no_lesson' });
    const stepNums = (L.lesson.steps || []).map(s => s.step || 0);
    const total = stepNums.length ? Math.max.apply(null, stepNums) : 0;
    const today = shanghaiToday();
    const rows = db.prepare('SELECT item_id, created_at FROM attempts WHERE item_id LIKE ? ORDER BY created_at').all(lid + '-v%-s%');
    let answered = 0, todaySteps = new Set(), todayMin = null;
    for (const r of rows) {
      const m = /-s(\d+)$/.exec(String(r.item_id || ''));
      if (!m) continue;
      const n = parseInt(m[1], 10);
      if (n > answered) answered = n;
      // created_at 是 UTC；上海日期用 +8 小时换算（与其它口径一致）
      const shDay = new Date(new Date(String(r.created_at || '').replace(' ', 'T') + 'Z').getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      if (shDay === today) { todaySteps.add(n); if (todayMin == null || n < todayMin) todayMin = n; }
    }
    const nextStep = answered >= total ? total + 1 : (answered + 1);
    // done 以 lesson_state 为准（课页自己调 /api/complete 上报；末步是纯讲课小结时，
    // 步号永远到不了 total，但课已学完——2026-11-24 u1r3 实证：第 50 步是小结，p2_done 已置 1）
    let done = answered >= total;
    try {
      const st = db.prepare('SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id=?').get(lid);
      if (st && st.p1_done === 1 && st.p2_done === 1) done = true;
    } catch {}
    res.json({ ok: true, lesson_id: lid, name: L.lesson.title || lid, total_steps: total,
      answered_step: answered, next_step: nextStep,
      today_steps: todaySteps.size, today_min_step: todayMin, done });
  } catch { res.json({ ok: false, error: 'db_error' }); }
});
// 今晚先练完成标记（2026-11-24：练习页全部题答对过一次即记“今天练完了”，只记完成、不发答案、不判分；首页据此打 ✅，22:00 核查也认）
app.post('/api/practice-done', (req, res) => {
  try {
    db.prepare('INSERT OR IGNORE INTO practice_done(day, done_at) VALUES(?, ?)').run(shanghaiToday(), new Date().toISOString());
    res.json({ ok: true, done: true });
  } catch { res.status(500).json({ ok: false, error: 'save_failed' }); }
});
app.get('/api/practice-done/today', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = db.prepare('SELECT day FROM practice_done WHERE day=?').get(shanghaiToday());
    res.json({ ok: true, done: !!r });
  } catch { res.json({ ok: true, done: false }); }
});
// 今晚先练逐题进度（2026-11-25：做完不显示/重开空白的修复；每道答对立刻记一题，打开先读当天进度恢复；
// 只记完成、不判分、不计门禁、不进错题本、不写 attempts 表；按上海日期分天，第二天是新的 5 道）
const PRACTICE_QIDS = ['s43-q1', 's43-q2', 's49-q1', 's36-q1', 's49-q2'];
function maybeMarkPracticeDone(day) {
  try {
    const n = db.prepare('SELECT COUNT(*) AS n FROM practice_progress WHERE day=?').get(day).n;
    if (n >= PRACTICE_QIDS.length) {
      const have = new Set(db.prepare('SELECT qid FROM practice_progress WHERE day=?').all(day).map(r => r.qid));
      if (PRACTICE_QIDS.every(q => have.has(q))) {
        db.prepare('INSERT OR IGNORE INTO practice_done(day, done_at) VALUES(?, ?)').run(day, new Date().toISOString());
        return true;
      }
    }
  } catch {}
  return false;
}
app.post('/api/practice-progress', (req, res) => {
  try {
    const qid = String((req.body && req.body.qid) || '').trim();
    if (!qid || qid.length > 64 || !/^[A-Za-z0-9-]+$/.test(qid)) return res.status(400).json({ ok: false, error: 'bad_qid' });
    const day = shanghaiToday();
    db.prepare(`INSERT INTO practice_progress(day, qid, correct, updated_at) VALUES(?, ?, 1, datetime('now'))
      ON CONFLICT(day, qid) DO UPDATE SET correct=1, updated_at=datetime('now')`).run(day, qid);
    const done = maybeMarkPracticeDone(day);
    res.json({ ok: true, done });
  } catch { res.status(500).json({ ok: false, error: 'save_failed' }); }
});
app.get('/api/practice-progress/today', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // 跨天续做（2026-12-15 走查发现：讲透 18 题昨晚对了 16 道，进度按天存，
    // 今晚打开只读今天会变空白让他重做）。页面带 ?ids=本页题号 时，返回这些题
    // 近 3 天内答对过的（题号带日期、不会串到别的练习）；不带 ids 保持旧口径只读今天。
    const ids = String(req.query.ids || '').split(',').map(s => s.trim())
      .filter(s => /^[A-Za-z0-9-]{1,64}$/.test(s)).slice(0, 60);
    if (ids.length) {
      const since = addDaysStr(shanghaiToday(), -3);
      const rows = db.prepare(
        'SELECT DISTINCT qid FROM practice_progress WHERE correct=1 AND day>=? AND qid IN (' +
        ids.map(() => '?').join(',') + ') ORDER BY qid'
      ).all(since, ...ids);
      return res.json({ ok: true, qids: rows.map(r => r.qid) });
    }
    const rows = db.prepare('SELECT qid FROM practice_progress WHERE day=? AND correct=1 ORDER BY qid').all(shanghaiToday());
    res.json({ ok: true, qids: rows.map(r => r.qid) });
  } catch { res.json({ ok: true, qids: [] }); }
});
// ---- B2 自设目标 + 个人最佳（2026-12-05）：每周日晚上首页出现“本周目标”卡片，孩子三选一亲手定下周目标；
// “我的最佳纪录”只跟自己过去比，不排名、不做排行榜、不搞连胜清零。目标选项与最佳纪录一律从 attempts 真实数据算。
// 周口径：周一到周日（上海日期）；week 键 = 周一 YYYY-MM-DD；attempts.created_at 是 UTC，上海日期用 +8 小时换算。
const WEEKLY_GOAL_KEYS = ['opens', 'writing', 'first_try'];
function mondayOfDay(dayStr) {
  const d = new Date(dayStr + 'T00:00:00Z');
  const off = (d.getUTCDay() + 6) % 7; // 周一为 0
  return new Date(d.getTime() - off * 86400000).toISOString().slice(0, 10);
}
function weekSunday(monday) { return addDaysStr(monday, 6); }
// 上周（已结束的那一周）：周日晚上取本周一到今天；周一到周六取上周一到上周日。
function lastWeekRange() {
  const today = shanghaiToday();
  let monday = mondayOfDay(today);
  if (new Date(today + 'T00:00:00Z').getUTCDay() !== 0) monday = addDaysStr(monday, -7);
  return { monday, sunday: weekSunday(monday) };
}
// 新课打开口径：某周内“真正开始”的英语正课（uNrM，如 u1r8；yw-/sx-/review/consolidate 不算新课）。
// 一节课算“打开”，要当周内至少 2 道不同题第一次做（只点开 1 道就走不算）；打开日 = 第 2 道不同题首次作答那天。
// （实证：2026-11-24 他点开 u8r4 只做 1 道就走，旧口径会把它算成“打开 1 节”，虚增。）
function newLessonsOpened(monday, sunday) {
  const rows = db.prepare(`
    SELECT i.lesson_id AS lesson_id, a.item_id AS item_id, MIN(date(a.created_at, '+8 hours')) AS first_day
    FROM attempts a JOIN items i ON i.item_id = a.item_id
    WHERE i.lesson_id GLOB 'u[0-9]r[0-9]*' AND i.lesson_id NOT LIKE '%-consolidate'
    GROUP BY i.lesson_id, a.item_id`).all();
  const byLesson = {};
  for (const r of rows) {
    (byLesson[r.lesson_id] = byLesson[r.lesson_id] || []).push(r.first_day);
  }
  const opened = [];
  for (const lid of Object.keys(byLesson)) {
    const days = byLesson[lid].sort();
    if (days.length >= 2 && days[1] >= monday && days[1] <= sunday) opened.push(lid);
  }
  return opened;
}
function countNewLessonsOpened(monday, sunday) { return newLessonsOpened(monday, sunday).length; }
// 新课首答口径：与夜画像一致——首答 = verdict 为 correct/wrong/typo 的作答（correct_retry/wrong_retry 是重答，不算首答），
// pasted=1（粘贴）不算；只计本周新开的课上的首答。样本 <5 道时 rate=null（不参与最佳纪录与达标判定）。
function newLessonFirstTry(monday, sunday) {
  const opened = newLessonsOpened(monday, sunday);
  if (!opened.length) return { rate: null, n: 0 };
  const ph = opened.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT a.verdict AS verdict FROM attempts a JOIN items i ON i.item_id = a.item_id
    WHERE date(a.created_at, '+8 hours') BETWEEN ? AND ?
      AND a.verdict IN ('correct', 'wrong', 'typo') AND a.pasted = 0
      AND i.lesson_id IN (${ph})`).all(monday, sunday, ...opened);
  const n = rows.length;
  if (n < 5) return { rate: null, n };
  const c = rows.filter(r => r.verdict === 'correct').length;
  return { rate: Math.round(c / n * 100), n };
}
// 写作不留白口径：当周 writing_answers 提交数（word_count >= 10 才算一次有效提交；提交页本身拦 <10 词）。
function countWriting(monday, sunday) {
  const r = db.prepare(`SELECT COUNT(*) AS n FROM writing_answers
    WHERE date(created_at, '+8 hours') BETWEEN ? AND ? AND word_count >= 10`).get(monday, sunday);
  return r ? r.n : 0;
}
// 目标选项：3 个固定种类，数字按上周真实数据算（上周 +1 的挑战值，有上下限，不让他定“这周 100%”或“做 1 题”）。
function buildGoalOptions() {
  const lw = lastWeekRange();
  const opensLast = countNewLessonsOpened(lw.monday, lw.sunday);
  const writingLast = countWriting(lw.monday, lw.sunday);
  const ft = newLessonFirstTry(lw.monday, lw.sunday);
  const opensTarget = Math.min(Math.max(opensLast + 1, 2), 4);
  const ftTarget = ft.rate == null ? 50 : Math.min(90, Math.max(40, Math.ceil((ft.rate + 10) / 5) * 5));
  return {
    last_week: { monday: lw.monday, sunday: lw.sunday, opens: opensLast, writing: writingLast,
      first_try_rate: ft.rate, first_try_n: ft.n },
    options: [
      { goal_key: 'opens', label: `这周打开 ${opensTarget} 节新课`, target: opensTarget, unit: '节',
        last_week_value: opensLast, hint: `上周打开了 ${opensLast} 节` },
      { goal_key: 'writing', label: '写 1 次作文不留白', target: 1, unit: '次',
        last_week_value: writingLast, hint: `上周写了 ${writingLast} 次` },
      { goal_key: 'first_try', label: `新课首答到 ${ftTarget}%`, target: ftTarget, unit: '%',
        last_week_value: ft.rate,
        hint: ft.rate == null ? '上周新课题太少，先从 50% 起' : `上周新课首答 ${ft.rate}%` },
    ],
  };
}
function goalLabel(key, target) {
  if (key === 'opens') return `这周打开 ${target} 节新课`;
  if (key === 'writing') return '写 1 次作文不留白';
  if (key === 'first_try') return `新课首答到 ${target}%`;
  return key;
}
// 核算某一周的目标：周还没过完返回 pending + 当前进度；周已结束则按真实数据判 met/missed 并落盘。
// first_try 样本 <5 道时无法判定，保持 pending（不算达标也不算落空，不参与连对计数）。
function evaluateWeekGoal(weekMonday) {
  const row = db.prepare('SELECT * FROM weekly_goals WHERE week=?').get(weekMonday);
  if (!row) return null;
  const sunday = weekSunday(weekMonday);
  const today = shanghaiToday();
  const end = today <= sunday ? today : sunday;
  let current = null;
  if (row.goal_key === 'opens') current = countNewLessonsOpened(weekMonday, end);
  else if (row.goal_key === 'writing') current = countWriting(weekMonday, end);
  else if (row.goal_key === 'first_try') current = newLessonFirstTry(weekMonday, end).rate;
  if (today <= sunday) return { week: row.week, goal_key: row.goal_key, target: row.target, label: goalLabel(row.goal_key, row.target), status: 'pending', current };
  if (row.goal_key === 'first_try' && current == null) return { week: row.week, goal_key: row.goal_key, target: row.target, label: goalLabel(row.goal_key, row.target), status: 'pending', current: null, note: 'too_few' };
  const met = current != null && current >= row.target;
  const status = met ? 'met' : 'missed';
  if (row.status !== status) {
    db.prepare("UPDATE weekly_goals SET status=?, updated_at=datetime('now') WHERE week=?").run(status, weekMonday);
  }
  return { week: row.week, goal_key: row.goal_key, target: row.target, label: goalLabel(row.goal_key, row.target), status, current };
}
// 个人最佳（实时算，不另建表）：新课首答最高纪录（历周 ≥5 道首答的周里取最高）+ 连续达标周数
// （从最近一个已结束的周往回数，连续 met 才累计；没定目标、没达标、无法判定都会断掉）。
function computePB() {
  const today = shanghaiToday();
  const lastEnded = addDaysStr(mondayOfDay(today), -7); // 最近一个已结束周的周一
  let best = null, streak = 0, weeksWithGoals = 0;
  try { weeksWithGoals = db.prepare('SELECT COUNT(*) AS n FROM weekly_goals').get().n; } catch {}
  // 最佳纪录：历周（最多回溯 104 周）≥5 道首答的周里取最高，与目标无关。
  // 顺带把每个已结束周的目标状态核算落盘（evaluateWeekGoal 只在被读到时才写，趁这趟全补上）。
  let mon = lastEnded;
  for (let i = 0; i < 104; i++) {
    const ft = newLessonFirstTry(mon, weekSunday(mon));
    if (ft.rate != null && (best == null || ft.rate > best.rate)) best = { rate: ft.rate, week: mon, n: ft.n };
    evaluateWeekGoal(mon);
    mon = addDaysStr(mon, -7);
  }
  // 连续达标：从最近一个已结束的周往回数，连续 met 才累计；没定目标、没达标、无法判定都会断掉。
  mon = lastEnded;
  for (let i = 0; i < 104; i++) {
    const ev = evaluateWeekGoal(mon);
    if (ev && ev.status === 'met') { streak++; mon = addDaysStr(mon, -7); continue; }
    break;
  }
  return { best_first_try: best, streak_weeks: streak, weeks_with_goals: weeksWithGoals };
}
// 孩子端：读本周目标卡片（周日晚上 show_card=true；平时只返回本周已定目标与选项，不展示）。
// week：周日晚上 = 下周一（卡片定的就是下周目标）；周一到周六 = 本周一。
app.get('/api/weekly-goal', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const today = shanghaiToday();
    const isSunday = new Date(today + 'T00:00:00Z').getUTCDay() === 0;
    const shNow = new Date(Date.now() + 8 * 3600 * 1000);
    const showCard = isSunday && shNow.getUTCHours() >= 18;
    const week = isSunday ? addDaysStr(mondayOfDay(today), 7) : mondayOfDay(today);
    const { options, last_week } = buildGoalOptions();
    const row = db.prepare('SELECT * FROM weekly_goals WHERE week=?').get(week);
    const chosen = row ? evaluateWeekGoal(week) : null;
    res.json({ ok: true, week, show_card: showCard, is_sunday: isSunday, options, last_week, chosen });
  } catch (e) { console.error('[weekly-goal]', e.message); res.json({ ok: false, error: 'db_error' }); }
});
// 孩子端：定下周目标（三选一；本周已开始，定的是下周一那周；同周内可改，落盘时覆盖）。
app.post('/api/weekly-goal', (req, res) => {
  try {
    const goalKey = String((req.body && req.body.goal_key) || '').trim();
    if (!WEEKLY_GOAL_KEYS.includes(goalKey)) return res.status(400).json({ ok: false, error: 'bad_goal_key' });
    const week = addDaysStr(mondayOfDay(shanghaiToday()), 7);
    const { options } = buildGoalOptions();
    const opt = options.find(o => o.goal_key === goalKey);
    if (!opt) return res.status(400).json({ ok: false, error: 'bad_goal_key' });
    db.prepare(`INSERT INTO weekly_goals(week, goal_key, target, status, created_at, updated_at)
      VALUES(?, ?, ?, 'pending', datetime('now'), datetime('now'))
      ON CONFLICT(week) DO UPDATE SET goal_key=excluded.goal_key, target=excluded.target,
        status='pending', updated_at=datetime('now')`).run(week, goalKey, opt.target);
    res.json({ ok: true, week, goal_key: goalKey, target: opt.target, label: opt.label, status: 'pending' });
  } catch (e) { console.error('[weekly-goal-post]', e.message); res.status(500).json({ ok: false, error: 'save_failed' }); }
});
// 孩子端：个人最佳纪录（新课首答最高纪录 + 连续达标周数，只跟自己比）。
app.get('/api/pb', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ ok: true, ...computePB() }); }
  catch (e) { console.error('[pb]', e.message); res.json({ ok: false, error: 'db_error' }); }
});
// 本周学习记录（2026-11-24：首页给孩子看每天学了多少、学了什么；不含首答正确率）
// 分钟口径与夜画像一致：相邻作答间隔 >30 分钟算一段，分钟=各段跨度向下取整之和（不含故事）。
// 只记英语（与画像口径一致；语文/数学的记录在各自的地图里）。
// “学了什么”只列正课作答（错题本复测会话不列，由 mistakes_cleared 概括）。
app.get('/api/study-history', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    let days = parseInt(String(req.query.days || '7'), 10);
    if (!Number.isFinite(days) || days < 1) days = 7;
    if (days > 14) days = 14;
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    // 学完那天：lesson_state 已完，且 updated_at（最后一次调 /api/complete 的时间）落在那天
    // （不用“最后一次作答”——错题复测会把旧课的最后作答拖到后面几天，11-20 曾因此误标 9 课；
    // 2026-11-24 u1r3 实证：课页 21:37:55 自己调 /api/complete 报了 part 2 完成，第 50 步只是讲课小结）
    const finMap = {};
    try {
      db.prepare(`
        SELECT lesson_id, date(updated_at, '+8 hours') AS d FROM lesson_state
        WHERE p1_done=1 AND p2_done=1
        AND lesson_id NOT LIKE 'yw-%' AND lesson_id NOT LIKE 'sx%'`).all().forEach(r => { if (r && r.lesson_id && r.d) finMap[r.lesson_id] = r.d; });
    } catch {}
    const out = [];
    let weekMinutes = 0, weekAttempts = 0;
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() + 8 * 3600 * 1000 - i * 86400 * 1000).toISOString().slice(0, 10);
      const rows = db.prepare(`
        SELECT a.item_id, a.created_at, a.session_id, i.lesson_id FROM attempts a
        LEFT JOIN items i ON i.item_id = a.item_id
        WHERE date(a.created_at, '+8 hours') = ?
        AND a.item_id NOT LIKE 'yw-%' AND a.item_id NOT LIKE 'sx%'
        ORDER BY a.created_at`).all(d);
      let minutes = 0;
      if (rows.length) {
        const times = rows.map(r => new Date(String(r.created_at || '').replace(' ', 'T') + 'Z').getTime());
        let segStart = times[0], prev = times[0];
        for (let k = 1; k < times.length; k++) {
          if (times[k] - prev > 30 * 60 * 1000) { minutes += Math.floor((prev - segStart) / 60000); segStart = times[k]; }
          prev = times[k];
        }
        minutes += Math.floor((prev - segStart) / 60000);
      }
      const byLesson = {};
      for (const r of rows) {
        const sid = String(r.session_id || '');
        // 复测/快练会话不列入“学了什么”——快练是复习旧题（只练不记），错题复测由 mistakes_cleared 概括
        const isRetest = sid.indexOf('daily-retest-') === 0 || sid.indexOf('retry-') === 0 || sid.indexOf('batch-retry-') === 0 || sid.indexOf('quick-drill') >= 0;
        const lid = r.lesson_id || lessonOf(r.item_id);
        if (!lid) continue;
        const m = /-s(\d+)$/.exec(String(r.item_id || ''));
        const n = m ? parseInt(m[1], 10) : null;
        if (!byLesson[lid]) byLesson[lid] = { steps: new Set(), min: null, max: null, hasLesson: false };
        if (!isRetest) byLesson[lid].hasLesson = true;
        if (n != null) { byLesson[lid].steps.add(n); if (byLesson[lid].min == null || n < byLesson[lid].min) byLesson[lid].min = n; if (byLesson[lid].max == null || n > byLesson[lid].max) byLesson[lid].max = n; }
      }
      const lessons = [];
      for (const lid of Object.keys(byLesson)) {
        const b = byLesson[lid];
        if (!b.hasLesson) continue; // 当天只碰过错题复测的旧课不列，由 mistakes_cleared 概括
        const L = loadLesson(lid);
        const name = (L && L.lesson.title) ? L.lesson.title : lid;
        lessons.push({ id: lid, name, range: (b.min != null && b.max != null) ? (b.min === b.max ? '第 ' + b.min + ' 步' : '第 ' + b.min + '–' + b.max + ' 步') : '', steps_done: b.steps.size });
      }
      const finished = Object.keys(finMap).filter(lid => finMap[lid] === d).map(lid => {
        const L = loadLesson(lid);
        return { id: lid, name: (L && L.lesson.title) ? L.lesson.title : lid };
      });
      const mc = db.prepare("SELECT COUNT(DISTINCT item_id) c FROM retest_queue WHERE status='resolved' AND date(resolved_at, '+8 hours') = ? AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'").get(d);
      const wd = weekdays[new Date(d + 'T12:00:00+08:00').getDay()]; // 正午上海时间=UTC同日凌晨，getDay 才不差一天（2026-12-12 修：原午夜写法星期全错位一天）
      out.push({ day: d, weekday: wd, minutes, attempts: rows.length, lessons, mistakes_cleared: mc ? mc.c : 0, finished });
      weekMinutes += minutes; weekAttempts += rows.length;
    }
    res.json({ ok: true, days: out, week_minutes: weekMinutes, week_attempts: weekAttempts });
  } catch { res.json({ ok: false, error: 'db_error' }); }
});
app.post('/api/exam/submit', auth.requireAuth, (req, res) => {
  // 2026-10-12改：服务端判分，不再信任前端传来的score
  const { exam_id, answers } = req.body || {};
  if (!exam_id) return res.status(400).json({ ok: false, error: 'no_exam_id' });
  const finalAnswers = Object.assign({}, answers || {});
  // 2026-10-22：课程式卷子（exam-u2）交卷时以服务端逐题存档为准合并，防止前端状态丢失漏题；其他卷无存档、行为不变
  if (exams.isCourseStyle(String(exam_id))) {
    const saved = exams.getProgressAnswers(String(exam_id));
    Object.keys(saved).forEach(k => { finalAnswers[k] = saved[k]; });
  }
  const g = exams.gradeExam(String(exam_id), finalAnswers);
  if (!g.ok) return res.status(400).json({ ok: false, error: g.error });
  const ok = exams.saveScore(String(exam_id), g.score, g.detail, finalAnswers);
  if (ok && exams.isCourseStyle(String(exam_id))) exams.clearProgress(String(exam_id));
  // 2026-10-23：主观题若在交卷前已被批改（录音先批、或重交），落库后立刻回填，响应以存档成绩为准；
  // 无批改时回填重算结果与 gradeExam 完全一致，applied=false，响应不变。
  let outScore = g.score, outDetail = g.detail, outPending = g.pending;
  if (ok) {
    const ap = exams.applySubjectiveGrades(String(exam_id));
    if (ap && ap.applied) {
      const latest = exams.getLatestScore(String(exam_id));
      if (latest && latest.ok) {
        outScore = latest.score;
        outDetail = latest.detail;
        outPending = latest.detail.filter(d => d.status === 'pending')
          .map(d => ({ qid: d.qid, type: d.type, max: d.max, num: d.num }));
      }
    }
  }
  if (ok) checkCarryOverDone(); // 2026-12-06：周考卷一交就打勾（内部已兜底，不抛错）
  res.json({ ok, score: outScore, total_objective: g.total_objective, pending: outPending, detail: outDetail });
});
// 课程式逐题作答（2026-10-22，仅 exam-u2）：答完一题立即判分并存档，支撑立即反馈与中途续答
app.post('/api/exam/answer', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { exam_id, qid, given, elapsed } = req.body || {};
  if (!exam_id || !qid) return res.status(400).json({ ok: false, error: 'bad_request' });
  if (!exams.isCourseStyle(String(exam_id))) return res.status(400).json({ ok: false, error: 'not_course_style' });
  const m = String(exam_id).match(/exam-u(\d)/);
  if (m && !exams.isUnitDone(parseInt(m[1]))) return res.status(403).json({ ok: false, error: 'locked' });
  const r = exams.saveAnswer(String(exam_id), String(qid), given, elapsed);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});
// 课程式进度读取（续答用）
app.get('/api/exam/progress/:id', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const r = exams.getProgress(req.params.id);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});

// 口语录音留存（2026-10-23）：录音本体以 BLOB 存库，跟着数据库一起被备份链带走。
// 学生录完一段就立刻上传存好，服务器确认后前端才标"已录音"；同题重录覆盖并清空旧批改。
app.post('/api/exam/speech', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const b = req.body || {};
  const exam_id = String(b.exam_id || ''), qid = String(b.qid || '');
  let b64 = String(b.audio_b64 || '');
  const di = b64.indexOf('base64,');
  if (di >= 0) b64 = b64.slice(di + 7); // 兼容 data URL 前缀（前端一般已剥掉）
  if (!exam_id || !qid || !b64) return res.status(400).json({ ok: false, error: 'bad_request' });
  if (b64.length > 4 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'too_large' });
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return res.status(400).json({ ok: false, error: 'empty_audio' });
  const dur = Number(b.duration_sec);
  const r = exams.saveSpeech(exam_id, qid, String(b.mime || '').slice(0, 128) || null, buf, isFinite(dur) && dur > 0 ? dur : null);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});
// 管理：口语录音列表（不含录音本体，未批改排前面）。鉴权照 /api/admin/feedback：备份 token。
app.get('/api/admin/speech', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  const r = exams.listSpeech();
  if (!r.ok) return res.status(500).json(r);
  res.json(r);
});
// 管理：试听一段录音（按存档 mime 返回 BLOB 本体）
app.get('/api/admin/speech/:id/audio', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  const r = exams.getSpeechAudio(req.params.id);
  if (!r.ok) return res.status(404).json(r);
  res.set('Content-Type', r.mime);
  res.send(Buffer.from(r.audio));
});
// 管理：给一段录音写批改分数与评语（分期批改的落点；给分后经 applySubjectiveGrades 回填卷面总分）
app.post('/api/admin/speech/grade', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const b = req.body || {};
  const r = exams.gradeSpeech(b.id, b.score, b.note);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});
// 管理：待批改作文列表（各卷最新成绩行里的 writing 题，带作文全文，未批排前）。鉴权同 speech：备份 token。
app.get('/api/admin/writing/pending', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  const r = exams.listWritingPending();
  if (!r.ok) return res.status(500).json(r);
  res.json(r);
});
// 管理：给一篇作文写批改分数与评语（分期批改的落点；给分后回填卷面总分，不开页面录分入口）
app.post('/api/admin/writing/grade', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const b = req.body || {};
  const r = exams.gradeWriting(String(b.exam_id || ''), String(b.qid || ''), b.score, b.note);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});
// 真正的错题本（2026-10-12）：返回每道错题的原题、孩子答案、正确答案
app.get('/api/mistakes', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // 取最近答错的题（含看答案过、粘贴等）
    // 2026-10-13修：items表没有question_json列，改用prompt/answer列
    // 2026-10-15 Elouise：去重，同一题（忽略版本号）只留最后一次答错
    // 2026-10-15修：按 logicalItemId 去重（v1/v2 算同一题），SQL 取500条再 JS 去重
    // 2026-10-20修：items表没有 knowledge_point 列（之前 i.knowledge_point 导致整端点抛错、错题本一直显示空），改从 retest_queue 取
    // 2026-10-20 Elouise：做错过的永久保留不消失，每条带 status（pending 待复测 / resolved 已掌握），pending 在前
    // 2026-10-20 Elouise 学科分离：错题本只显示英语题，排除 yw-（语文）/sx（数学）
    const rows = db.prepare(`
      SELECT a.item_id, a.answer_given, a.verdict, a.created_at, a.detail_json,
             i.prompt, i.answer, i.lesson_id,
             (SELECT q.knowledge_point FROM retest_queue q WHERE q.item_id=a.item_id ORDER BY q.id DESC LIMIT 1) as knowledge_point,
             (SELECT COUNT(*) FROM attempts a2 WHERE a2.item_id=a.item_id AND a2.correct=0) as wrong_count
      FROM attempts a
      LEFT JOIN items i ON a.item_id = i.item_id
      WHERE a.correct = 0
      AND a.item_id NOT LIKE 'yw-%' AND a.item_id NOT LIKE 'sx%'
      ORDER BY a.created_at DESC
      LIMIT 500
    `).all();
    // 按 logicalItemId 去重，只保留每题最新的一条
    const seen = new Set();
    const deduped = [];
    for (const r of rows) {
      const key = logicalItemId(r.item_id);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(r);
    }
    const mistakes = deduped.map(r => {
      let detail = null;
      try { detail = JSON.parse(r.detail_json || '{}'); } catch {}
      // 提取正确答案
      let correctAnswer = '';
      if (r.answer) correctAnswer = String(r.answer);
      else if (detail && detail.expected) correctAnswer = String(detail.expected);
      // 提取题干
      let question = '';
      if (r.prompt) question = String(r.prompt);
      return {
        item_id: r.item_id,
        lesson_id: r.lesson_id || '',
        question: question.slice(0, 200),
        given: String(r.answer_given || '').slice(0, 200),
        correct: correctAnswer.slice(0, 200),
        verdict: r.verdict,
        created_at: r.created_at,
        knowledge_point: r.knowledge_point || '',
        wrong_count: r.wrong_count || 1,
      };
    });
    // 2026-10-20 Elouise：保留不消失。做错过的都在 mistakes 里，每条带 status：
    //   pending=待复测（含未进复测队列的错题），resolved=已攻克（重做答对进队列 resolved 且无 pending）
    // 2026-10-20 Elouise：保留不消失。做错过的都在 mistakes 里，每条带 status：
    //   pending=待复测（含未进复测队列的错题），resolved=已攻克（重做答对进队列 resolved 且无 pending）
    // 2026-12-01修：status 按逻辑题号判（v1/v2 算同一题）。旧代码按原始 item_id 查，
    //   升版后 pending 的是新版行、resolved 的是旧版行，同一题会同时显示“已攻克”又“还剩 1 道”。
    let resolvedList = [];
    try {
      // 全量读复测队列（只英语），在 JS 里按逻辑题号归一化
      const qRows = db.prepare(
        "SELECT item_id, status, resolved_at FROM retest_queue WHERE item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'"
      ).all();
      const pendingLogical = new Set();
      const resolvedAtByLogical = new Map();
      for (const r of qRows) {
        const key = logicalItemId(r.item_id);
        if (r.status === 'pending') pendingLogical.add(key);
        else if (r.status === 'resolved') {
          const prev = resolvedAtByLogical.get(key) || '';
          if ((r.resolved_at || '') > prev) resolvedAtByLogical.set(key, r.resolved_at || '');
        }
      }
      // 任一版本有 pending 即 pending；没有任何版本 pending 且有 resolved 才算攻克；其余默认 pending
      const fullyResolvedIds = new Set(
        [...resolvedAtByLogical.keys()].filter(k => !pendingLogical.has(k))
      );
      for (const m of mistakes) {
        const key = logicalItemId(m.item_id);
        m.status = fullyResolvedIds.has(key) ? 'resolved' : 'pending';
        if (m.status === 'resolved') m.resolved_at = resolvedAtByLogical.get(key) || '';
      }
      // 只有 pending 行、没有答错记录的逻辑题也要进错题本（升版后新版行常是这种），否则搜不到
      const seenLogical = new Set(mistakes.map(m => logicalItemId(m.item_id)));
      const pendRows = db.prepare(`
        SELECT q.item_id, q.created_at, q.knowledge_point, i.prompt, i.answer, i.lesson_id
        FROM retest_queue q LEFT JOIN items i ON q.item_id=i.item_id
        WHERE q.status='pending'
        AND q.item_id NOT LIKE 'yw-%' AND q.item_id NOT LIKE 'sx%'
        ORDER BY q.created_at DESC
      `).all();
      for (const r of pendRows) {
        const key = logicalItemId(r.item_id);
        if (seenLogical.has(key)) continue;
        if (!r.prompt && !r.answer) continue;
        seenLogical.add(key);
        mistakes.push({
          item_id: r.item_id,
          lesson_id: r.lesson_id || '',
          question: String(r.prompt || '').slice(0, 200),
          given: '',
          correct: String(r.answer || '').slice(0, 200),
          verdict: '',
          created_at: r.created_at,
          knowledge_point: r.knowledge_point || '',
          wrong_count: 0,
          status: 'pending',
        });
      }
      // pending 在前，resolved 在后；组内保持最近答错优先
      mistakes.sort((a, b) => (a.status === b.status ? 0 : a.status === 'pending' ? -1 : 1));
      // 已攻克列表：有 resolved 且无 pending 的（按逻辑题号判），按 resolved_at 倒序，取最近20
      const rRows = db.prepare(`
        SELECT q.item_id, MAX(q.resolved_at) as resolved_at, i.prompt, i.answer, q.knowledge_point
        FROM retest_queue q LEFT JOIN items i ON q.item_id=i.item_id
        WHERE q.status='resolved'
        AND q.item_id NOT LIKE 'yw-%' AND q.item_id NOT LIKE 'sx%'
        GROUP BY q.item_id
        ORDER BY resolved_at DESC LIMIT 60
      `).all();
      const seenResolved = new Set();
      for (const r of rRows) {
        const key = logicalItemId(r.item_id);
        if (pendingLogical.has(key)) continue;
        if (seenResolved.has(key)) continue;
        seenResolved.add(key);
        resolvedList.push({
          item_id: r.item_id,
          question: String(r.prompt || '').slice(0, 200),
          correct: String(r.answer || '').slice(0, 200),
          resolved_at: r.resolved_at,
          knowledge_point: r.knowledge_point || '',
        });
        if (resolvedList.length >= 20) break;
      }
    } catch {}
    res.json({ ok: true, mistakes, resolved: resolvedList });
  } catch (e) {
    console.error('[mistakes]', e.message);
    res.json({ ok: false, mistakes: [], resolved: [] });
  }
});
app.post('/api/retest/resolve', auth.requireAuth, (req, res) => {
  const { item_id, knowledge_point } = req.body || {};
  if (!item_id) return res.status(400).json({ ok: false, error: 'no_item_id' });
  // 2026-11-18：粘贴答对不消错题——只认最近一次作答是手打答对。
  // 前端在单题/批量重做与每日闯关里答对就调本接口，不加这道关，粘贴会绕过 attempts.js 的
  // independent=1 判定直接清掉 pending（今晚 s12/s16 就是这么被粘贴清掉的）。
  // 帮助按 2026-10-18 口径：L1/L2 提示后答对也可以消，只拦粘贴；
  // 2026-11-20 求助梯子规则 3：L3 给过答案（本会话 help_events level=3），照着答案
  // 做对不算会，不消错题。复测会话是新 sid，旧课的 L3 不影响复测独立做对。
  // copied（看答案抄）也不消，与 attempts.js 一致（copied 是重新入队，不是清掉）。
  try {
    const last = db.prepare(
      "SELECT verdict, correct, pasted, session_id FROM attempts WHERE item_id=? ORDER BY id DESC LIMIT 1"
    ).get(String(item_id));
    const okVerdict = last && ['correct', 'correct_retry', 'typo', 'chinese'].includes(last.verdict);
    if (!last || !okVerdict || last.correct !== 1 || last.pasted === 1) {
      return res.json({ ok: false, error: 'not_independently_correct' });
    }
    const l3 = db.prepare(
      'SELECT COUNT(*) AS c FROM help_events WHERE item_id=? AND session_id=? AND level>=3'
    ).get(String(item_id), String(last.session_id || '')).c;
    if (l3 > 0) return res.json({ ok: false, error: 'answer_was_given' });
  } catch { return res.json({ ok: false, error: 'check_failed' }); }
  const ok = retest.resolveRetest(String(item_id), String(knowledge_point || 'general'));
  res.json({ ok: true, resolved: ok });
});

// ---- 知识点地图 + 练完自评（2026-11-18，DeepTutor 借鉴）----
// GET /api/map：只读，状态现算（口径见 server/map.js）；不写数据。
app.get('/api/map', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(map.getMapData(db)); }
  catch (e) { res.status(500).json({ ok: false, error: 'map_failed' }); }
});
// ---- 睡前故事（2026-11-20）：只听故事，不做题、不判分、不进门禁、不颁称号 ----
// POST /api/story-listen：播放心跳（每 30 秒）+ 暂停/播完上报，同一 session 只更新一行。
// GET /api/bedtime/today：今日收听汇总（只读 story_listens，不读 attempts）。
app.post('/api/story-listen', auth.requireAuth, (req, res) => {
  try { res.json(bedtime.recordListen(db, req.body || {})); }
  catch (e) { res.status(400).json({ ok: false, error: 'bad_listen' }); }
});
app.get('/api/bedtime/today', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(bedtime.todaySummary(db)); }
  catch (e) { res.status(500).json({ ok: false, error: 'bedtime_failed' }); }
});
// ---- 整篇写作训练（2026-11-21）：五步流程，只练、不判分、不计门禁、不消错题、不颁称号 ----
// 学生侧：取话题 / 交初稿 / 交改写 / 查自己的作文（含批改结果）。管理侧：待批列表 / 判分（备份 token）。
app.get('/api/writing/topics', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(writing.getTopics()); }
  catch (e) { res.status(500).json({ ok: false, error: 'writing_topics_failed' }); }
});
app.post('/api/writing/submit', auth.requireAuth, (req, res) => {
  try {
    const r = writing.submitEssay(db, req.body || {});
    if (r && r.ok !== false) { try { checkCarryOverDone(); } catch (e) {} } // 2026-12-06：作文一交就打勾
    res.json(r);
  }
  catch (e) { res.status(400).json({ ok: false, error: e.message || 'bad_essay' }); }
});
app.post('/api/writing/rewrite', auth.requireAuth, (req, res) => {
  try { res.json(writing.rewriteEssay(db, req.body || {})); }
  catch (e) { res.status(400).json({ ok: false, error: e.message || 'bad_rewrite' }); }
});
app.get('/api/writing/my', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(writing.getMyEssays(db, req.query || {})); }
  catch (e) { res.status(400).json({ ok: false, error: e.message || 'bad_session' }); }
});
app.get('/api/admin/writing-essays/pending', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try { res.json(writing.listPending(db)); }
  catch (e) { res.status(500).json({ ok: false, error: 'writing_pending_failed' }); }
});
app.post('/api/admin/writing-essays/grade', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try { res.json(writing.gradeEssay(db, req.body || {})); }
  catch (e) {
    if (e.message === 'score_out_of_range') return res.status(400).json({ ok: false, error: 'score_out_of_range', max: e.max });
    res.status(400).json({ ok: false, error: e.message || 'bad_grade' });
  }
});
// ---- 听说模拟（2026-11-21）：朗读/信息获取/转述三部分，录音 BLOB 存库等 Muse 判；只练，不碰 attempts/错题本/称号 ----
speaking.register(app, db);
// 上海日 +N 天（YYYY-MM-DD），只做日期加法，不依赖服务器时区
function addDays(dayStr, n) {
  const parts = String(dayStr || '').split('-').map(Number);
  const t = new Date(Date.UTC(parts[0] || 1970, (parts[1] || 1) - 1, (parts[2] || 1) + n));
  const p = x => String(x).padStart(2, '0');
  return t.getUTCFullYear() + '-' + p(t.getUTCMonth() + 1) + '-' + p(t.getUTCDate());
}
// POST /api/recall-rate：复测/变式答对后一键自评。rating 1=一下就想起来了，
// 2=想了一会儿，3=差点忘了。只记自评 + 写下次复测日期 next_due：
// 1→NULL（按原 1/3/7 计划，不覆盖老师排的时间）；2→今天+2 天；3→明天。
// 门禁 pending 计数不读 next_due（见部署清单），所以这里只写日期、不改门禁。
// 粘贴答对不调本接口（前端只在非粘贴答对时出自评）；copied 出口也不出自评。
app.post('/api/recall-rate', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const b = req.body || {};
  const itemId = String(b.item_id || '').slice(0, 128);
  const source = String(b.source || '');
  const rating = Number(b.rating);
  if (!itemId || (source !== 'retest' && source !== 'practice') || ![1, 2, 3].includes(rating)) {
    return res.status(400).json({ ok: false, error: 'bad_request' });
  }
  const today = shanghaiDay();
  let nextDue = null, nextLabel = '按原计划';
  // next_label 只给时间词（明天/后天/按原计划），前端再拼“再练这道”；别在这里带“再练”，会叠词。
  if (rating === 3) { nextDue = addDays(today, 1); nextLabel = '明天'; }
  else if (rating === 2) { nextDue = addDays(today, 2); nextLabel = '后天'; }
  try {
    db.prepare('INSERT INTO recall_rating(item_id, source, rating) VALUES(?,?,?)').run(itemId, source, rating);
    // 1 也写 NULL：清掉之前自评留下的 next_due，回到老师的原计划。
    // 不限 status='pending'：复测答对会先 resolve 掉这行（旧行为），自评点在它之后；
    // 不限状态，next_due 才能留在行上，老师下次重排（UPDATE 回 pending）时它还在。
    const r = db.prepare('UPDATE retest_queue SET recall_rating=?, next_due=? WHERE item_id=?').run(rating, nextDue, itemId);
    res.json({ ok: true, next_due: nextDue, next_label: nextLabel, queue_updated: r.changes > 0 });
  } catch (e) { res.status(500).json({ ok: false, error: 'rate_failed' }); }
});

// ---- 摸底诊断 API（2026-10-03 P2）----
const diagnostic = require('./diagnostic');

// 获取诊断内容（不含答案）
app.get('/api/diagnostic', auth.requireAuth, (req, res) => {
  const form = String(req.query.form || 'A').toUpperCase();
  const section = parseInt(req.query.section || '1', 10);
  if (!['A','B'].includes(form) || ![1,2,3].includes(section))
    return res.status(400).json({ ok: false, error: 'bad_form_section' });
  const D = diagnostic.loadDiagnostic(form, section);
  const session = diagnostic.getSession(db, form, section);
  res.json({
    ok: true, session_id: session.id, form, section,
    title: D.title, desc: D.desc,
    steps: D.steps.map(diagnostic.publicDiagStep),
  });
});

// 提交诊断答案：永远只回"收到"，不透露对错
app.post('/api/diagnostic/answer', auth.requireAuth, (req, res) => {
  const { session_id, step, answer, gave_up } = req.body || {};
  if (!session_id || step == null) return res.status(400).json({ ok: false, error: 'no_session_step' });
  const sess = db.prepare('SELECT * FROM diagnostic_sessions WHERE id=?').get(session_id);
  if (!sess) return res.status(404).json({ ok: false, error: 'no_session' });
  const D = diagnostic.loadDiagnostic(sess.form, sess.section);
  const st = D.steps.find(x => x.step === Number(step));
  if (!st) return res.status(404).json({ ok: false, error: 'no_step' });

  let verdict;
  if (gave_up) {
    verdict = 'gave_up';
  } else if (req.body.not_tested) {
    // 朗读容错：麦克风不可用，标"没测到"
    verdict = 'not_tested';
  } else if (st.kind === 'mcq') {
    verdict = String(answer).toUpperCase() === st.answer ? 'correct' : 'wrong';
  } else if (st.kind === 'short') {
    const g = gradeShort(String(answer || ''), { expects: st.expects });
    verdict = g.verdict === 'correct' ? 'correct' : 'wrong';
  } else {
    verdict = 'correct'; // teach/read_aloud 不判分
  }
  db.prepare(
    'INSERT INTO diagnostic_answers(session_id, step, knowledge_point, category, verdict) VALUES(?,?,?,?,?)'
  ).run(session_id, Number(step), st.knowledge_point || null, st.category || null, verdict);

  // 自适应：该知识点连错3次 → 停止该维度
  const stopDim = (st.knowledge_point && verdict !== 'correct')
    ? diagnostic.recordAnswer(db, session_id, st, verdict) : false;

  // 诊断的固定回复：不透露对错
  res.json({ ok: true, message: '收到，下一题。', stop_dimension: stopDim });
});

// 诊断段完成：标记 completed，下次学习自动安排下一段
app.post('/api/diagnostic/complete', auth.requireAuth, (req, res) => {
  const { session_id } = req.body || {};
  if (!session_id) return res.status(400).json({ ok: false, error: 'no_session_id' });
  const r = db.prepare("UPDATE diagnostic_sessions SET status='completed', completed_at=datetime('now') WHERE id=?")
    .run(session_id);
  // 兜底：session 不存在（数据库被清空过），按 form/section 直接标记完成
  if (r.changes === 0) {
    const { form, section } = req.body || {};
    if (form && section) {
      db.prepare(`INSERT OR IGNORE INTO diagnostic_sessions(id, form, section, status, completed_at)
        VALUES(?, ?, ?, 'completed', datetime('now'))`)
        .run(session_id, String(form).toUpperCase(), Number(section));
      db.prepare(`UPDATE diagnostic_sessions SET status='completed', completed_at=datetime('now')
        WHERE form=? AND section=?`)
        .run(String(form).toUpperCase(), Number(section));
    }
  }
  res.json({ ok: true });
});

// 诊断状态：各段完成情况
app.get('/api/diagnostic/status', auth.requireAuth, (req, res) => {
  const rows = db.prepare(
    'SELECT form, section, status FROM diagnostic_sessions ORDER BY form, section'
  ).all();
  res.json({ ok: true, sessions: rows });
});

// 生词本（2026-10-08）：localStorage 为主，服务端尽力同步（Render 免费版重启可能丢数据）
app.post('/api/vocab/add', auth.requireAuth, (req, res) => {
  const { word, zh, ph, sent } = req.body || {};
  const w = String(word || '').toLowerCase().trim();
  if (!w) return res.json({ ok: false });
  const s = String(sent || '').slice(0, 500);
  db.prepare(`INSERT OR IGNORE INTO vocab_words(word, zh, ph, sent) VALUES(?,?,?,?)`)
    .run(w, String(zh || ''), String(ph || ''), s);
  if (s) db.prepare(`UPDATE vocab_words SET sent=? WHERE word=? AND (sent IS NULL OR sent='')`).run(s, w);
  res.json({ ok: true });
});
app.post('/api/vocab/del', auth.requireAuth, (req, res) => {
  const w = String((req.body || {}).word || '').toLowerCase().trim();
  if (w) db.prepare('DELETE FROM vocab_words WHERE word=?').run(w);
  res.json({ ok: true });
});
// 2026-10-16：单词学习掌握数同步（供称号 word_50/150/250/350 用）
app.post('/api/word-sync', auth.requireAuth, (req, res) => {
  const count = parseInt((req.body || {}).masteredCount, 10) || 0;
  try {
    const cur = db.prepare("SELECT value FROM app_state WHERE key='word_mastered_count'").get();
    const curN = cur ? (parseInt(cur.value, 10) || 0) : 0;
    if (count > curN) {
      db.prepare("INSERT OR REPLACE INTO app_state(key, value) VALUES('word_mastered_count', ?)").run(String(count));
    }
    checkTitles();
    res.json({ ok: true, count: Math.max(count, curN) });
  } catch (e) { res.json({ ok: false }); }
});
app.get('/api/vocab/list', auth.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT word, zh, ph, sent FROM vocab_words ORDER BY added_at DESC').all();
  res.json({ ok: true, words: rows });
});

// 单词掌握度（2026-10-17）：5级制，0陌生/1眼熟/2会认/3会拼/4掌握
app.get('/api/words/mastery', auth.requireAuth, (req, res) => {
  try {
    const rows = db.prepare('SELECT word, level, correct_n, wrong_n, last_at FROM word_mastery').all();
    const map = {};
    for (const r of rows) map[r.word] = r;
    res.json({ ok: true, mastery: map });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// 更新单词掌握度：correct=1答对+1级，0答错-1级（0-4钳制）
// 按来源封顶（2026-10-23晚修，学生实测卡片狂点"认识"可刷满）：
// 卡片自报/听音辨义本质是"认"，最高升到2会认；中英测试最高3会拼；只有拼写答对能到4掌握。
// 没带 source 的老调用默认按 card 封顶2（最严防刷）。封顶只限制上升、绝不压低已有等级；答错照旧-1不受封顶影响。
const MASTERY_CAPS = { card: 2, listen: 2, test: 3, spell: 4 };
app.post('/api/words/mastery', auth.requireAuth, (req, res) => {
  try {
    const { word, correct, source } = req.body || {};
    if (!word) return res.json({ ok: false, error: 'no_word' });
    const cur = db.prepare('SELECT level, correct_n, wrong_n FROM word_mastery WHERE word=?').get(word);
    let level = cur ? cur.level : 0;
    let cn = cur ? cur.correct_n : 0;
    let wn = cur ? cur.wrong_n : 0;
    if (correct) {
      const cap = MASTERY_CAPS[String(source || 'card')] != null ? MASTERY_CAPS[String(source || 'card')] : 2;
      level = Math.min(4, Math.min(level + 1, Math.max(cap, level)));
      cn++;
    }
    else { level = Math.max(0, level - 1); wn++; }
    db.prepare(`INSERT INTO word_mastery(word, level, correct_n, wrong_n, last_at, updated_at)
      VALUES(?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(word) DO UPDATE SET level=excluded.level, correct_n=excluded.correct_n,
      wrong_n=excluded.wrong_n, last_at=excluded.last_at, updated_at=excluded.updated_at`).run(word, level, cn, wn);
    res.json({ ok: true, word, level });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// 每日复习队列（2026-10-17）：昨天错的 + 1-3级超过2天没复习的，最多20个
app.get('/api/words/review', auth.requireAuth, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT word, level, wrong_n, last_at FROM word_mastery
      WHERE level BETWEEN 1 AND 3
      AND (last_at IS NULL OR date(last_at, '+8 hours') < date('now', '+8 hours', '-2 days'))
      ORDER BY wrong_n DESC, last_at ASC LIMIT 20
    `).all();
    res.json({ ok: true, review: rows });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// 诊断报告：知识点状态 + 家长一页报告
app.get('/api/diagnostic/report', auth.requireAuth, (req, res) => {
  const { form } = req.query;
  const f = String(form || 'A').toUpperCase();
  const sessions = db.prepare(
    "SELECT id, section FROM diagnostic_sessions WHERE form=? AND status='active' ORDER BY section"
  ).all(f);
  const allStatus = [];
  for (const s of sessions) {
    const st = diagnostic.calcStatus(db, s.id);
    // 写入 diagnostic_results（供家长报告和后续课程用）
    for (const r of st) {
      db.prepare(`INSERT INTO diagnostic_results(session_id, knowledge_point, category, status, correct, total)
                  VALUES(?,?,?,?,?,?)`).run(s.id, r.knowledge_point, r.category, r.status, r.correct, r.total);
      // 同步到 knowledge_mastery（驱动后续课程）
      // 总指挥2026-10-03：摸底最多标到"学过"，不能直接标"会了"/"牢固"（可能蒙对）。
      // "会了"必须在课程里换材料独立答对才算。
      let mStatus;
      if (r.status === '不稳' || r.status === '会了') mStatus = '学过';
      else if (r.status === '不会') mStatus = '没学';
      else continue; // 没测到：不写入
      db.prepare(`INSERT INTO knowledge_mastery(knowledge_point, status) VALUES(?,?)
                  ON CONFLICT(knowledge_point) DO UPDATE SET status=excluded.status, updated_at=datetime('now')`)
        .run(r.knowledge_point, mStatus);
    }
    allStatus.push({ section: s.section, results: st });
  }
  res.json({ ok: true, form: f, sections: allStatus });
});

// 2026-11-20 求助梯子规则 3：L3 给了答案，这题不算过——强制进错题本待复测，
// 与 copied（看答案抄）同口径：记“看答案过”弱点、入 pending 队列（去重：已有 pending 不重复）。
// 变式说明：代码库里没有通用真变式机制（retest_queue.variant_item_id 是空占位、
// 唯一手写变式是练习页 6 个专项的题面在练习页里），故全题型走规则 3 的兜底：
// 强制待复测，独立复测过了才销号；L3 后照着答案做对不消错题（见 /api/retest/resolve 守门）。
// 快练除外（只练不记，与 attempts.js 的 copied 口径一致）。
function enqueueSeenAnswer(itemId, sid) {
  try {
    if (String(sid || '').includes('quick-drill')) return;
    db.prepare('INSERT INTO weakness_events(item_id, session_id, tag) VALUES(?,?,?)')
      .run(itemId, sid, '看答案过');
    const ex = db.prepare("SELECT id FROM retest_queue WHERE item_id=? AND status='pending'").get(itemId);
    if (!ex) {
      let kp = 'general';
      try { kp = retest.classifyKnowledgePoint(itemId); } catch {}
      db.prepare(`INSERT INTO retest_queue(item_id, knowledge_point, status, source_session)
        VALUES(?,?, 'pending', ?)`).run(itemId, kp, sid);
    }
  } catch {}
}

app.post('/api/help', auth.requireAuth, (req, res) => {
  const { item_id, session_id } = req.body || {};
  if (!item_id) return res.status(400).json({ ok: false, error: 'no_item_id' });
  const lid = lessonOf(item_id);
  const L = lid ? loadLesson(lid) : null;
  const step = L ? L.stepsByItem[String(item_id)] : null;
  // 2026-11-01 Elouise 定：多次点“老师教我”要升级提示（L1→L2→L3），验证阶段同样升级；
  // 求助记 help_events，答对记有帮助完成、不计独立完成，错题进错题本复测。
  // 2026-11-20 求助梯子（Elouise 定，按真人老师的办法）：提示是试出来的，不是点出来的。
  // 服务端守门（与前端同规则，防绕过）：本次求助前，本会话里作答数必须 ≥ 已给提示数 + 1。
  // L1：作答 ≥1（先自己试一次）；L2：作答 ≥2（L1 后再试一次）；L3：作答 ≥3（L2 后再试一次）。
  // 带着做（guided）记的 level=1 ping 在连错 2 次后才发、自动二级提示在连错 2 次后触发，
  // 作答数都已够，不受影响。
  let level = Math.min(Math.max(parseInt((req.body || {}).level, 10) || 1, 1), 3);
  try {
    const sid = String(session_id || '');
    const attN = db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE item_id=? AND session_id=?').get(String(item_id), sid).c;
    const helpN = db.prepare('SELECT COUNT(*) AS c FROM help_events WHERE item_id=? AND session_id=?').get(String(item_id), sid).c;
    if (attN < helpN + 1) {
      return res.status(400).json({ ok: false, error: attN === 0 ? 'try_first' : 'retry_first' });
    }
  } catch { return res.status(500).json({ ok: false, error: 'gate_check_failed' }); }
  const stuckNote = String((req.body || {}).stuck_note || '').slice(0, 100);
  db.prepare('INSERT INTO help_events(item_id, session_id, level, stuck_note) VALUES(?,?,?,?)')
    .run(String(item_id), String(session_id || ''), level, stuckNote || null);
  if (level === 2 && step && step.help_line) {
    return res.json({ ok: true, level: 2, help_line: step.help_line });
  }
  if (level === 3 && step) {
    if (step.kind === 'mcq') {
      const idx = 'ABCD'.indexOf(String(step.answer || '').toUpperCase());
      const opt = (idx >= 0 && step.options) ? step.options[idx] : '';
      if (step.answer && opt) {
        enqueueSeenAnswer(String(item_id), String(session_id || ''));
        return res.json({ ok: true, level: 3, answer: `正确答案是${String(step.answer).toUpperCase()}：${opt}`, explain: step.explain || '' });
      }
    } else if (step.kind === 'short') {
      if (step.answer_text) {
        enqueueSeenAnswer(String(item_id), String(session_id || ''));
        return res.json({ ok: true, level: 3, answer: step.answer_text, explain: step.explain || '' });
      }
    }
  }
  // level=1，或 2/3 无对应内容时回退到 1
  // 2026-11-02 “记住、换个方法教”（Elouise 定）：30 分钟前给过提示或看过答案（以前讲过），
  // 且这道题配了第二种讲法 help_alt，就发第二种讲法，不再重复第一种；没配则照旧。
  // 只在平时不回 method 字段，响应形状不变。
  let helpText = step ? step.help : '';
  let method = null;
  if (step && step.help_alt) {
    try {
      const CUT = "datetime('now','-30 minutes')";
      const taught = db.prepare(
        `SELECT 1 AS x FROM help_events WHERE item_id=? AND created_at <= ${CUT} LIMIT 1`
      ).get(String(item_id))
        || db.prepare(
          `SELECT 1 AS x FROM attempts WHERE item_id=? AND verdict='copied' AND created_at <= ${CUT} LIMIT 1`
        ).get(String(item_id));
      if (taught) { helpText = step.help_alt; method = 'alt'; }
    } catch {}
  }
  const out = { ok: true, level: 1, help: helpText };
  if (method) out.method = method;
  res.json(out);
});

// POST /api/reveal-answer：先看答案三道关 Gate 2（2026-11-21，Elouise 定，按真人老师的办法）。
// 点“先看答案”之前，先写一句自己的想法（蒙一个、写半句都行），不写不给看；
// 猜对了直接算答对，不用看答案；猜错了才给答案，答案是反馈不是施舍。
// 看到答案的瞬间即按 L3 同等待遇进错题本（Gate 3：enqueueSeenAnswer 在这里调，
// 而不是只在抄写提交时——光看不抄也留了记录，不会白看）。
// 答案文本只在这里返回；/api/attempt 的 show_answer 只发 { eligible: true }，不再带答案。
app.post('/api/reveal-answer', auth.requireAuth, (req, res) => {
  const b = req.body || {};
  const itemId = String(b.item_id || '');
  const sid = String(b.session_id || '');
  if (!itemId) return res.status(400).json({ ok: false, error: 'no_item_id' });
  const lid = lessonOf(itemId);
  const L = lid ? loadLesson(lid) : null;
  const step = L ? L.stepsByItem[itemId] : null;
  if (!step) return res.status(404).json({ ok: false, error: 'no_item' });
  // Gate 1：本会话里先有过一次自己的作答（蒙也行）
  const attN = db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE item_id=? AND session_id=?')
    .get(itemId, sid).c;
  if (attN < 1) return res.status(400).json({ ok: false, error: 'try_first' });
  // Gate 2：猜测必填（去空白后至少 1 字，上限 200 字）
  const guess = String(b.guess == null ? '' : b.guess).trim().slice(0, 200);
  if (!guess) return res.status(400).json({ ok: false, error: 'empty_guess' });
  // 先判猜测对不对（只判，不记作答）：蒙对了直接算答对，不用看答案
  const item = db.prepare('SELECT * FROM items WHERE item_id=?').get(itemId);
  const g = gradeGuess(step, item, guess);
  db.prepare('INSERT INTO answer_guesses(item_id, session_id, guess) VALUES(?,?,?)')
    .run(itemId, sid, guess);
  if (g.correct) {
    // 猜对了：按一次正常作答记（独立/有帮助按老规则算），前端按答对分支继续
    const r = attempts.submitAttempt({ item_id: itemId, answer: g.answerToRecord,
      session_id: sid, saw_feedback: 0, elapsed_ms: Number(b.elapsed_ms) || 0,
      copied: 0, predicted: null, pasted: 0 });
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    r.feedback = feedbackFor(step, r.verdict, g.answerToRecord, r.detail);
    r.guessed_correct = true;
    return res.json(r);
  }
  // 猜错了：给答案。看到答案就算“看答案过”，与 L3 同等待遇进错题本待复测
  enqueueSeenAnswer(itemId, sid);
  const sa = showAnswerOf(step);
  res.json({ ok: true, answer: sa.answer, reason: sa.reason });
});


// 故事选择持久化（2026-10-02 总指挥补充条款）：剧情里的学生选择（如点播哪首歌），
// 供后续课程用 {{choice:key|默认文本}} 回调。选择不记作答、不判分、不写 attempts。
app.post('/api/choice', auth.requireAuth, (req, res) => {
  const body = req.body || {};
  const lid = String(body.lesson || '');
  if (!validLesson(lid)) return badLesson(res);
  const key = String(body.key == null ? '' : body.key).trim();
  const value = String(body.value == null ? '' : body.value);
  if (!key) return res.status(400).json({ ok: false, error: 'bad_key' });
  if (!value.trim()) return res.status(400).json({ ok: false, error: 'bad_value' });
  if (value.length > 200) return res.status(400).json({ ok: false, error: 'value_too_long' });
  db.prepare(`INSERT INTO story_choices(lesson_id, choice_key, value, updated_at)
    VALUES(?,?,?,datetime('now'))
    ON CONFLICT(lesson_id, choice_key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`)
    .run(lid, key, value);
  res.json({ ok: true });
});

// 取该课全部故事选择（剧情回调用）
app.get('/api/choices', auth.requireAuth, (req, res) => {
  const lid = String(req.query.lesson || '');
  if (!validLesson(lid)) return badLesson(res);
  const choices = {};
  for (const r of db.prepare('SELECT choice_key, value FROM story_choices WHERE lesson_id=?').all(lid)) {
    choices[r.choice_key] = r.value;
  }
  res.json({ ok: true, lesson: lid, choices });
});

// ---------- 真人老师式纠错：反馈接地（2026-10-02） ----------
// 根因：旧版 feedbackFor 把 common_errors 全部拼接显示，忽略了每条自带的 when 条件
// （如"答 Friday"才显示），导致反馈提到孩子没写的内容。
function escReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 收集 expects 全部值词（小写）：answers/olds/cn/cn_old
function expectValues(step) {
  const vals = [];
  for (const e of (step.expects || [])) {
    for (const k of ['answers', 'olds', 'cn', 'cn_old']) {
      for (const v of (e[k] || [])) {
        const s = String(v).trim().toLowerCase();
        if (s && vals.indexOf(s) < 0) vals.push(s);
      }
    }
  }
  return vals;
}

// token 是否出现在作答里：英文数字串用词边界在 normalize 后文本匹配，否则原文包含
function textHit(tokLow, givenLow, givenNorm) {
  if (/^[a-z0-9 ]+$/.test(tokLow)) {
    return new RegExp('\\b' + escReg(tokLow) + '\\b').test(givenNorm);
  }
  return givenLow.indexOf(tokLow) >= 0;
}

// 维度状态表（供 when 条件做"针对实际作答"的判断）
function dimStatusList(step, detail) {
  const items = ((detail && detail.items) || []);
  return (step.expects || []).map(e => {
    const it = items.find(x => x.id === e.id);
    return { id: e.id, label: dimLabel(step, e.id), status: it ? it.status : 'missing' };
  });
}
// X（如"时间"）对应哪些维度：用 dim_help 的中文标签匹配
function matchDims(dims, X) {
  const nx = grade.normalize(String(X || ''));
  if (!nx) return [];
  return dims.filter(d => {
    const nl = grade.normalize(String(d.label || ''));
    if (!nl) return false;
    return nl === nx || nl.indexOf(nx) >= 0 || nx.indexOf(nl) >= 0;
  });
}

// "方向写反"是否成立：她写了只在 olds 出现的方向词（answers 里没有该方向词）
// 混合步骤（答案里涨跌方向都有）退回旧逻辑：写中 olds 短语即视为方向问题
const DIR_WORD_RE = /^(up|down|rise|fall|increase|decrease|涨|跌|增加|减少|上升|下降|提高|降低)$/;
function dirWordsOf(s) {
  return String(s || '').toLowerCase().split(/[^a-z\u4e00-\u9fff]+/).filter(t => DIR_WORD_RE.test(t));
}
function wrongDirection(step, given) {
  const oldDirs = new Set(), ansDirs = new Set(), oldsP = [];
  for (const e of (step.expects || [])) {
    for (const v of (e.olds || [])) { const s = String(v).toLowerCase(); oldsP.push(s); dirWordsOf(s).forEach(t => oldDirs.add(t)); }
    for (const v of (e.answers || [])) { dirWordsOf(String(v).toLowerCase()).forEach(t => ansDirs.add(t)); }
  }
  const givenLow = String(given || '').toLowerCase();
  const givenNorm = grade.normalize(given);
  for (const wd of dirWordsOf(givenLow)) {
    if (oldDirs.has(wd) && !ansDirs.has(wd)) return true;
  }
  const ambiguous = oldDirs.size > 0 && [...oldDirs].every(d => ansDirs.has(d));
  if (ambiguous) return oldsP.some(v => v && textHit(v, givenLow, givenNorm));
  return false;
}

// when 条件是否成立（只针对她实际写的内容）
// "写了|答|写成 X"→X 必须在作答中出现；"只写了 X"→X（能识别为值词的）必须出现，含"中文"则要求作答含中文；
// "漏项/漏写了一项"→有维度 missing 才成立；"混入旧信息/新旧一起写"→有维度 contradiction（写了旧值）才成立；
// "X写错/X不对/X对不上"→X 对应的维度没对（写错或没写）才成立，对不上维度时退回 true；
// "漏了X"→X 对应的维度都没写才成立；
// "没X"类（没写/没用/没谢/缺少/缺/没）→先看维度：X 对应维度写了（ok/typo）则不成立，
//   都没写则成立，写了但写错则不成立（该走"写错"）；对不上维度时走原来的文字逻辑；
// 其他 when（如"方向写反"）→ true，走下一步接地检查
function whenAllows(when, say, given, vals, step, detail) {
  const w = String(when || '').trim();
  const givenLow = String(given || '').toLowerCase();
  const givenNorm = grade.normalize(given);
  const dims = dimStatusList(step, detail);
  const dimed = (X) => matchDims(dims, X);
  if (w === '漏项' || w === '漏写了一项') {
    return dims.some(d => d.status === 'missing');
  }
  if (w === '混入旧信息' || w === '新旧一起写') {
    return dims.some(d => d.status === 'contradiction');
  }
  if (w === '方向写反') {
    return wrongDirection(step, given);
  }
  let m = /^(.+?)(?:写错|不对|对不上)$/.exec(w);
  if (m) {
    const ds = dimed(m[1]);
    if (ds.length) return ds.some(d => d.status !== 'ok');
    return true;
  }
  m = /^(?:漏了|漏)(.+)$/.exec(w);
  if (m) {
    const rest0 = m[1].trim();
    const ds = dimed(rest0);
    if (ds.length) return ds.every(d => d.status === 'missing');
    // 2026-10-24 修（反馈 id=21）：对不上维度标签时，看作答里有没有 X——
    // 写了就是没漏，"漏了 X"不成立；没写才是真漏了。之前默认 return true 会
    // 在孩子明明写了 X（只是别的维度错了）时硬说"你漏了 X"。
    const rest = rest0.toLowerCase();
    const toks = rest.split(/[，,、\s]+/).filter(Boolean);
    if (toks.length && toks.every(t => textHit(t, givenLow, givenNorm))) return false;
    return true;
  }
  m = /^(写了|答|写成)\s*(.+)$/.exec(w);
  if (m) {
    const rest = m[2].trim().toLowerCase();
    if (textHit(rest, givenLow, givenNorm)) return true;
    const toks = rest.split(/[，,、\s]+/).filter(Boolean);
    return toks.length > 0 && toks.every(t => textHit(t, givenLow, givenNorm));
  }
  if (/^只写了/.test(w)) {
    const rest = w.replace(/^只写了/, '');
    if (/中文/.test(rest)) return /[\u4e00-\u9fff]/.test(String(given || ''));
    const toks = rest.split(/[，,、\s]+/).filter(Boolean)
      .map(t => t.toLowerCase())
      .filter(t => vals.some(v => v === t || v.indexOf(t) >= 0));
    // "只写了X"断言没写全：X 对不上值词时（如"只写了一句/一项"），看维度——有 missing 才成立
    if (!toks.length) return dims.some(d => d.status === 'missing');
    return toks.every(t => textHit(t, givenLow, givenNorm));
  }
  m = /^(?:没写|没用|没谢|缺少|缺|没)\s*(.+)$/.exec(w);
  if (m) {
    // 先看维度（最准）：X 对应哪个 dim_help 标签
    const rest0 = m[1].replace(/^(写|用|谢)\s*/, '').trim();
    const ds = dimed(rest0);
    if (ds.length) {
      if (ds.some(d => d.status === 'ok' || d.status === 'typo')) return false; // 写了 → "没X"不成立
      if (ds.every(d => d.status === 'missing')) return true; // 真没写 → 成立
      return false; // 写了但写错 → "没X"不成立（该走"写错"）
    }
    // 对不上维度标签，走原来的文字逻辑
    // say 里提到的值词若全在她作答中出现→"没X"不成立（如"没谢来信"但她写了 thank）
    const sayLow = String(say || '').toLowerCase();
    const sayNorm = grade.normalize(say || '');
    const sayVals = vals.filter(v => textHit(v, sayLow, sayNorm));
    if (sayVals.length && sayVals.every(v => textHit(v, givenLow, givenNorm))) return false;
    // X 本身在作答中出现→"没X"不成立（先去掉"写/用/谢"这类动词）
    const rest = rest0.toLowerCase();
    const toks = rest.split(/[，,、\s]+/).filter(Boolean);
    if (toks.length && toks.every(t => textHit(t, givenLow, givenNorm))) return false;
    return true;
  }
  return true;
}

function dimLabel(step, id) {
  const dh = (step && step.dim_help) || {};
  // 2026-10-24 修：没有 dim_help 时用 expects 的中文标签兜底，不直接露英文 id（如 time）
  const e = (step && step.expects || []).find(x => x.id === id);
  const cn0 = e && Array.isArray(e.cn) && e.cn[0];
  return (dh[id] && dh[id].label) || cn0 || id;
}

// 只保留"针对她实际写的内容"的 common_errors：
// 先过 whenAllows；再检查 say 中提到的值词——若提到了值词，但没有一个出现在她作答里、
// 也没有一个落在本次 failed 维度的值词集合里→过滤；没提到任何值词→保留（纯方向指引）
function groundedSays(step, given, detail) {
  const givenLow = String(given || '').toLowerCase();
  const givenNorm = grade.normalize(given);
  const vals = expectValues(step);
  const failedVals = {};
  for (const it of ((detail && detail.items) || [])) {
    if (it.status !== 'missing' && it.status !== 'contradiction') continue;
    const e = (step.expects || []).find(x => x.id === it.id);
    if (!e) continue;
    for (const k of ['answers', 'olds', 'cn', 'cn_old']) {
      for (const v of (e[k] || [])) failedVals[String(v).trim().toLowerCase()] = 1;
    }
  }
  const answerVals = {};
  vals.forEach(v => { if (textHit(v, givenLow, givenNorm)) answerVals[v] = 1; });
  const out = [];
  for (const e of (step.common_errors || [])) {
    if (!whenAllows(e.when, e.say, given, vals, step, detail)) continue;
    const sayLow = String(e.say || '').toLowerCase();
    const sayNorm = grade.normalize(e.say || '');
    const sayVals = vals.filter(v => textHit(v, sayLow, sayNorm));
    if (sayVals.length && !sayVals.some(v => failedVals[v] || answerVals[v])) continue;
    if (e.say && !out.includes(e.say)) out.push(e.say);
  }
  return out;
}

// 部分对肯定：detail 里 status=ok 的维度，"X写对了，不用改。"
function okAffirm(step, detail) {
  const oks = ((detail && detail.items) || []).filter(i => i.status === 'ok');
  return oks.map(i => dimLabel(step, i.id) + '写对了，不用改。');
}

// 预判错法匹配：normalize(given) 与 predicted_errors[].wrong（normalize 后）相等或包含；
// 按 wrong 从长到短匹配，最具体的优先（避免短条目是长条目的前缀时误命中短的）
function matchPredicted(step, given) {
  const list = step && step.predicted_errors;
  if (!Array.isArray(list) || !list.length) return null;
  const ng = grade.normalize(given);
  if (!ng) return null;
  const sorted = list
    .filter(pe => pe && typeof pe.wrong === 'string')
    .map(pe => ({ pe, nw: grade.normalize(pe.wrong) }))
    .filter(x => x.nw)
    .sort((a, b) => b.nw.length - a.nw.length);
  for (const { pe, nw } of sorted) {
    if (ng === nw || ng.indexOf(nw) >= 0) return { wrong: pe.wrong, cause: pe.cause, say: pe.say };
  }
  return null;
}

// 猜测判分（2026-11-21 先看答案三道关 Gate 2：只判，不记作答）：
// mcq 接受字母或选项原文；short 走正常判分，correct/typo 算蒙对。
// 返回 { correct, answerToRecord }；蒙对时 answerToRecord 是要记的那次作答（mcq 记字母）。
function gradeGuess(step, item, guess) {
  const g = String(guess || '').trim();
  if (step.kind === 'mcq') {
    const letter = g.toUpperCase();
    if (letter === String(step.answer || '').toUpperCase()) return { correct: true, answerToRecord: letter };
    const idx = 'ABCD'.indexOf(String(step.answer || '').toUpperCase());
    const opt = (idx >= 0 && step.options) ? String(step.options[idx] || '').trim() : '';
    if (opt && g.toLowerCase() === opt.toLowerCase()) return { correct: true, answerToRecord: String(step.answer).toUpperCase() };
    return { correct: false, answerToRecord: null };
  }
  if (step.kind === 'short' && item) {
    const r = attempts.contentVerdict(item, g);
    if (r && (r.verdict === 'correct' || r.verdict === 'typo')) return { correct: true, answerToRecord: g };
  }
  return { correct: false, answerToRecord: null };
}


// 保底答案：mcq 取正确选项文本，short 取 answer_text；原因取 explain
function showAnswerOf(step) {
  if (!step) return { answer: '', reason: '' };
  let answer = '';
  if (step.kind === 'mcq') {
    const idx = 'ABCD'.indexOf(String(step.answer || '').toUpperCase());
    answer = (idx >= 0 && step.options && step.options[idx]) || '';
  } else {
    answer = step.answer_text || '';
  }
  return { answer, reason: step.explain || '' };
}

// 带着做触发：近5次内同一错误答案出现两次，或连续两次 wrong/wrong_retry
function guidedTrigger(itemId, sid) {
  let rows = [];
  try {
    rows = db.prepare(`SELECT answer_given, verdict FROM attempts
      WHERE item_id=? AND session_id=? ORDER BY rowid DESC LIMIT 5`).all(itemId, sid);
  } catch { return false; }
  const isW = v => v === 'wrong' || v === 'wrong_retry';
  if (rows.length >= 2 && isW(rows[0].verdict) && isW(rows[1].verdict)) return true;
  const seen = {};
  for (const r of rows) {
    if (!isW(r.verdict)) continue;
    const n = grade.normalize(r.answer_given);
    if (!n) continue;
    if (seen[n]) return true;
    seen[n] = 1;
  }
  return false;
}

// 带着做步骤：按 expects 顺序，只含本次判错的维度；highlight 取 help_line
function guidedSteps(step, detail) {
  const failed = ((detail && detail.items) || [])
    .filter(i => i.status === 'missing' || i.status === 'contradiction');
  return failed.map(i => {
    const dh = (step.dim_help && step.dim_help[i.id]) || {};
    return {
      dim: i.id,
      label: dh.label || i.id,
      ask: dh.ask || '这一项是什么？只写这一项。',
      highlight: step.help_line || '',
    };
  });
}

function revealOf(entry) {
  if (entry.answers && entry.answers[0]) return entry.answers[0];
  if (entry.type === 'time' && entry.hour != null) {
    return entry.hour + ':' + String(entry.minute || 0).padStart(2, '0');
  }
  if (entry.type === 'date' && entry.month != null) return entry.month + '/' + entry.day;
  return '';
}

// 带着做微步骤判分（不记作答、不判分）：单维度 gradeShort；同一 dim 第二次微答错直接给答案
const guidedMicroWrongs = new Map();
app.post('/api/guided-check', auth.requireAuth, (req, res) => {
  const body = req.body || {};
  const itemId = String(body.item_id || '');
  const sid = String(body.session_id || '');
  const dim = String(body.dim || '');
  const lid = lessonOf(itemId) || 'u2r1';
  if (!lessonOpen(lid)) return res.status(403).json({ ok: false, error: 'lesson_locked' });
  const L = loadLesson(lid);
  const step = L ? L.stepsByItem[itemId] : null;
  if (!step || step.kind !== 'short') return res.status(404).json({ ok: false, error: 'no_item' });
  const entry = (step.expects || []).find(e => e.id === dim);
  if (!entry) return res.status(400).json({ ok: false, error: 'bad_dim' });
  const g = grade.gradeShort(body.answer, { expects: [entry] });
  const label = dimLabel(step, dim);
  const key = itemId + '|' + sid + '|' + dim;
  if (g.verdict === 'correct' || g.verdict === 'typo' || g.verdict === 'chinese') {
    guidedMicroWrongs.delete(key);
    return res.json({ ok: true });
  }
  const n = (guidedMicroWrongs.get(key) || 0) + 1;
  guidedMicroWrongs.set(key, n);
  const hint = '「' + label + '」这一项还没写对，再对照材料想一想。';
  if (n >= 2) return res.json({ ok: false, hint, reveal: revealOf(entry) });
  return res.json({ ok: false, hint });
});

// 针对性反馈：判分时发现的具体冲突（中文时间上午/下午写反、星期写错），放最前面
function conflictFeedback(step, detail) {
  const out = [];
  for (const it of ((detail && detail.items) || [])) {
    if (it.status !== 'contradiction' || !it.conflict) continue;
    const e = (step.expects || []).find(x => x.id === it.id);
    const label = dimLabel(step, it.id);
    if (it.conflict.kind === 'meridiem') {
      const wantCn = (e && e.meridiem === 'am') ? '上午' : '晚上';
      out.push(`${label}写错了：你写的是${it.conflict.wrote}，通知里说的是${wantCn}。`);
    } else if (it.conflict.kind === 'weekday') {
      out.push(`${label}写错了，再对照通知看是星期几。`);
    }
  }
  return out;
}

// 挑出给学生看的反馈语（选择题：答对讲原因；答错给针对性提示；简答题：常见错误提示）
// 错维直说（2026-10-23）：上面几路反馈都没说中时，直接点名判分明细里真实没写对的维度。
// 只用 detail.items 的实际状态（missing=漏写、contradiction=写了旧值/反了、typo=拼写差一点），
// 严禁提及写对的维度；标签取 dim_help，其次 expects.cn，都没有就跳过该维度。最多 2 个。
function dimWrongLines(step, detail) {
  const items = ((detail && detail.items) || [])
    .filter(i => i.status === 'missing' || i.status === 'contradiction' || i.status === 'typo');
  const out = [];
  for (const it of items) {
    if (out.length >= 2) break;
    const e = (step.expects || []).find(x => x.id === it.id);
    if (!e) continue;
    const dh = (step.dim_help || {})[it.id] || {};
    const label = dh.label || (Array.isArray(e.cn) && e.cn[0]) || '';
    if (!label) continue;
    const want = it.want || (Array.isArray(e.answers) && e.answers[0]) || '';
    if (it.status === 'missing') out.push('「' + label + '」还没写' + (want ? '，这里应写 ' + want : '') + '。');
    else if (it.status === 'typo') out.push('「' + label + '」拼写差一点' + (want ? '，应写 ' + want : '') + '。');
    else out.push('「' + label + '」写得不对' + (want ? '，应写 ' + want : '') + '。');
  }
  return out;
}

function feedbackFor(step, verdict, given, detail) {
  if (!step) return '';
  // 2026-11-20 修：copied（看答案抄）须先于题型分支返回——之前只在 short 分支里处理，
  // 选择题 copied 会掉进 wrong_feedback 查表，回“再看一看通知。”（错反馈）。
  if (verdict === 'copied') return '好的，记为看答案过，不算你自己会——这道题进了错题本，独立复测过了才销号。';
  if (step.kind === 'mcq') {
    if (verdict === 'correct' || verdict === 'correct_retry') return step.explain || '';
    const fb = (step.wrong_feedback || {})[String(given || '').trim().toUpperCase()];
    return fb || '再看一看通知。';
  }
  // short
  if (verdict === 'correct' || verdict === 'correct_retry') return step.explain || '';
  if (verdict === 'typo' || verdict === 'chinese') return (detail && detail.note) || '';
  // wrong / wrong_retry：反馈只针对她实际写的内容
  // 顺序：判分冲突针对性反馈（最前面）→ 预判错法 say → 部分对肯定 → 接地后的 common_errors
  const parts = [];
  for (const c of conflictFeedback(step, detail)) parts.push(c);
  if (detail && detail.predicted && detail.predicted.say) parts.push(detail.predicted.say);
  const aff = okAffirm(step, detail);
  for (let i = 0; i < aff.length; i++) parts.push(aff[i]);
  const gs = groundedSays(step, given, detail);
  for (let i = 0; i < gs.length; i++) parts.push(gs[i]);
  // 2026-10-23：冲突/预判/接地反馈都没说中时补"错维直说"，不再只剩"再想一想"
  // （affirm 部分对肯定不算"说中"，只有它时也要补）
  const explanatory = parts.filter(x => x && aff.indexOf(x) < 0);
  if (!explanatory.length) {
    const dims = dimWrongLines(step, detail);
    for (let i = 0; i < dims.length; i++) parts.push(dims[i]);
  }
  const fb = parts.filter(Boolean).join('\n');
  return fb || ((detail && detail.note) || '再想一想。');
}

// 提交作答并判分（规则见 server/attempts.js），附带反馈语
app.post('/api/attempt', auth.requireAuth, (req, res) => {
  const body = req.body || {};
  const itemId = String(body.item_id || '');
  // 防重做：该部分已在服务端标记完成，直接拒绝（与浏览器数据无关）
  const lid = lessonOf(itemId) || 'u2r1';
  // 2026-10-16修：错题重做（单题/批量）豁免课程解锁检查——错题本是复习，不是新学；
  // 否则 u4r1 错题在课程未解锁时提交会被 403，客户端 renderHome 又重头开始，形成死循环卡死孩子。
  const isRetryEarly = body.is_retry === true || body.is_retry === 1 || body.is_retry === '1';
  // 二审三1：课没开放就拒绝作答（防直接调接口）；重做模式豁免
  if (!isRetryEarly && !lessonOpen(lid)) return res.status(403).json({ ok: false, error: 'lesson_locked' });
  const L = loadLesson(lid);
  const st = lessonState(lid);
  const step = L ? L.stepsByItem[itemId] : null;
  const phase = step ? (step.phase || 'practice') : 'practice';
  const sid = String(body.session_id || '');
  // 2026-10-15：错题重做（单题/批量）豁免防重做——用户从错题本主动发起，不算刷课
  // （isRetryEarly 已在 lessonOpen 检查前定义，这里复用）
  const isRetry = isRetryEarly;
  if (step && !isRetry) {
    // 第二部分开场复习放行（2026-10-02 规范第 7 条）：第二部分已开放时，复习池题目
    // 在当前（第二部分）会话里、尚未答对前，允许重答一次热身，不算"重做第一部分"。
    const reviewRedo = phase === 'practice'
      && review.isReviewPoolItem(lid, itemId)
      && review.p2OpenNow(lid)
      && db.prepare("SELECT COUNT(*) c FROM attempts WHERE item_id=? AND session_id=? AND correct=1")
        .get(itemId, sid).c === 0;
    // 练习课（review*）豁免防重做：练完一遍还能再练（2026-10-02 总任务书：练习模式可反复练）；
    // 每课巩固练（*-consolidate）同样豁免：可反复练（2026-11-01）；
    // 正课防重做保持不变。
    if (!isReviewLesson(lid) && !isConsolidateLesson(lid) && !reviewRedo && ((phase === 'practice' && st.p1_done === 1) || (phase !== 'practice' && st.p2_done === 1))) {
      return res.status(403).json({ ok: false, error: 'part_done' });
    }
  }
  // 预判错法匹配（short 判 wrong 后用；先算好，attempts.js 在判 wrong 时记入 detail_json）
  let predicted = null;
  if (step && step.kind === 'short') predicted = matchPredicted(step, body.answer);
  // 按需补种（2026-10-18）：draft 课（yw-/sx-）若 seed 未入库，作答时从文件补种题目——
  // 防 gdrive-restore 覆盖或 seed 未跑导致的 no_item
  try {
    const hasItem = db.prepare('SELECT 1 FROM items WHERE item_id=?').get(itemId);
    if (!hasItem) {
      const mm = /^(.+)-v\d+-s\d+$/.exec(itemId);
      if (mm) {
        const seedLid = mm[1];
        const st = (/^sx\d+$/.test(seedLid) || /^yw-/.test(seedLid)) ? 'draft' : 'pilot';
        seed.seedLesson(seedLid, null, st);
      }
    }
  } catch {}
  const r = attempts.submitAttempt({ item_id: body.item_id, answer: body.answer,
    session_id: body.session_id, saw_feedback: body.saw_feedback,
    elapsed_ms: body.elapsed_ms, copied: body.copied ? 1 : 0, predicted,
    pasted: body.pasted ? 1 : 0 });
  if (r.error === 'no_item') return res.status(404).json({ ok: false, error: 'no_item' });
  if (r.error === 'try_first') return res.status(400).json({ ok: false, error: 'try_first' });
  // B3 只做 1 题（2026-12-09）：tiny- 会话里已落盘的作答即计当日打卡。
  // 复用 checkins 表（kind='tiny'，与 manual/challenge 同表、(day,kind) 复合主键）；
  // streak 按天算，INSERT OR IGNORE 幂等；只走连胜口径，不另设奖励。
  // 放在 try_first 检查之后、retry_exhausted 之前：no_item/try_first 没落盘不算，
  // 其余已记录的作答（包括第 2 次答错被拦的）都算“做了一题”。
  if (String(body.session_id || '').startsWith('tiny-')) {
    try {
      const ins = db.prepare("INSERT OR IGNORE INTO checkins(day, kind, created_at) VALUES(?, 'tiny', datetime('now'))").run(shanghaiDay());
      if (ins.changes > 0) { try { checkTitles(); } catch (e2) {} }
    } catch (e) { console.error('[tiny] checkin', e.message); }
  }
  // h 版（2026-10-03）：验证阶段第 2 次答错 → 403 retry_exhausted + show_answer。
  // 先判分再拦：答对（correct_retry）照常放行，只有"又答错了"才给保底出口。
  if (step && phase !== 'practice' && !body.copied &&
      (r.verdict === 'wrong' || r.verdict === 'wrong_retry')) {
    const wrongs = db.prepare(
      `SELECT COUNT(*) c FROM attempts WHERE item_id=? AND session_id=? AND verdict IN ('wrong','wrong_retry')`
    ).get(itemId, sid).c;
    if (wrongs >= 2) {
      // 2026-11-21 先看答案三道关 Gate 2：只发“可以看答案”的资格，不发答案文本；
      // 答案文本要调 /api/reveal-answer、写了猜测才给。
      return res.status(403).json({ ok: false, error: 'retry_exhausted', show_answer: { eligible: true } });
    }
  }
  if (r.error === 'bad_kind') return res.status(400).json({ ok: false, error: 'bad_kind' });
  r.feedback = feedbackFor(step, r.verdict, body.answer, r.detail);
  // 真人老师式纠错（g 版）：带着做 + 保底出口
  if (step && (r.verdict === 'wrong' || r.verdict === 'wrong_retry')) {
    if (step.kind === 'short' && phase === 'practice' && guidedTrigger(itemId, sid)) {
      const gs = guidedSteps(step, r.detail);
      if (gs.length) r.guided = { steps: gs };
    }
    // 保底：练习阶段同一题第 3 次 wrong（mcq 无带着做，直接保底）
    const wrongs = db.prepare(
      `SELECT COUNT(*) c FROM attempts WHERE item_id=? AND session_id=? AND verdict IN ('wrong','wrong_retry')`
    ).get(itemId, sid).c;
    // 2026-11-21 先看答案三道关 Gate 2：同上，只发资格，不发答案文本。
    if (wrongs >= 3 && phase === 'practice') r.show_answer = { eligible: true };
  }
  // 用时过短的轻提醒：有阅读材料的题，首次作答几秒钟就交——只提醒，不扣分不批评
  const ms = Number(body.elapsed_ms);
  if (r.first_try && step && step.reading && Number.isFinite(ms) && ms < NUDGE_MS) {
    r.nudge = '再看一遍通知，确认一下。';
  }
  res.json(r);
});

// 首页：只输域名不再 404。已验证进"当前进行中的课"，未验证去访问码页。
// （2026-09-30 Elouise 二审三1：不能跳"最新一课"，要跳"当前进行中的课"——
//  第 1 课没做完（p2_done=0）就一直进第 1 课；第 1 课做完才开放第 2 课。）
// 之前（2026-09-29 现场修复）是跳最新一课，已按二审意见改掉。
// 2026-10-02 总任务书：正课全学完后首页落练习课（review*），"学完新课自动接着练"。
function orderedLessons() {
  try {
    const rows = db.prepare(
      "SELECT lesson_id FROM lessons WHERE status != 'draft'"
    ).all();
    if (rows.length) {
      const ids = rows.map(r => r.lesson_id);
      // 主线：u2r1-u8r5 按教学顺序（2026-10-10 修复：原按 lesson_id 字母排序，deep1 会排到 u2r1 前面）
      // 2026-12-15 U2 重建：U2 是 r1–r15，其余单元 r1–r5（unitLessonCount）
      const mainOrder = [];
      for (let u = 2; u <= 8; u++) {
        for (let r = 1; r <= unitLessonCount(u); r++) {
          const lid = `u${u}r${r}`;
          if (ids.includes(lid)) mainOrder.push(lid);
        }
      }
      // 加餐/学科课（deep/moon/sx/yw）：不参与英语主线，排在主线后面
      const extras = ids.filter(id => /^(deep|moon|dict|write)\d+$/.test(id) || /^(sx\d+|yw)/.test(id));
      // 练习课最后（保持现有逻辑）
      const reviews = ids.filter(id => isReviewLesson(id));
      return [...mainOrder, ...extras, ...reviews];
    }
  } catch { /* 查不到就用默认 */ }
  return ['u2r1'];
}
// 最后一次学习的课：按 progress 表的最新更新时间（2026-10-10，Elouise 要求首页回到上次位置）
function lastStudiedLesson() {
  try {
    const row = db.prepare(
      "SELECT lesson_id FROM progress ORDER BY updated_at DESC LIMIT 1"
    ).get();
    if (row && row.lesson_id && validLesson(row.lesson_id)) return row.lesson_id;
  } catch { /* 表不存在或查询失败就回退到 currentLesson */ }
  return null;
}
// 当前进行中的课：第一门没学完的正课；正课全学完则落第一门练习课（没有练习课则回最后一门正课）
function currentLesson() {
  const ids = orderedLessons();
  const regular = ids.filter(id => !isReviewLesson(id));
  for (const lid of regular) {
    if (!mainlineLessonDone(lid)) return lid;
  }
  const reviews = ids.filter(id => isReviewLesson(id));
  if (reviews.length) return reviews[0];
  return regular[regular.length - 1] || ids[ids.length - 1];
}
// 每日复习门（2026-10-12 Elouise：没完成复习就不解锁新的）
// 待复习项：①待复测错题 ②review课未学完 ③专项巩固未通过
// 有待复习项时：新课、测验卷锁定；复习课、生词本、已开的课保持开放
function getPendingReviews() {
  const pending = [];
  try {
    // ① 待复测错题（一直算；2026-10-20 Elouise 学科分离：只算英语，排除 yw-/sx）
    const rc = db.prepare("SELECT COUNT(*) as c FROM retest_queue WHERE status='pending' AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'").get();
    if (rc && rc.c > 0) pending.push({ type: 'retest', count: rc.c, label: `待复测错题 ${rc.c} 道` });
    // ② review课：只看当前单元（2026-10-13 Elouise定：旧单元的加练课不算，不永久锁课）
    // 2026-10-13补（Elouise要求）：单元的5节课没学完，它的复习就不算待办。
    // 孩子连单元都没学完，根本没法做这个复习，不能拿它去锁新课，否则死锁。
    // 只有"学完了单元、复习还没做"，才算真正的待办。
    const curUnit = currentUnit();
    const reviewUnit = { review1: 2, review2: 2, review3: 3 };
    const allReviews = ['review1', 'review2', 'review3'];
    const stateMap = {};
    db.prepare("SELECT lesson_id, p1_done, p2_done FROM lesson_state WHERE lesson_id LIKE 'review%'")
      .all().forEach(r => { stateMap[r.lesson_id] = r; });
    for (const rid of allReviews) {
      const u = reviewUnit[rid];
      if (u !== curUnit) continue; // 非当前单元的review不计入
      if (!unitLessonsDone(u)) continue; // 单元没学完：复习还没到该做的时候，不计入
      const st = stateMap[rid];
      if (!st) pending.push({ type: 'review', lesson_id: rid, label: `${rid} 未学` });
      else if (st.p1_done !== 1 || st.p2_done !== 1)
        pending.push({ type: 'review', lesson_id: rid, label: `${rid} 未学完` });
    }
    // ③ u3专项巩固未通过（仅当孩子已进入Unit 3）
    // 2026-10-13补：同样，u3r1-u3r5没学完就不算待办，学完了还没过才算。
    const u3started = db.prepare("SELECT 1 FROM lesson_state WHERE lesson_id LIKE 'u3r%' LIMIT 1").get();
    if (u3started && unitLessonsDone(3)) {
      const cd = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_done'").get();
      if (!cd || cd.value !== '1')
        pending.push({ type: 'consolidate', lesson_id: 'u3-consolidate', label: 'Unit 3 专项巩固未通过' });
    }
  } catch (e) { console.error('[reviews]', e.message); }
  return pending;
}
// 当前单元 = 孩子有真实进度的正课中的最大单元号（2026-10-13：复习门只看当前单元）
// 注意：只看 p1_done/p2_done=1 的课，单纯点开过（0/0）的不算，避免误判
function currentUnit() {
  try {
    const rows = db.prepare(
      "SELECT lesson_id FROM lesson_state WHERE lesson_id GLOB 'u[0-9]r[0-9]*' AND (p1_done = 1 OR p2_done = 1)"
    ).all();
    let m = 0;
    for (const r of rows) {
      const mt = /^u(\d+)r\d+/.exec(r.lesson_id || '');
      if (mt) m = Math.max(m, parseInt(mt[1], 10));
    }
    return m;
  } catch { return 0; }
}
// 单元的正课是否全部学完（U1/U2 各15节、其余5节）。用于判断该单元的复习是否"到该做的时候"。
// 2026-10-13 Elouise要求：单元没学完，它的复习就不算待办，不能锁新课。
// 2026-12-15 U2 重建：U2 须 r1–r15 本轮学完 review1/review2 才算待办（旧轮次 p2 不算，
// mainlineLessonDone）；U3 保持旧口径 p2_done。
function unitLessonsDone(u) {
  try {
    for (let i = 1; i <= unitLessonCount(u); i++) {
      if (!mainlineLessonDone(`u${u}r${i}`)) return false;
    }
    return true;
  } catch { return false; }
}
function hasPendingReviews() { return getPendingReviews().length > 0; }

// 每天10道错题检查（2026-10-14 Elouise：解锁新课要求③）
// 规则：每天从错题本做10道，完全独立完成、不点老师教我；不足10道做完为止
// 2026-10-15修：目标数按"今日开始时的待复测数"算，即 当前剩余 + 今日已完成，
// 避免"越做目标越小"的 bug（之前用 Math.min(10, 当前剩余)，做3道后目标从10变7）
// 每日错题目标冻结（2026-11-11修，反馈 id=34）：目标按“今日开始时的可做错题数”算，
// 当天第一次算出后存 app_state（key 带日期），后面只读不重算——
// 做题中新错的题不再把目标顶上去，否则孩子会觉得“每日闯关每次都会重置”。
// doneToday 仍 live 计数；pending 仍 live 显示；只冻 target。
function frozenDailyTarget(pending, doneToday) {
  try {
    const today = shanghaiDay();
    const key = 'daily_target_' + today;
    const row = db.prepare('SELECT value FROM app_state WHERE key=?').get(key);
    if (row && /^\d+$/.test(String(row.value))) return parseInt(row.value, 10);
    const target = Math.min(10, pending + doneToday);
    db.prepare('INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)').run(key, String(target));
    return target;
  } catch { return Math.min(10, pending + doneToday); }
}

function checkDailyMistakes() {
  try {
    retest.normalizeRetestQueueVersions();
    // 今天独立完成的错题数（上海日期）
    // 条件：correct=1, helped=0，且这道题曾经错过（是错题本里的）。
    // 2026-10-22修：去掉 independent=1——Elouise 口径是"答对且零求助就计数、重做第二次答对也算"，
    // independent=1 会把 correct_retry 全部排除，与口径矛盾（孩子 id=8 反馈实锤）。
    // 2026-11-11：5 分钟快练不计门禁——快练会话（session_id 含 quick-drill）的作答不计入。
    // 2026-11-18：粘贴作答不计——pasted=1 的答对不算今日完成（复测也不清，见 attempts.js）。
    const today = shanghaiDay();
    const r = db.prepare(`
      SELECT COUNT(DISTINCT a.item_id) c FROM attempts a
      WHERE a.correct=1 AND a.helped=0 AND a.pasted=0
      AND date(a.created_at, '+8 hours') = ?
      AND a.session_id NOT LIKE '%quick-drill%'
      AND a.item_id NOT LIKE 'yw-%' AND a.item_id NOT LIKE 'sx%' AND a.item_id NOT LIKE '%-consolidate-%'
      AND (
        EXISTS (SELECT 1 FROM retest_queue q WHERE q.item_id=a.item_id)
        OR EXISTS (SELECT 1 FROM attempts b WHERE b.item_id=a.item_id AND b.correct=0 AND b.rowid < a.rowid)
      )
    `).get(today);
    const doneToday = r ? r.c : 0;
    // 当前待复测错题数（2026-10-20 学科分离：只算英语）
    let pending = 0;
    try {
      const pr = db.prepare("SELECT COUNT(*) c FROM retest_queue WHERE status='pending' AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'").get();
      pending = pr ? pr.c : 0;
    } catch {}
    // 目标 = 今日开始时的可做错题数（当前剩余 + 今日已完成），最多10道；
    // 2026-11-11修（反馈 id=34）：当天第一次算出后冻结，见 frozenDailyTarget——
    // 做题中新错的题不再把目标顶上去（之前 7→8 就是这么涨的，孩子觉得“每日闯关每次都会重置”）。
    // 例：开始有8道，做3道后剩5道，目标仍是8（不是5），需做完8道
    const target = frozenDailyTarget(pending, doneToday);
    if (target <= 0) return true; // 没错题了，直接过
    // 2026-12-16 feedback75 死锁修：求助答对消错题但不计门禁，pending 可清零而 doneToday<target
    // （今晚 10 道全清、2 道求助、done=8/10、pending=0），没题可做还锁新课=死锁。无待复测即放行。
    if (pending <= 0) return true;
    return doneToday >= target;
  } catch { return false; }
}

// 今日错题进度（供弹窗显示）：{done, target, pending}
// 2026-11-11：5 分钟快练不计门禁（同 checkDailyMistakes，快练会话排除）。
function getDailyMistakeProgress() {
  try {
    retest.normalizeRetestQueueVersions();
    const today = shanghaiDay();
    const r = db.prepare(`
      SELECT COUNT(DISTINCT a.item_id) c FROM attempts a
      WHERE a.correct=1 AND a.helped=0 AND a.pasted=0
      AND date(a.created_at, '+8 hours') = ?
      AND a.session_id NOT LIKE '%quick-drill%'
      AND a.item_id NOT LIKE 'yw-%' AND a.item_id NOT LIKE 'sx%' AND a.item_id NOT LIKE '%-consolidate-%'
      AND (
        EXISTS (SELECT 1 FROM retest_queue q WHERE q.item_id=a.item_id)
        OR EXISTS (SELECT 1 FROM attempts b WHERE b.item_id=a.item_id AND b.correct=0 AND b.rowid < a.rowid)
      )
    `).get(today);
    const done = r ? r.c : 0;
    let pending = 0;
    try {
      const pr = db.prepare("SELECT COUNT(*) c FROM retest_queue WHERE status='pending' AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'").get();
      pending = pr ? pr.c : 0;
    } catch {}
    const target = frozenDailyTarget(pending, done);
    return { done, target, pending, ok: done >= target || pending <= 0 }; // 2026-12-16 feedback75：与 checkDailyMistakes 同口径，pending 清零即过
  } catch { return { done: 0, target: 10, pending: 0, ok: false }; }
}

// 某课是否已开放：正课看它前面的正课是否全部学完（第 1 课永远开放）；
// 练习课在正课全部学完后开放。学会马上往下学，不看日期（2026-10-02 总任务书）。
function lessonOpen(lid) {
  // 深海/登月加餐课、精听听写试点课（dict）永远开放（补充课不阻塞主线、不被每日复习门锁）
  if (/^(deep|moon|dict|write)\d+$/.test(lid)) return true;
  // review3 是针对性干预复习课（2026-10-11），随时可进，不等主线学完
  if (lid === 'review3') return true;
  // review5 是 Unit 4 综合复习加练课（2026-10-21），Unit 4 已学完，直接开放，不设新门
  if (lid === 'review5') return true;
  // u3-consolidate 是 Unit 3 专项巩固课（2026-10-11 踩刹车），随时可进
  if (lid === 'u3-consolidate') return true;
  // Unit 3 专项巩固课（2026-10-11 Elouise：严禁盲目赶进度），随时可进
  if (lid === 'u3-consolidate') return true;
  // Unit 4 锁定（2026-10-11 Elouise：严禁盲目赶进度；2026-10-12加：review3也必须学完）
  // 解锁条件：①u3-consolidate 通过（零求助、独立正确率≥85%）②review3 学完（p1+p2）
  // 2026-10-14加：③每天从错题本做10道（独立完成、不点老师教我，不足10道做完为止）
  // 没完成复习就不解锁新的
  if (/^u4r\d+$/.test(lid)) {
    try {
      // 2026-10-20修：已开的课保持开放（Elouise 10-12 定：门禁只锁未开始的新课）。
      // u4 分支之前漏了这条豁免，导致已学完的 u4 课在当天没做满10道错题时也 403，
      // 与 u5/u6 通用分支的 started 豁免不一致。冒烟检查发现后补齐。
      const selfSt = lessonState(lid);
      if (selfSt && (selfSt.p1_done === 1 || selfSt.p2_done === 1)) return true;
      const done = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_done'").get();
      if (!done || done.value !== '1') return false;
      const r3 = db.prepare("SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id='review3'").get();
      if (!r3 || r3.p1_done !== 1 || r3.p2_done !== 1) return false;
      // ③ 每天10道错题（2026-10-14 Elouise）
      if (!checkDailyMistakes()) return false;
      // 2026-10-15修：三条件全过，直接解锁，不再走后面的每日复习门（否则41道待复测永远拦着）
      // 2026-10-17修：三门过只解锁 u4r1，u4r2+ 仍需前一课完成（逐课开放）
      // 之前 return true 导致 u4r1-u4r5 同时开放——Elouise 10-16 报告高风险
      if (lid === 'u4r1') return true;
      // u4r2+：检查前一课是否完成
      const num = parseInt(lid.replace('u4r', ''), 10);
      if (num > 1) {
        const prev = `u4r${num - 1}`;
        const st = lessonState(prev);
        if (!(st && st.p2_done === 1)) return false;
      }
      return true;
    } catch { return false; }
  }
  // 数学/语文课独立，不参与英语主线解锁
  if (/^(sx\d+|yw-[a-z0-9]+|yw\d+-[a-z]+)$/.test(lid)) return true;
  // 每日复习门（2026-10-12）：有待复习项时，未开的新正课锁定
  // 复习课本身、已开的课（有真实进度的）不受影响
  // 2026-10-13修："已开"只认 p1_done/p2_done=1 的真实进度，单纯点开过（0/0）的
  // 不算已开，否则 u5/u6 的 0/0 打开记录会绕过门禁。
  if (/^u[1-8]r\d+$/.test(lid) && !isReviewLesson(lid)) {
    try {
      const st = lessonState(lid);
      // 2026-12-15修（u2r1健康检查）：骨架重学课的“已开”只认重学时段内的进度，
      // 10–11月旧轮次的 p1/p2 完成与旧作答不能绕过每日错题门禁（与 lessonStepInfo 的 era 口径一致）。
      const eraStart = SKELETON_SEQ.includes(lid) ? lessonEraStart(lid) : null;
      const stInEra = !eraStart || (st && st.updated_at && shanghaiDateOfUtc(st.updated_at) >= eraStart);
      let started = st && stInEra && (st.p1_done === 1 || st.p2_done === 1);
      // 2026-11-11修（反馈 id=33）：课上到一半不能再锁。抄答案（保底出口）会当场新增一条待复测，
      // 当天目标 live+1（7→8），doneToday 不变，门禁会在下一题提交时把正在上的课重新锁死。
      // “已开”认真实进度：p1/p2 完成，或今天已有作答/进度；只点开过（0/0、无进度无作答）仍算未开；
      // 2026-11-13修：跨天续课也算已开（有任何历史作答即已开），不再走门禁——见下方。
      if (!started) {
        try {
          const today = shanghaiDay();
          const at = db.prepare("SELECT 1 FROM attempts WHERE item_id LIKE ? AND date(created_at, '+8 hours')=? LIMIT 1").get(lid + '-v%', today);
          if (at) started = true;
          else {
            const pr = db.prepare("SELECT 1 FROM progress WHERE lesson_id=? AND date(updated_at, '+8 hours')=? LIMIT 1").get(lid, today);
            if (pr) started = true;
          }
          // 2026-11-13修（17:00 健康检查发现）：跨天续课也算已开。u8r1 昨晚已做到第 19 步
          // （14 次作答、progress 到 s20），今天还没做错题就被重新锁死，与 Elouise
          // “门禁只锁未开始的新英语正课”硬规则冲突。只认真实作答（attempts），单纯点开
          // （0/0、无作答）仍算未开，10-13 的防绕过口径不变；11-11“跨天续课仍走门禁”
          // 的注释就此作废。
          if (!started) {
            const ever = eraStart
              ? db.prepare("SELECT 1 FROM attempts WHERE item_id LIKE ? AND date(created_at, '+8 hours') >= ? LIMIT 1").get(lid + '-v%', eraStart)
              : db.prepare("SELECT 1 FROM attempts WHERE item_id LIKE ? LIMIT 1").get(lid + '-v%');
            if (ever) started = true;
          }
        } catch {}
      }
      if (!started) {
        // 2026-10-18修：错题门禁按"每天10道"（Elouise 10-15定），不是清完所有待复测；
        // 之前用 hasPendingReviews()（待复测>0就锁），导致 u5r1 被幽灵错题永久锁死（当晚事故）。
        // review课/专项巩固的待办仍按原来锁，只有 retest 改走每日10道口径。
        const nonRetest = getPendingReviews().filter(p => p.type !== 'retest');
        if (nonRetest.length > 0) return false;
        if (!checkDailyMistakes()) return false;
      }
    } catch {}
  }
  const ids = orderedLessons();
  if (!ids.includes(lid)) return true; // 未入库的 id 由各调用点的白名单先拦，这里保持旧行为
  // 主线只算 u2r-u6r（排除 review、deep、moon、sx、yw）
  const isMainline = id => /^(u[1-8]r\d+|review\d+)$/.test(id);
  const regular = ids.filter(id => isMainline(id) && !isReviewLesson(id));
  const allRegularDone = regular.every(id => mainlineLessonDone(id));
  if (isReviewLesson(lid)) return allRegularDone;
  const ri = regular.indexOf(lid);
  if (ri <= 0) return true;
  for (let k = 0; k < ri; k++) {
    if (!mainlineLessonDone(regular[k])) return false;
  }
  return true;
}
// 管理员数据修复：补记review3的p2完成（2026-10-13：practice_end bug导致P2为空，孩子16步全做完但p2_done=0）
// 验证：review3的16个item都有作答记录，才补记
app.post('/api/admin/fix-review3-p2', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    // 查review3有多少个item
    const items = db.prepare("SELECT COUNT(DISTINCT item_id) c FROM attempts WHERE item_id LIKE 'review3%'").get();
    const doneItems = db.prepare("SELECT COUNT(DISTINCT item_id) c FROM attempts WHERE item_id LIKE 'review3%' AND correct=1").get();
    // 至少做过10个item才补（防止误操作）
    if (!items || items.c < 10) {
      return res.json({ ok: false, error: 'not_enough_attempts', count: items ? items.c : 0 });
    }
    db.prepare("UPDATE lesson_state SET p1_done=1, p2_done=1, updated_at=datetime('now') WHERE lesson_id='review3'").run();
    const st = db.prepare("SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id='review3'").get();
    console.log('[admin] fix-review3-p2: items=' + items.c + ', correct_items=' + (doneItems ? doneItems.c : 0));
    res.json({ ok: true, p1_done: st.p1_done, p2_done: st.p2_done, items: items.c });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员修复：u3-consolidate 被自动重置 bug 卡住，恢复完成状态（2026-10-14）
// 背景：自动重置逻辑导致"做完→刷新→又没做完"死循环，Elouise 10:23-10:30 做的20题被 10:30:26 的重置清空
app.post('/api/admin/fix-consolidation-reset', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    // 验证：10:23-10:30 确实做完了20题
    const done = db.prepare(`
      SELECT COUNT(DISTINCT item_id) c FROM attempts
      WHERE item_id LIKE 'u3-consolidate%' AND correct=1
      AND created_at BETWEEN '2026-10-14 10:20:00' AND '2026-10-14 10:31:00'
    `).get();
    if (!done || done.c < 15) {
      return res.json({ ok: false, error: 'not_enough_evidence', count: done ? done.c : 0 });
    }
    db.prepare("UPDATE lesson_state SET p1_done=1, p2_done=1, updated_at=datetime('now') WHERE lesson_id='u3-consolidate'").run();
    const st = db.prepare("SELECT p1_done, p2_done FROM lesson_state WHERE lesson_id='u3-consolidate'").get();
    console.log('[admin] fix-consolidation-reset: restored p1/p2=1, evidence_items=' + done.c);
    res.json({ ok: true, p1_done: st.p1_done, p2_done: st.p2_done, evidence: done.c });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：彻底清空 u3-consolidate 进度（2026-10-14 18:55）
// Elouise 点"重新挑战"后仍从第13步续上——progress 表没清。现在彻底清掉，回到原生状态
app.post('/api/admin/clear-consolidation', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    db.prepare("UPDATE lesson_state SET p1_done=0, p2_done=0, updated_at=datetime('now') WHERE lesson_id='u3-consolidate'").run();
    db.prepare("DELETE FROM progress WHERE lesson_id='u3-consolidate'").run();
    startConsolidationSession();
    res.json({ ok: true, cleared: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：修复 sawFb bug 导致的误标 helped（2026-10-14 19:10）
// 背景：答错后的反馈把 sawFb 置 true，导致重试被误记为用了提示。Elouise 确认 s7/s8 没点过帮助。
// 2026-10-14 19:54扩展：也修 session_id 复用污染的（s3 用了旧 sid，关联到昨天的 help_events）
app.post('/api/admin/fix-sawfb-helped', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const sess = db.prepare("SELECT value FROM app_state WHERE key='u3_consolidation_session'").get();
    const sessTime = sess ? sess.value : '2020-01-01';
    // 修 s7/s8（sawFb bug）+ s3（session_id 复用污染）
    // 条件：当前轮次内、correct、没有当前轮次内的 help_events
    const r = db.prepare(`
      UPDATE attempts SET helped=0, independent=1
      WHERE item_id IN ('u3-consolidate-v1-s3', 'u3-consolidate-v1-s7', 'u3-consolidate-v1-s8')
      AND created_at >= ? AND verdict IN ('correct', 'correct_retry')
      AND NOT EXISTS (
        SELECT 1 FROM help_events h 
        WHERE h.item_id=attempts.item_id AND h.created_at >= ?
      )
    `).run(sessTime, sessTime);
    res.json({ ok: true, fixed: r.changes });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：移除称号（2026-10-14 19:35 Elouise要求）
// 背景："知错就改"在难度1时就被获得，现难度提到20，需收回
app.post('/api/admin/revoke-title', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const { title_id } = req.body || {};
    if (!title_id) return res.json({ ok: false, error: 'no_title_id' });
    const r = db.prepare('DELETE FROM titles WHERE title_id=?').run(title_id);
    console.log('[admin] revoke-title:', title_id, 'deleted:', r.changes);
    res.json({ ok: true, revoked: title_id, deleted: r.changes });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：记一次复测通过（2026-11-18：真学会颁发依据）
// 复测在纸上做，网站看不到，Elouise 确认后由 Muse 填表；checkTitles() 读表颁发。
// 鉴权同 /api/admin/revoke-title：备份 token。
app.post('/api/admin/record-retest-pass', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const { point, pass_date, source, note } = req.body || {};
    if (!point || typeof point !== 'string') return res.json({ ok: false, error: 'no_point' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pass_date || '')) return res.json({ ok: false, error: 'bad_pass_date' });
    if (!source || typeof source !== 'string') return res.json({ ok: false, error: 'no_source' });
    const r = db.prepare(
      'INSERT INTO retest_passes(point, pass_date, source, note) VALUES(?,?,?,?)'
    ).run(point.trim(), pass_date, source.trim(), (note || '').trim());
    const newly = checkTitles();
    console.log('[admin] record-retest-pass:', point, pass_date, source, 'newly:', newly);
    res.json({ ok: true, id: r.lastInsertRowid, newly });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：记一次完整故事复述（2026-11-18：故事复述者颁发依据）
// 复述在纸上/语音里，Elouise 确认"三句框全带对词 + 能讲寓意"后由 Muse 填表；checkTitles() 读表颁发。
// 鉴权同 /api/admin/revoke-title：备份 token。
app.post('/api/admin/record-retell', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const { story, retell_date, source, note } = req.body || {};
    if (!story || typeof story !== 'string') return res.json({ ok: false, error: 'no_story' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(retell_date || '')) return res.json({ ok: false, error: 'bad_retell_date' });
    if (!source || typeof source !== 'string') return res.json({ ok: false, error: 'no_source' });
    const r = db.prepare(
      'INSERT INTO story_retells(story, retell_date, source, note) VALUES(?,?,?,?)'
    ).run(story.trim(), retell_date, source.trim(), (note || '').trim());
    const newly = checkTitles();
    console.log('[admin] record-retell:', story, retell_date, source, 'newly:', newly);
    res.json({ ok: true, id: r.lastInsertRowid, newly });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：删除今日打卡（2026-10-17：修复误记的每日闯关打卡）
app.post('/api/admin/delete-checkin', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const { day } = req.body || {};
    const targetDay = day || require('./time').shanghaiDay();
    const r = db.prepare('DELETE FROM checkins WHERE day=?').run(targetDay);
    console.log('[admin] delete-checkin:', targetDay, 'deleted:', r.changes);
    res.json({ ok: true, day: targetDay, deleted: r.changes });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：清理错题本重复pending（2026-10-17 Elouise死命令：删重复、删已做对的）
// 2026-10-18：每晚画像写入（23点定时任务调用，把深度分析结果存进库，成长页优先显示）
app.post('/api/admin/set-profile', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const profile = req.body && req.body.profile;
    if (!profile || typeof profile !== 'object' || !profile.date) {
      return res.status(400).json({ ok: false, error: 'bad_profile' });
    }
    db.prepare(`INSERT INTO app_state(key, value) VALUES('nightly_profile', ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(profile));
    res.json({ ok: true, date: profile.date });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'save_failed' });
  }
});

// 今晚先练（2026-11-18 Elouise：纸上教法单搬到平板，今晚就用）
// 只练：不计门禁、不清错题本、不颁称号、不写 attempts。变式/完形对错由服务端判，
// 答案只在服务端出现，绝不下发到页面；错了只给提示，不给答案。开放题（想一想/口诀/复述）
// 存下来等 Muse 事后判。语音本体 BLOB 存库，随库备份走（沿用 /api/feedback 做法）。
// 2026-11-20:复测单上平板——s43/s49/s12 换第 2 次变式,新增 unless/cond/adv 第 3 次复测与 sam 第 2 篇故事;king 答案保留(语文补丁 v3 锚点)。
const PRACTICE_TONIGHT_KEY = {
  // section -> { field: kind }，kind: 'open' 开放题 | 'check' 服务端判对错
  s43: { think: 'open', explained: 'open', variant1: 'check', variant2: 'check', mnemonic: 'open', mnemonic_audio: 'open' },
  s49: { think: 'open', explained: 'open', variant1: 'check', variant2: 'check', mnemonic: 'open', mnemonic_audio: 'open' },
  s12: { think: 'open', explained: 'open', variant1: 'check', variant2: 'check', mnemonic: 'open', mnemonic_audio: 'open' },
  king: { cloze: 'check', cloze_why: 'open', retell1: 'open', retell2: 'open', retell3: 'open', retell_audio: 'open', moral: 'open' },
  'yw-s24': { think: 'open', explained: 'open', variant1: 'check', variant2: 'check', mnemonic: 'open', mnemonic_audio: 'open' },
  'yw-retell': { retell1: 'open', retell2: 'open', retell3: 'open', retell_audio: 'open', moral: 'open' },
  unless: { think: 'open', explained: 'open', variant1: 'check' },
  cond: { think: 'open', explained: 'open', variant1: 'check', variant2: 'check' },
  adv: { think: 'open', explained: 'open', variant1: 'check' },
  sam: { cloze: 'check', cloze_why: 'open', retell1: 'open', retell2: 'open', retell3: 'open', retell_audio: 'open', moral: 'open' },
};
// 变式/完形正确答案（只在服务端，不下发页面；归一化后比对）
const PRACTICE_TONIGHT_ANSWERS = {
  s43: { variant1: ['danced'], variant2: ['c', 'changed'] },
  s49: { variant1: ['b', 'include'], variant2: ['b', 'include'] },
  s12: { variant1: ['c', 'more than 180 million years'], variant2: ['180'] },
  king: { cloze: ['stronger', 'plan', 'impatient', 'stop', 'mistake', 'caused'] },
  'yw-s24': { variant1: ['我们班组织了一次秋游活动', '我们班组织了秋游活动'], variant2: ['a'] },
  unless: { variant1: ['a'] },
  cond: { variant1: ['studies'], variant2: ['does not find'] },
  adv: { variant1: ['b'] },
  sam: { cloze: ['plan', 'stronger', 'impatient', 'stop', 'mistake', 'caused'] },
};
// 错了只给提示，不给答案（提示措辞与纸单一致：先问这句讲的是什么）
const PRACTICE_TONIGHT_HINTS = {
  s43: {
    variant1: '先问：这句讲的是现在还是过去？last night 是什么时间？',
    variant2: 'Yesterday 是什么时间标志？动词该用什么时态？',
  },
  s49: {
    variant1: '先看主语：children 是单数还是复数？every day 是现在还是过去？',
    variant2: 'Look 是现在。主语 boxes 是单数还是复数？',
  },
  s12: {
    variant1: '这句问的是统治了多久，还是灭绝？先画时间线：245、180、66 各是什么意思？',
    variant2: 'lived for more than 问的是什么？先画时间线：第一次出现、统治多久、灭绝，各是哪个数字？',
  },
  king: {
    cloze: ['国王想比别的国王更……？后面有个 than。', '建城堡之前，他先得做一个什么？', '他等不及了，是太……？', '他没有停下来做什么？check 前面少了哪个动词？', '一个小什么，让整座城堡塌了？', '这个小错误让城堡塌了，是“导致”的意思，哪个词是导致？'],
  },
  'yw-s24': {
    variant1: '空话是哪几个字？删了它们，剩下的句子要还完整、意思不变。“一次”是真数词，留着。',
    variant2: '删空话不能删主语、不能删宾语，也不能只换个位置。哪个剩下的句子最干净、最完整？',
  },
  unless: {
    variant1: 'unless 本身就带“不”的意思，后面再加 not 会怎么样？',
  },
  cond: {
    variant1: 'Anna 是 she，study 加 s 要注意什么？辅音 + y 结尾怎么变？',
    variant2: 'she 的否定用什么？does 后面的动词加不加 s？',
  },
  adv: {
    variant1: '有宾语的时候，副词站在哪里？能不能插在动词和宾语中间？',
  },
  sam: {
    cloze: ['Sam 每天早上跑步之前，先得做一个什么？', '他的腿想比以前更……？后面有个 than before。', '他等不及雨停，是太……？', '他没有停下来做什么？check 前面少了哪个动词？', '一个小什么，让他摔倒、错过比赛了？', '这个小错误让他摔倒、错过比赛，是“导致”的意思，哪个词是导致？'],
  },
};
function practiceTonightNorm(s) {
  return String(s || '').trim().toLowerCase().replace(/[.,!?;:。，、；：？！\s]+$/g, '').replace(/\s+/g, ' ');
}
app.post('/api/practice-tonight/submit', auth.requireAuth, (req, res) => {
  try {
    const b = req.body || {};
    const section = String(b.section || '');
    const field = String(b.field || '');
    const spec = PRACTICE_TONIGHT_KEY[section];
    if (!spec || !spec[field]) return res.status(400).json({ ok: false, error: 'bad_field' });
    const text = String(b.answer_text || '').trim().slice(0, 2000);
    // 语音（30秒内，base64 走 12mb body；本体 BLOB 存库；单段上限 4MB 字符，同 /api/feedback）
    let audioBuf = null, audioMime = null, audioDur = null;
    let a64 = String(b.audio_b64 || '');
    if (a64) {
      const di = a64.indexOf('base64,');
      if (di >= 0) a64 = a64.slice(di + 7);
      if (a64.length > 4 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'audio_too_large' });
      const buf = Buffer.from(a64, 'base64');
      if (buf.length) {
        audioBuf = buf;
        audioMime = String(b.audio_mime || '').slice(0, 128) || null;
        const dur = Number(b.audio_duration_sec);
        audioDur = (isFinite(dur) && dur > 0) ? Math.min(30, Math.round(dur)) : null;
      }
    }
    if (!text && !audioBuf) return res.status(400).json({ ok: false, error: 'empty' });
    let correct = null, perBlank = null;
    if (spec[field] === 'check') {
      if (field === 'cloze') {
        let words = [];
        try { words = JSON.parse(text); } catch {}
        if (!Array.isArray(words) || words.length !== 6) return res.status(400).json({ ok: false, error: 'bad_cloze' });
        const want = PRACTICE_TONIGHT_ANSWERS[section].cloze;
        perBlank = want.map((w, i) => {
          const ok = practiceTonightNorm(words[i]) === w;
          return { blank: i + 1, correct: ok, hint: ok ? null : PRACTICE_TONIGHT_HINTS[section].cloze[i] };
        });
        correct = perBlank.every(x => x.correct) ? 1 : 0;
      } else {
        const want = PRACTICE_TONIGHT_ANSWERS[section][field];
        const norm = practiceTonightNorm(text);
        correct = want.indexOf(norm) >= 0 ? 1 : 0;
      }
    }
    // 2026-11-18：粘贴留痕——页面在有粘贴时上报 pasted=1，只记录、不拦不改判分
    const pasted = b.pasted ? 1 : 0;
    const r = db.prepare(`INSERT INTO tonight_practice
      (date, section, field, answer_text, correct, pasted, audio_blob, audio_mime, audio_duration_s, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(shanghaiDay(), section, field, text || null, correct, pasted, audioBuf, audioMime, audioDur,
            String(req.headers['user-agent'] || '').slice(0, 256));
    const out = { ok: true, id: r.lastInsertRowid, correct };
    if (perBlank) out.per_blank = perBlank;
    else if (correct === 0) out.hint = PRACTICE_TONIGHT_HINTS[section][field];
    res.json(out);
  } catch (e) { res.status(500).json({ ok: false, error: 'save_failed' }); }
});
// 管理：看今晚先练作答（不含语音本体，只给标志；鉴权同 /api/admin/feedback：备份 token）
app.get('/api/admin/practice-tonight', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : shanghaiDay();
    const rows = db.prepare(`SELECT id, datetime(created_at,'+8 hours') AS t, date, section, field, answer_text, correct, pasted,
      CASE WHEN audio_blob IS NOT NULL THEN 1 ELSE 0 END AS has_audio, audio_mime, audio_duration_s
      FROM tonight_practice WHERE date=? ORDER BY id ASC`).all(date);
    res.json({ ok: true, date, list: rows });
  } catch { res.json({ ok: true, list: [] }); }
});
// 管理：听一段今晚先练语音（按存档 mime 返回 BLOB 本体；鉴权同上）
app.get('/api/admin/practice-tonight/:id/audio', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  try {
    const r = db.prepare(`SELECT audio_blob, audio_mime FROM tonight_practice WHERE id=?`).get(Number(req.params.id) || 0);
    if (!r || !r.audio_blob) return res.status(404).json({ ok: false, error: 'no_audio' });
    res.set('Content-Type', r.audio_mime || 'audio/webm');
    res.send(Buffer.from(r.audio_blob));
  } catch { res.status(500).json({ ok: false, error: 'failed' }); }
});
// 2026-10-19：学生问题反馈（Elouise：学生端截图+文字入口，反馈直达老师）
app.post('/api/feedback', auth.requireAuth, (req, res) => {
  try {
    const b = req.body || {};
    const text = String(b.text || '').trim().slice(0, 2000);
    // 2026-10-23：多张截图（最多4张，每张前端已压缩）；未传 images_b64 时兼容旧单图
    let imgs = [];
    if (Array.isArray(b.images_b64)) imgs = b.images_b64.filter(x => typeof x === 'string' && x).slice(0, 4).map(x => x.slice(0, 2000000));
    if (!imgs.length && b.image_b64) imgs = [String(b.image_b64).slice(0, 2000000)];
    // 2026-11-18：跟老师说语音留言（30秒内，base64 走现有 12mb body；本体 BLOB 存库、随备份走，
    // 沿用 2026-10-23 口语录音做法，不只记一个 recorded 标志；单段上限 4MB 字符，同 /api/exam/speech）
    let audioBuf = null, audioMime = null, audioDur = null;
    let a64 = String(b.audio_b64 || '');
    if (a64) {
      const di = a64.indexOf('base64,');
      if (di >= 0) a64 = a64.slice(di + 7);
      if (a64.length > 4 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'audio_too_large' });
      const buf = Buffer.from(a64, 'base64');
      if (buf.length) {
        audioBuf = buf;
        audioMime = String(b.audio_mime || '').slice(0, 128) || null;
        const dur = Number(b.audio_duration_sec);
        audioDur = (isFinite(dur) && dur > 0) ? Math.min(30, Math.round(dur)) : null;
      }
    }
    if (!text && !imgs.length && !audioBuf) return res.status(400).json({ ok: false, error: 'empty' });
    const img = imgs[0] || '';
    const r = db.prepare(`INSERT INTO student_feedback
      (lesson_id, step_no, item_id, text, image_b64, images_json, url, user_agent, audio_blob, audio_mime, audio_duration_s)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(String(b.lesson_id || '').slice(0, 64) || null,
            Number(b.step_no) || null,
            String(b.item_id || '').slice(0, 64) || null,
            text || null, img || null, imgs.length ? JSON.stringify(imgs) : null,
            String(b.url || '').slice(0, 256) || null,
            String(req.headers['user-agent'] || '').slice(0, 256),
            audioBuf, audioMime, audioDur);
    if (text.indexOf('【单词听力成绩】') === 0) { try { checkCarryOverDone(); } catch (e) {} } // 2026-12-06：听力成绩一到就打勾
    res.json({ ok: true, id: r.lastInsertRowid, has_audio: !!audioBuf });
  } catch (e) { res.status(500).json({ ok: false, error: 'save_failed' }); }
});
// 学生看自己的反馈和老师的回复
app.get('/api/feedback/mine', auth.requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const rows = db.prepare(`SELECT id, datetime(created_at,'+8 hours') AS t, lesson_id, text,
      CASE WHEN image_b64 IS NOT NULL AND image_b64 != '' THEN 1 ELSE 0 END AS has_image,
      CASE WHEN audio_blob IS NOT NULL THEN 1 ELSE 0 END AS has_audio,
      status, reply FROM student_feedback WHERE COALESCE(student_deleted,0)=0 ORDER BY id DESC LIMIT 20`).all();
    res.json({ ok: true, list: rows });
  } catch { res.json({ ok: true, list: [] }); }
});
// 学生删除自己的反馈历史（2026-10-24 Elouise 批准，反馈 id=22 诉求）：软删除——
// 学生端不再显示；后台列表与反馈巡检仍可见，避免未处理反馈被删丢。
app.post('/api/feedback/delete', auth.requireAuth, (req, res) => {
  try {
    const id = Number((req.body || {}).id) || 0;
    if (!id) return res.status(400).json({ ok: false, error: 'bad_id' });
    const r = db.prepare(`UPDATE student_feedback SET student_deleted=1 WHERE id=?`).run(id);
    res.json({ ok: true, changed: r.changes });
  } catch { res.status(500).json({ ok: false, error: 'delete_failed' }); }
});
app.post('/api/feedback/clear', auth.requireAuth, (req, res) => {
  try {
    const r = db.prepare(`UPDATE student_feedback SET student_deleted=1 WHERE COALESCE(student_deleted,0)=0`).run();
    res.json({ ok: true, changed: r.changes });
  } catch { res.status(500).json({ ok: false, error: 'delete_failed' }); }
});
// 管理：看全部反馈（含图）
app.get('/api/admin/feedback', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  try {
    const rows = db.prepare(`SELECT * FROM student_feedback ORDER BY id DESC LIMIT 50`).all()
      .map(r => { // 2026-10-23：多图解析成 images 数组（旧数据回退到 image_b64 单图）
        let images = [];
        try { images = r.images_json ? JSON.parse(r.images_json) : []; } catch {}
        if (!Array.isArray(images) || !images.length) images = r.image_b64 ? [r.image_b64] : [];
        // 2026-11-18：列表不带语音本体（本体走 /api/admin/feedback/:id/audio 单取），只给标志
        const { audio_blob, ...rest } = r;
        return Object.assign({}, rest, { images, has_audio: audio_blob ? 1 : 0 });
      });
    res.json({ ok: true, list: rows });
  } catch { res.json({ ok: true, list: [] }); }
});
// 管理：回复学生
app.post('/api/admin/feedback/reply', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const b = req.body || {};
    db.prepare(`UPDATE student_feedback SET status='replied', reply=?, replied_at=datetime('now')
      WHERE id=?`).run(String(b.reply || '').slice(0, 2000), Number(b.id) || 0);
    res.json({ ok: true });
  } catch { res.status(500).json({ ok: false, error: 'save_failed' }); }
});
// 管理：听一段反馈语音（2026-11-18：跟老师说语音留言，按存档 mime 返回 BLOB 本体；鉴权同 /api/admin/feedback）
app.get('/api/admin/feedback/:id/audio', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  res.set('Cache-Control', 'no-store');
  try {
    const r = db.prepare(`SELECT audio_blob, audio_mime FROM student_feedback WHERE id=?`).get(Number(req.params.id) || 0);
    if (!r || !r.audio_blob) return res.status(404).json({ ok: false, error: 'no_audio' });
    res.set('Content-Type', r.audio_mime || 'audio/webm');
    res.send(Buffer.from(r.audio_blob));
  } catch { res.status(500).json({ ok: false, error: 'failed' }); }
});

app.post('/api/admin/cleanup-retest', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    // 1. 删重复：每个item_id只留最早的一条pending，其余删除
    const dups = db.prepare(`
      DELETE FROM retest_queue WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY id ASC) as rn
          FROM retest_queue WHERE status='pending'
        ) WHERE rn > 1
      )
    `).run();
    // 2. 删已做对的：今天有correct=1,helped=0,independent=1的，删其pending
    const today = require('./time').shanghaiDay();
    const done = db.prepare(`
      DELETE FROM retest_queue WHERE status='pending' AND item_id IN (
        SELECT DISTINCT item_id FROM attempts
        WHERE correct=1 AND helped=0 AND independent=1
        AND date(created_at, '+8 hours') = ?
      )
    `).run(today);
    // 3. 删"已解决又有待办"的：item已有resolved，其pending是旧重复（2026-10-18 Elouise批准清掉）
    const stale = db.prepare(`
      DELETE FROM retest_queue WHERE status='pending' AND item_id IN (
        SELECT item_id FROM retest_queue WHERE status='resolved'
      )
    `).run();
    // 4. 删"卡住"的：pending创建后有过correct作答，但没消掉（2026-10-18 Elouise：重做多次做对还卡着）
    const stuck = db.prepare(`
      DELETE FROM retest_queue WHERE status='pending' AND id IN (
        SELECT q.id FROM retest_queue q
        WHERE q.status='pending'
        AND EXISTS (
          SELECT 1 FROM attempts a
          WHERE a.item_id = q.item_id
          AND a.correct = 1
          AND a.created_at >= q.created_at
        )
      )
    `).run();
    // 5. 测试批次（13:12同秒批量插入、knowledge_point='general'的26道）：标 resolved 而不是删除
    // （2026-10-18教训：直接 DELETE 会被 backfillWrongToRetest 复活——这些题 wrong≥2 且删后无 retest_queue 记录；
    // 标 resolved 后 backfill 的 q.id IS NULL 条件不成立，不会再加回来。2026-10-18 Elouise批准清掉）
    const testIds = ['u2r2-v3-s33','u2r2-v3-s34','u2r2-v3-s35','u2r3-v1-s29','u2r3-v1-s33','u2r3-v1-s35','u2r4-v1-s21','u2r4-v1-s34','u2r4-v1-s35','u2r5-v1-s17','u2r5-v1-s26','u2r5-v1-s34','u3r1-v1-s32','u3r2-v1-s31','u3r2-v1-s33','u3r3-v1-s31','u3r3-v1-s32','u3r4-v1-s30','u3r4-v1-s31','u3r4-v1-s34','u3r5-v1-s28','u3r3-v1-s20','u2r4-v1-s32','u4r2-v1-s29','u4r2-v1-s35','u3r2-v1-s30'];
    const testBatch = db.prepare(`
      UPDATE retest_queue SET status='resolved', resolved_at=datetime('now')
      WHERE status='pending' AND item_id IN (${testIds.map(() => '?').join(',')})
    `).run(...testIds);
    // 兜底：若连 pending 行都没有（已被删），补 resolved 行防 backfill 复活
    const insRes = db.prepare(`INSERT INTO retest_queue(item_id, knowledge_point, status, resolved_at)
      SELECT ?, 'general', 'resolved', datetime('now')
      WHERE NOT EXISTS (SELECT 1 FROM retest_queue WHERE item_id=?)`);
    let testBatchIns = 0;
    for (const iid of testIds) { testBatchIns += insRes.run(iid, iid).changes; }
    console.log('[admin] cleanup-retest: dups_deleted=', dups.changes, 'done_deleted=', done.changes, 'stale_deleted=', stale.changes, 'stuck_deleted=', stuck.changes, 'testBatch_resolved=', testBatch.changes, 'testBatch_ins=', testBatchIns);
    res.json({ ok: true, dups_deleted: dups.changes, done_deleted: done.changes, stale_deleted: stale.changes, stuck_deleted: stuck.changes, testBatch_resolved: testBatch.changes, testBatch_ins: testBatchIns });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});
// 管理员：恢复签到（2026-10-17：恢复误删的Elouise签到）
app.post('/api/admin/restore-checkin', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'] || (req.body || {}).token;
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const { day, kind } = req.body || {};
    const d = day || require('./time').shanghaiDay();
    const k = kind || 'manual';
    db.prepare("INSERT OR IGNORE INTO checkins(day, kind, created_at) VALUES(?, ?, datetime('now'))").run(d, k);
    res.json({ ok: true, day: d, kind: k });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
// 管理员备份接口：下载 SQLite 数据库文件（用于 Google Drive 自动备份）
// 需要 BACKUP_TOKEN 环境变量验证
app.get('/api/admin/backup', (req, res) => {
  const token = req.query.token || req.headers['x-backup-token'];
  if (!process.env.BACKUP_TOKEN || token !== process.env.BACKUP_TOKEN) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const dataDir = process.env.XH_DATA_DIR || path.join(__dirname, '..', 'data');
  const dbFile = process.env.XH_DB_FILE || 'xiaohe.sqlite';
  const dbPath = path.join(dataDir, dbFile);
  if (!fs.existsSync(dbPath)) {
    return res.status(404).json({ ok: false, error: 'no_db' });
  }
  // 关键修复：WAL 模式下，先把 WAL 合并到主库，否则备份会丢最近的数据
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (e) {
    console.error('[backup] WAL checkpoint 失败:', e.message);
  }
  res.download(dbPath, dbFile);
});

// 启动时从 Google Drive 恢复数据库（如果本地库是空的）
app.get('/', (req, res) => {
  if (!auth.verifyCookie(auth.getCookieValue(req))) {
    return res.redirect('/verify.html');
  }
  // 摸底诊断安排（总指挥2026-10-03）：j上线后，每次学习开头自动安排一段诊断，
  // 做完直接接着上课，3次学习完成3段。
  const diagNext = nextDiagnosticSection();
  if (diagNext) {
    return res.redirect('/diagnostic?form=A&section=' + diagNext);
  }
  // 学习地图首页（2026-10-11）：显示所有课程节点，孩子点进去上课。
  // "继续学习"按钮由前端按 localStorage 跳转到当前课。
  return res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// 下一段未完成的诊断（1/2/3），全部完成返回 null
function nextDiagnosticSection() {
  for (let s = 1; s <= 3; s++) {
    const row = db.prepare(
      "SELECT id FROM diagnostic_sessions WHERE form='A' AND section=? AND status='completed' LIMIT 1"
    ).get(s);
    if (!row) return s;
  }
  return null;
}

// 课程页：需验证（未验证跳到访问码页）
function lessonPage(req, res) {
  res.sendFile(path.join(__dirname, '..', 'public', 'lesson.html'));
}
// 课程页：需验证（未验证跳到访问码页，与 /lesson.html 同一逻辑，不再回 401 JSON 原文）
app.get('/lesson', (req, res, next) => {
  if (!auth.verifyCookie(auth.getCookieValue(req))) return res.redirect('/verify.html');
  next();
}, lessonPage);
app.get('/lesson.html', (req, res, next) => {
  if (!auth.verifyCookie(auth.getCookieValue(req))) return res.redirect('/verify.html');
  next();
}, lessonPage);
// 知识点掌握追踪（2026-10-03 P2）
app.get('/api/mastery', auth.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT knowledge_point, status FROM knowledge_mastery ORDER BY updated_at DESC').all();
  res.json({ ok: true, items: rows });
});

// 客户端错误上报（2026-10-03 k包）：页面脚本错误自动发到服务器日志，带设备信息
// 用于定位 C10 等设备上"按钮点不动"这类前端故障
app.post('/api/client-error', auth.requireAuth, (req, res) => {
  const { message, source, lineno, colno, stack, url, user_agent } = req.body || {};
  const ua = String(user_agent || req.headers['user-agent'] || '').slice(0, 500);
  try {
    db.prepare(`INSERT INTO client_errors(message, source, lineno, colno, stack, url, user_agent, created_at)
                VALUES(?,?,?,?,?,?,?,datetime('now'))`)
      .run(String(message || '').slice(0, 2000), String(source || '').slice(0, 500),
           Number(lineno) || 0, Number(colno) || 0,
           String(stack || '').slice(0, 4000), String(url || '').slice(0, 500), ua);
  } catch (e) {
    // 日志表写入失败不影响主流程
    console.error('[client-error] 写入失败:', e.message);
  }
  res.json({ ok: true });
});

// 摸底诊断页（2026-10-03 P2）：同样需要登录
app.get('/diagnostic', (req, res, next) => {
  if (!auth.verifyCookie(auth.getCookieValue(req))) return res.redirect('/verify.html');
  next();
}, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'diagnostic.html')));
app.get('/diagnostic.html', (req, res, next) => {
  if (!auth.verifyCookie(auth.getCookieValue(req))) return res.redirect('/verify.html');
  next();
}, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'diagnostic.html')));
// 我的进步页（2026-10-03 P2）：掌握追踪 + 错题本
app.get('/progress-page', (req, res, next) => {
  if (!auth.verifyCookie(auth.getCookieValue(req))) return res.redirect('/verify.html');
  next();
}, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'progress.html')));

// 音频：需验证后才能听
app.use('/audio', auth.requireAuth, express.static(path.join(__dirname, '..', 'audio')));

// 静态资源：验证页等公开；课程页走上面的鉴权路由
// 2026-10-12：HTML文件禁缓存，确保Elouise打开即看到最新版（不用清缓存）
app.use(express.static(path.join(__dirname, '..', 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.set('Pragma', 'no-cache');
    }
  }
}));

const PORT = process.env.PORT || 3101;
// 开机自动入库：空库或缺题时自动 seed，不依赖人工执行
// （2026-09-29 C10 事故：安装漏了 seed，作答提交 no_item）
seedReport = require('./seed').autoSeed();
for (const r of seedReport) {
  if (r.error) console.error(`[seed] ${r.lesson_id} 自动入库失败：${r.error}`);
  else if (r.seeded) console.log(`[seed] ${r.lesson_id} 自动入库 ${r.seeded} 道题`);
}
if (require.main === module) {
  // Render/云部署：允许用环境变量 ACCESS_CODE 直接设置访问码（免一次性口令流程）
  if (process.env.ACCESS_CODE && !auth.isSetupDone()) {
    auth.trySetupDirect(String(process.env.ACCESS_CODE));
    console.log('已用环境变量 ACCESS_CODE 设置访问码。');
  }
  const token = auth.ensureSetupToken();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`xiaohe-v2 listening on 0.0.0.0:${PORT}`);
    if (token) {
      // 一次性设置口令：写文件（仅本机可读），不打进日志；设置成功后自动删除
      const dataDir = process.env.XH_DATA_DIR || path.join(__dirname, '..', 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const fp = path.join(dataDir, 'setup_token.txt');
      fs.writeFileSync(fp, token + '\n', { mode: 0o600 });
      console.log('一次性设置口令已写入 data/setup_token.txt（仅本机可读），设置成功后自动删除。');
    }
  });
}
module.exports = app;
// 测试钩子（故事选择持久化）：纯函数与步骤下发，供 tests/story-choice.test.js 用
app.choiceHooks = { substituteChoices, publicStep, loadChoices };
// 测试钩子（真人老师式纠错 g 版）：反馈接地与预判匹配，供 tests/guided-never-stuck.test.js 用
app.guidedHooks = { expectValues, textHit, whenAllows, groundedSays, okAffirm,
  dimLabel, matchPredicted, showAnswerOf, guidedTrigger, guidedSteps, feedbackFor };
