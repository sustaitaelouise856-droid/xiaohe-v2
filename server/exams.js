// 单元测验卷后端（2026-10-12）
// 解锁逻辑：完成该单元全部5节课 → 解锁测验卷
const fs = require('fs');
const path = require('path');

let db = null;
function setDb(d) { db = d; }

function loadExamRaw(id) {
  const p = path.join(__dirname, '..', 'content', 'exams', id + '.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// 加载试卷JSON（去掉答案，供前端）
function getExam(id) {
  try {
    const exam = loadExamRaw(id);
    // 深拷贝并去掉答案
    const pub = JSON.parse(JSON.stringify(exam));
    pub.sections.forEach(sec => sec.parts.forEach(part => {
      part.questions.forEach(q => { delete q.answer; });
    }));
    return { ok: true, exam: pub };
  } catch (e) {
    return { ok: false, error: 'not_found' };
  }
}

// 检查单元是否完成（2026-10-12修）：全部正课 p1_done+p2_done 都为1才算
// 之前只查"有无作答记录"，点开一节课就算完成，是错的
// 2026-12-15 U2 重建：U2 是15节（exam-u2 旧广播站卷内容是否还适用待定，
// 先保证解锁口径不提前：15节没学完不解锁）；U2 另须本轮完成（updated_at>=2026-12-13），
// 旧轮次 r1-r5 完成不能解锁。部署时须先重置 u2r1-r5 的 lesson_state（见 runbook）。
function isUnitDone(unit) {
  try {
    const lessons = [];
    const count = (unit === 1 || unit === 2) ? 15 : 5;
    for (let r = 1; r <= count; r++) lessons.push(`u${unit}r${r}`);
    const placeholders = lessons.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT lesson_id, p1_done, p2_done, updated_at FROM lesson_state
      WHERE lesson_id IN (${placeholders})
    `).all(...lessons);
    const doneMap = {};
    rows.forEach(r => {
      let done = (r.p1_done === 1 && r.p2_done === 1);
      if (done && unit === 2) {
        const day = r.updated_at ? new Date(new Date(String(r.updated_at).replace(' ', 'T') + 'Z').getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10) : null;
        done = !!day && day >= '2026-12-13';
      }
      doneMap[r.lesson_id] = done;
    });
    return lessons.every(l => doneMap[l] === true);
  } catch { return false; }
}

// 获取所有测验卷的解锁状态
function getExamList() {
  const units = [2, 3, 4, 5, 6];
  const unitNames = { 2: 'Amazing numbers', 3: 'Computers', 4: 'Inventions', 5: '教育交流', 6: '古代故事' };
  return units.map(u => {
    const id = `exam-u${u}`;
    const examPath = path.join(__dirname, '..', 'content', 'exams', id + '.json');
    const exists = fs.existsSync(examPath);
    const unlocked = exists && isUnitDone(u);
    // 取最高分
    let best = null;
    try {
      const r = db.prepare(`SELECT MAX(score) as m FROM exam_scores WHERE exam_id=?`).get(id);
      if (r && r.m != null) best = r.m;
    } catch {}
    return { id, unit: u, name: unitNames[u] || `Unit ${u}`, exists, unlocked, best_score: best };
  });
}

// ===== 单题判分核心（2026-10-22 抽出，整卷判分与课程式逐题判分共用同一逻辑，保证口径一致）=====
// 计分口径与 2026-10-12 原 gradeExam 逐字一致：
// - choice：选项索引（或选项文本）与 q.answer 比对
// - fill：normalize（转小写/去标点/折叠空白）后比对：与 answer/accept 全等给满分；
//   整句作答按词边界包含 answer/accept 的归一形也给满分（2026-10-23 宽容口径，见 gradeQuestion）；
//   2026-10-22 起（Elouise 授权"发现问题直接解决"）：q.accept（等价答案列表）一并参与判分，
//   学生写出任一等价写法（如 Sat. / book sale / 2.5 hours）同样给分。此前 accept 根本不被判分认，
//   五卷共有数十条等价写法会被判错（统计见 exams-full-audit-report.md）。
// - speak/writing：不自动给分，标 pending（老师批改）
// 返回 { got, pending, objective }（objective=是否计入客观题总分，与原口径一致：仅 choice/fill）
function gradeQuestion(q, given) {
  let got = 0;
  if (q.type === 'choice') {
    let g = given;
    if (typeof g === 'string' && q.options && q.options.includes(g)) g = q.options.indexOf(g);
    if (Number(g) === Number(q.answer)) got = q.score;
    return { got, pending: false, objective: true };
  }
  if (q.type === 'fill') {
    // 2026-10-23 宽容判分（简答只看关键信息，项目既定口径）：normalize 转小写、去标点、折叠空白后
    // ① 与 answer/accept 全等 → 满分；② 整句作答按词边界包含 answer/accept 的归一形 → 满分
    // （如问 When 答 "By Zhang Heng in 132 AD."、问 What for 答整句，均含关键信息，不再判 0）。
    // 防误判：归一形长度 <2 的候选（单个字母/数字）只允许全等，不走包含。
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();
    const g = norm(given);
    if (g !== '') {
      const cands = [];
      (Array.isArray(q.answer) ? q.answer : [q.answer]).forEach(a => cands.push(norm(a)));
      if (Array.isArray(q.accept)) q.accept.forEach(a => cands.push(norm(a)));
      const list = cands.filter(a => a !== '');
      if (list.some(a => g === a)) {
        got = q.score;
      } else {
        const padded = ' ' + g + ' ';
        if (list.some(a => a.length >= 2 && padded.includes(' ' + a + ' '))) got = q.score;
      }
    }
    return { got, pending: false, objective: true };
  }
  if (q.type === 'speak' || q.type === 'writing') {
    return { got: 0, pending: true, objective: false };
  }
  return { got: 0, pending: false, objective: false };
}

// 服务端判分（2026-10-12修）：前端只传原始答案，答案不出前端
// 返回 {score, total_objective, pending, detail}
// speak/writing 标 pending，不给假分
function gradeExam(exam_id, answers) {
  try {
    const exam = loadExamRaw(exam_id);
    const ansMap = answers || {};
    let score = 0, total_objective = 0;
    const detail = [], pending = [];
    exam.sections.forEach(sec => sec.parts.forEach(part => {
      part.questions.forEach((q, qi) => {
        const qid = sec.id + '-' + part.id + '-' + qi;
        const given = ansMap[qid];
        const r = gradeQuestion(q, given);
        let status = 'auto';
        if (r.pending) {
          status = 'pending';
          pending.push({ qid, type: q.type, max: q.score, num: q.num });
        } else if (r.objective) {
          total_objective += q.score;
        }
        score += r.got;
        // 2026-10-23：detail 附 answer（正确答案展示文本），供交卷后逐题回顾；判分完成后才生成，不泄未答题
        detail.push({ qid, num: q.num, type: q.type, given: given ?? null, got: r.got, max: q.score, status, answer: r.pending ? null : answerDisplay(q) });
      });
    }));
    return { ok: true, score, total_objective, pending, detail };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 保存成绩（含原始答案，供家长查阅写作/口语）
function saveScore(exam_id, score, detail, answers) {
  try {
    db.prepare(`
      INSERT INTO exam_scores (exam_id, score, detail_json, answers_json, created_at)
      VALUES (?, ?, ?, ?, datetime('now'))
    `).run(exam_id, score, JSON.stringify(detail || []), JSON.stringify(answers || {}));
    return true;
  } catch (e) {
    console.error('[exams] saveScore', e.message);
    return false;
  }
}

function initTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS exam_scores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        exam_id TEXT NOT NULL,
        score REAL NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_exam_scores_exam ON exam_scores(exam_id);
    `);
    // 2026-10-12加：存原始答案
    try { db.exec(`ALTER TABLE exam_scores ADD COLUMN answers_json TEXT`); } catch {}
    regradeStoredScores();
  } catch (e) { console.error('[exams] initTable', e.message); }
}

// 已存成绩按当前判分规则回算（2026-10-23，Elouise 批准）：判分口径修订后，
// 用存档的原始答案重新判分，分数/detail 与现行口径不一致才更新；幂等，判分确定性保证收敛。
// 回算必须叠加已批改的主观分（口语 exam_speech / 作文 exam_writing_grades），
// 否则每次重启都会把老师回填的分数冲回 pending —— 与 applySubjectiveGrades 共用 recomputeRowScore。
function regradeStoredScores() {
  try {
    const rows = db.prepare(`SELECT id, exam_id, score, detail_json, answers_json FROM exam_scores`).all();
    for (const row of rows) {
      const r = recomputeRowScore(row);
      if (!r) continue;
      const newDetail = JSON.stringify(r.detail);
      if (r.score !== row.score || newDetail !== (row.detail_json || '')) {
        db.prepare(`UPDATE exam_scores SET score = ?, detail_json = ? WHERE id = ?`)
          .run(r.score, newDetail, row.id);
        console.log('[exams] regrade', row.exam_id, 'id=' + row.id, row.score, '->', r.score);
      }
    }
  } catch (e) { console.error('[exams] regradeStoredScores', e.message); }
}

// 查一条主观题 detail 的已批改分数：speak 查 exam_speech、writing 查 exam_writing_grades，
// score 非 NULL 才算已批。批改表可能尚未建（initTable 的回算早于 initSpeechTable/initWritingTable
// 的首次建表时序），查询失败按"无批改"处理。
function subjectiveGradeOf(exam_id, d) {
  try {
    if (d.type === 'speak') {
      const g = db.prepare(`SELECT score, note FROM exam_speech WHERE exam_id=? AND qid=?`).get(exam_id, d.qid);
      if (g && g.score != null) return g;
    } else if (d.type === 'writing') {
      const g = db.prepare(`SELECT score, note FROM exam_writing_grades WHERE exam_id=? AND qid=?`).get(exam_id, d.qid);
      if (g && g.score != null) return g;
    }
  } catch {}
  return null;
}

// 共用重算（回算与批改回填同一口径）：用存档答案走 gradeExam 得基础 detail，
// 再叠加已批改的主观分——命中条目覆盖 got、status 改 'graded'、附老师评语 note；
// score 为全部 detail 的 got 合计（两位小数，避免浮点尘）。答案缺失/损坏或判分失败返回 null。
function recomputeRowScore(row) {
  if (!row.answers_json) return null;
  let answers = null;
  try { answers = JSON.parse(row.answers_json); } catch { return null; }
  const r = gradeExam(row.exam_id, answers);
  if (!r.ok) return null;
  const detail = r.detail || [];
  for (const d of detail) {
    const g = subjectiveGradeOf(row.exam_id, d);
    if (g) { d.got = g.score; d.status = 'graded'; d.note = g.note; }
  }
  const score = Math.round(detail.reduce((sum, d) => sum + (Number(d.got) || 0), 0) * 100) / 100;
  return { score, detail };
}

// 主观题批改回填（2026-10-23，Elouise 定：主观题全部由 Muse 判分、批完回填卷面总分）：
// 取该卷最新一条成绩行，按"重算+叠加"刷新 score/detail_json；与存量一致则不动（幂等）。
// 批改给分、录音重录清批改、交卷落库后都调它，保证成绩行始终反映最新批改状态。
function applySubjectiveGrades(exam_id) {
  try {
    const row = db.prepare(`SELECT id, exam_id, score, detail_json, answers_json FROM exam_scores WHERE exam_id=? ORDER BY id DESC LIMIT 1`).get(exam_id);
    if (!row) return { ok: true, applied: false };
    const r = recomputeRowScore(row);
    if (!r) return { ok: true, applied: false };
    const newDetail = JSON.stringify(r.detail);
    if (r.score !== row.score || newDetail !== (row.detail_json || '')) {
      db.prepare(`UPDATE exam_scores SET score = ?, detail_json = ? WHERE id = ?`).run(r.score, newDetail, row.id);
      console.log('[exams] backfill', exam_id, 'id=' + row.id, row.score, '->', r.score);
      return { ok: true, applied: true, score: r.score };
    }
    return { ok: true, applied: false, score: r.score };
  } catch (e) {
    console.error('[exams] applySubjectiveGrades', e.message);
    return { ok: false, error: e.message };
  }
}

// 读最新一条成绩行（交卷响应在回填生效后以存档为准）
function getLatestScore(exam_id) {
  try {
    const row = db.prepare(`SELECT id, score, detail_json FROM exam_scores WHERE exam_id=? ORDER BY id DESC LIMIT 1`).get(exam_id);
    if (!row) return { ok: false, error: 'not_found' };
    let detail = [];
    try { detail = JSON.parse(row.detail_json || '[]'); } catch {}
    return { ok: true, id: row.id, score: row.score, detail };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ===== 课程式（一题一屏）支持（2026-10-22，Elouise 拍板：立即反馈，先只转 exam-u2 试水）=====
// 只有名单内的卷子启用逐题判分+进度续答；其他卷仍走一页式整卷提交，行为不变。
const COURSE_STYLE_EXAMS = new Set(['exam-u2']);
function isCourseStyle(exam_id) { return COURSE_STYLE_EXAMS.has(String(exam_id)); }

// 按 qid（secId-partId-题序，与整卷判分同一构造规则）定位题目
function findQuestion(exam, qid) {
  let found = null;
  exam.sections.forEach(sec => sec.parts.forEach(part => {
    part.questions.forEach((q, qi) => {
      if (sec.id + '-' + part.id + '-' + qi === qid) found = q;
    });
  }));
  return found;
}

// 正确答案的展示文本（只在该题已作答后才下发，不泄未答题答案）
function answerDisplay(q) {
  if (q.type === 'choice') {
    const i = Number(q.answer);
    return { letter: 'ABCD'[i] || '', text: (q.options && q.options[i]) || '' };
  }
  if (q.type === 'fill') {
    return { text: Array.isArray(q.answer) ? q.answer.join(' / ') : String(q.answer) };
  }
  return null;
}

// 逐题判分（课程式立即反馈用）：与 gradeExam 共用 gradeQuestion，口径一致
// 返回 { ok, got, max, result: 'correct'|'wrong'|'pending', answer_display, material }
function gradeOne(exam_id, qid, given) {
  try {
    if (!isCourseStyle(exam_id)) return { ok: false, error: 'not_course_style' };
    const exam = loadExamRaw(exam_id);
    const q = findQuestion(exam, qid);
    if (!q) return { ok: false, error: 'unknown_qid' };
    const r = gradeQuestion(q, given);
    return {
      ok: true,
      got: r.got,
      max: q.score,
      result: r.pending ? 'pending' : (r.got === q.score ? 'correct' : 'wrong'),
      answer_display: answerDisplay(q),
      material: q.dialogue || null,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function initProgressTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS exam_progress (
        exam_id TEXT NOT NULL,
        qid TEXT NOT NULL,
        given_json TEXT,
        got REAL NOT NULL DEFAULT 0,
        result TEXT NOT NULL DEFAULT 'wrong',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (exam_id, qid)
      );
      CREATE TABLE IF NOT EXISTS exam_drafts (
        exam_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        elapsed_sec INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
  } catch (e) { console.error('[exams] initProgressTable', e.message); }
}

// 保存一题答案（课程式逐题提交）：判分后落库，支撑中途退出再回来续答
function saveAnswer(exam_id, qid, given, elapsedSec) {
  const g = gradeOne(exam_id, qid, given);
  if (!g.ok) return g;
  try {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    db.prepare(`
      INSERT INTO exam_progress (exam_id, qid, given_json, got, result, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(exam_id, qid) DO UPDATE SET given_json=excluded.given_json, got=excluded.got, result=excluded.result, updated_at=excluded.updated_at
    `).run(exam_id, qid, JSON.stringify(given ?? null), g.got, g.result, now);
    const el = Math.max(0, Math.floor(Number(elapsedSec) || 0));
    db.prepare(`
      INSERT INTO exam_drafts (exam_id, started_at, elapsed_sec, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(exam_id) DO UPDATE SET elapsed_sec=MAX(exam_drafts.elapsed_sec, excluded.elapsed_sec), updated_at=excluded.updated_at
    `).run(exam_id, now, el, now);
    return g;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 读取进度（续答用）：只对已答题附带正确答案展示，未答题不下发任何答案信息
function getProgress(exam_id) {
  try {
    if (!isCourseStyle(exam_id)) return { ok: true, progress: null };
    const draft = db.prepare(`SELECT started_at, elapsed_sec FROM exam_drafts WHERE exam_id=?`).get(exam_id);
    if (!draft) return { ok: true, progress: null };
    const exam = loadExamRaw(exam_id);
    const rows = db.prepare(`SELECT qid, given_json, got, result FROM exam_progress WHERE exam_id=?`).all(exam_id);
    const answers = {};
    rows.forEach(r => {
      const q = findQuestion(exam, r.qid);
      let given = null;
      try { given = JSON.parse(r.given_json); } catch {}
      answers[r.qid] = {
        given, got: r.got, max: q ? q.score : 0, result: r.result,
        answer_display: q ? answerDisplay(q) : null,
        material: q ? (q.dialogue || null) : null,
      };
    });
    return { ok: true, progress: { started_at: draft.started_at, elapsed_sec: draft.elapsed_sec, answers } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 取进度里的原始答案（交卷时以服务端存档为准合并，防止前端状态丢失导致漏题）
function getProgressAnswers(exam_id) {
  try {
    const rows = db.prepare(`SELECT qid, given_json FROM exam_progress WHERE exam_id=?`).all(exam_id);
    const out = {};
    rows.forEach(r => { try { out[r.qid] = JSON.parse(r.given_json); } catch {} });
    return out;
  } catch { return {}; }
}

// 交卷成功后清进度（成绩已进 exam_scores，进度使命完成）
function clearProgress(exam_id) {
  try {
    db.prepare(`DELETE FROM exam_progress WHERE exam_id=?`).run(exam_id);
    db.prepare(`DELETE FROM exam_drafts WHERE exam_id=?`).run(exam_id);
    return true;
  } catch { return false; }
}

// ===== 口语录音留存 + 分期批改（2026-10-23，Elouise 定）=====
// 旧机制只记 given='recorded'、录音本体直接丢弃，口语 15 分永远批不了。
// 录音以 BLOB 存进 SQLite（Render 免费版磁盘临时、重启即丢，只有进库才能被
// 每 5 分钟的 Google Drive 备份链带走）。批改分存 exam_speech，并经
// applySubjectiveGrades 回填卷面总分（gradeExam 本身对 speak 仍标 pending，
// 回填层负责叠加，判分核心口径不变）。
function initSpeechTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS exam_speech (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        exam_id TEXT NOT NULL,
        qid TEXT NOT NULL,
        mime TEXT,
        audio BLOB NOT NULL,
        duration_sec REAL,
        created_at TEXT NOT NULL,
        score REAL,
        note TEXT,
        graded_at TEXT,
        UNIQUE(exam_id, qid)
      );
    `);
  } catch (e) { console.error('[exams] initSpeechTable', e.message); }
}

// 查某道 speak 题的满分（批改分数上限用）；题目不存在或非 speak 返回 null
function speechMax(exam_id, qid) {
  try {
    const exam = loadExamRaw(exam_id);
    const q = findQuestion(exam, qid);
    if (!q || q.type !== 'speak') return null;
    return q.score;
  } catch { return null; }
}

// 保存/覆盖一段录音：同 exam_id+qid 重录覆盖旧行，并清空批改（score/note/graded_at），
// 因为旧批改是对着旧录音给的，新录音必须重新批。
function saveSpeech(exam_id, qid, mime, audioBuf, durationSec) {
  try {
    if (speechMax(exam_id, qid) == null) return { ok: false, error: 'unknown_speak_qid' };
    db.prepare(`
      INSERT INTO exam_speech (exam_id, qid, mime, audio, duration_sec, created_at, score, note, graded_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'), NULL, NULL, NULL)
      ON CONFLICT(exam_id, qid) DO UPDATE SET
        mime=excluded.mime, audio=excluded.audio, duration_sec=excluded.duration_sec,
        created_at=excluded.created_at, score=NULL, note=NULL, graded_at=NULL
    `).run(exam_id, qid, mime || null, audioBuf, durationSec == null ? null : durationSec);
    const row = db.prepare(`SELECT id FROM exam_speech WHERE exam_id=? AND qid=?`).get(exam_id, qid);
    // 重录已清掉旧批改：该卷若已有成绩行，同步回填让总分回落到 pending 口径，保持一致
    applySubjectiveGrades(exam_id);
    return { ok: true, id: row ? row.id : null };
  } catch (e) {
    console.error('[exams] saveSpeech', e.message);
    return { ok: false, error: e.message };
  }
}

// 批改列表（不含 BLOB 本体，只给大小）：未批改排前面，其次按新近排序
function listSpeech() {
  try {
    const rows = db.prepare(`
      SELECT id, exam_id, qid, mime, length(audio) AS size, duration_sec,
             created_at, score, note, graded_at
      FROM exam_speech
      ORDER BY (graded_at IS NOT NULL) ASC, id DESC
    `).all();
    return { ok: true, list: rows };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 取一段录音本体（管理端试听用）
function getSpeechAudio(id) {
  try {
    const row = db.prepare(`SELECT mime, audio FROM exam_speech WHERE id=?`).get(Number(id) || 0);
    if (!row) return { ok: false, error: 'not_found' };
    return { ok: true, mime: row.mime || 'application/octet-stream', audio: row.audio };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 写入批改结果：分数必须在 0..该题满分 之间；查不到题目满分时兜底上限 20（cap_source='fallback' 注明）
function gradeSpeech(id, score, note) {
  try {
    const row = db.prepare(`SELECT exam_id, qid FROM exam_speech WHERE id=?`).get(Number(id) || 0);
    if (!row) return { ok: false, error: 'not_found' };
    const sc = Number(score);
    if (!isFinite(sc)) return { ok: false, error: 'bad_score' };
    let max = speechMax(row.exam_id, row.qid);
    let capSource = 'exam';
    if (max == null) { max = 20; capSource = 'fallback'; }
    if (sc < 0 || sc > max) return { ok: false, error: 'score_out_of_range', max };
    db.prepare(`UPDATE exam_speech SET score=?, note=?, graded_at=datetime('now') WHERE id=?`)
      .run(sc, note == null ? null : String(note).slice(0, 2000), Number(id));
    // 批完回填卷面总分（该卷最新一条成绩行）
    const ap = applySubjectiveGrades(row.exam_id);
    return { ok: true, id: Number(id), score: sc, max, cap_source: capSource, total: ap && ap.ok ? ap.score : undefined, backfilled: !!(ap && ap.applied) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ===== 作文分期批改（2026-10-23，Elouise 定：主观题全部由 Muse 判分、批完回填总分）=====
// 作文没有录音本体要存，孩子原文已在 exam_scores.answers_json 里；批改行单独存
// exam_writing_grades（按 exam_id+qid 唯一定位），与 exam_speech 同一套模式：
// 老师拉待批列表 → 逐篇给分写评语 → applySubjectiveGrades 回填卷面总分。
// 不开页面录分入口（防孩子自改分），批改只走管理端 token 接口。
function initWritingTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS exam_writing_grades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        exam_id TEXT NOT NULL,
        qid TEXT NOT NULL,
        score REAL,
        note TEXT,
        graded_at TEXT,
        UNIQUE(exam_id, qid)
      );
    `);
  } catch (e) { console.error('[exams] initWritingTable', e.message); }
}

// 查某道 writing 题的满分；题目不存在或非 writing 返回 null
function writingMax(exam_id, qid) {
  try {
    const exam = loadExamRaw(exam_id);
    const q = findQuestion(exam, qid);
    if (!q || q.type !== 'writing') return null;
    return q.score;
  } catch { return null; }
}

// 待批改作文列表：各卷最新一条成绩行里的 writing 题，带她的作文全文与已有批改，未批排前
function listWritingPending() {
  try {
    const rows = db.prepare(`
      SELECT s.id, s.exam_id, s.answers_json, s.created_at FROM exam_scores s
      WHERE s.id = (SELECT MAX(id) FROM exam_scores WHERE exam_id = s.exam_id)
    `).all();
    const out = [];
    for (const row of rows) {
      let exam = null;
      try { exam = loadExamRaw(row.exam_id); } catch { continue; }
      let answers = {};
      try { answers = JSON.parse(row.answers_json || '{}'); } catch {}
      exam.sections.forEach(sec => sec.parts.forEach(part => {
        part.questions.forEach((q, qi) => {
          if (q.type !== 'writing') return;
          const qid = sec.id + '-' + part.id + '-' + qi;
          let g = null;
          try { g = db.prepare(`SELECT score, note, graded_at FROM exam_writing_grades WHERE exam_id=? AND qid=?`).get(row.exam_id, qid); } catch {}
          out.push({
            exam_id: row.exam_id, qid, num: q.num, max: q.score,
            text: answers[qid] == null ? '' : String(answers[qid]),
            score: g ? g.score : null, note: g ? g.note : null, graded_at: g ? g.graded_at : null,
            submitted_at: row.created_at,
          });
        });
      }));
    }
    out.sort((a, b) => (a.graded_at ? 1 : 0) - (b.graded_at ? 1 : 0) || (a.exam_id < b.exam_id ? -1 : a.exam_id > b.exam_id ? 1 : 0));
    return { ok: true, list: out };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 给一篇作文写批改分数与评语：校验 qid 是该卷真实 writing 题、0<=score<=满分 →
// upsert 批改行 → 回填该卷总分
function gradeWriting(exam_id, qid, score, note) {
  try {
    const max = writingMax(exam_id, qid);
    if (max == null) return { ok: false, error: 'unknown_writing_qid' };
    const sc = Number(score);
    if (!isFinite(sc)) return { ok: false, error: 'bad_score' };
    if (sc < 0 || sc > max) return { ok: false, error: 'score_out_of_range', max };
    db.prepare(`
      INSERT INTO exam_writing_grades (exam_id, qid, score, note, graded_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(exam_id, qid) DO UPDATE SET score=excluded.score, note=excluded.note, graded_at=excluded.graded_at
    `).run(exam_id, qid, sc, note == null ? null : String(note).slice(0, 2000));
    const ap = applySubjectiveGrades(exam_id);
    return { ok: true, exam_id, qid, score: sc, max, total: ap && ap.ok ? ap.score : undefined, backfilled: !!(ap && ap.applied) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { setDb, getExam, getExamList, saveScore, initTable, isUnitDone, gradeExam, isCourseStyle, gradeOne, initProgressTable, saveAnswer, getProgress, getProgressAnswers, clearProgress, initSpeechTable, saveSpeech, listSpeech, getSpeechAudio, gradeSpeech, initWritingTable, listWritingPending, gradeWriting, applySubjectiveGrades, getLatestScore };
