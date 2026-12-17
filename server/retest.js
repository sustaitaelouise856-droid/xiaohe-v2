'use strict';
// 复测闭环（2026-10-03）：copied/看答案过 → 待复测 → 下次学习自动出同一知识点换材料复测题
// 零帮助独立答对才算解决。
// 每日闯关（2026-10-14）：每天开始前先做复测，画像驱动选题，通关记打卡
const db = require('./db.js');
const path = require('path');
const fs = require('fs');
const seed = require('./seed.js');

// 从历史 weakness_events（tag='看答案过'）回填复测队列
// h 上线前已存的记录也要能被读取
function backfillFromHistory() {
  try {
    const rows = db.prepare(`
      SELECT DISTINCT we.item_id, we.session_id
      FROM weakness_events we
      LEFT JOIN retest_queue rq ON rq.item_id = we.item_id
      WHERE we.tag = '看答案过' AND rq.id IS NULL
    `).all();
    let n = 0;
    for (const r of rows) {
      // 历史记录没有维度明细，用通用知识点标记
      db.prepare(`INSERT INTO retest_queue(item_id, knowledge_point, status, source_session)
        VALUES(?, 'general', 'pending', ?)`)
        .run(r.item_id, r.session_id || '');
      n++;
    }
    return n;
  } catch { return 0; }
}

// 不规则变化题（2026-10-14补画像）：bad/good/heavy 等特殊变化，孩子高频错
// 用于 backfillWrongToRetest 的知识点分类和 attempts.js 的弱点打标
const IRREGULAR_ITEMS = new Set([
  'u3-consolidate-v1-s3',  // bad → the worst（4连错）
  'u3-consolidate-v1-s6',  // good → the best
  'u3r2-v1-s20',           // bad → the worst
  'u3r2-v1-s19',           // interesting → the most interesting
  'review3-v1-s5',         // bad → worse
  'review3-v1-s10',        // heavy → the heaviest
  'review3-v1-s1',         // 认出 the best
]);
// 比较级专项（2026-10-14补画像）
const COMPARATIVE_ITEMS = new Set([
  'u3r5-v1-s22',   // A is more expensive than C but...
  'u3r3-v1-s20',   // the faster
]);

function classifyKnowledgePoint(itemId) {
  if (IRREGULAR_ITEMS.has(itemId)) return 'irregular';
  if (COMPARATIVE_ITEMS.has(itemId)) return 'comparative';
  return 'general';
}

// 从多次答错回填复测队列（2026-10-14补画像）
// 之前只有 copied（看答案过）进队列，普通 wrong 漏掉了（如 u3-consolidate s3 连错4次）
// 规则：同一题累计 2+ 次 wrong/wrong_retry 且不在 pending 队列 → 入队
function backfillWrongToRetest() {
  try {
    const rows = db.prepare(`
      SELECT a.item_id, COUNT(*) AS c, MAX(a.session_id) AS sid
      FROM attempts a
      LEFT JOIN retest_queue q ON q.item_id = a.item_id
      WHERE a.verdict IN ('wrong', 'wrong_retry') AND q.id IS NULL
      AND a.item_id NOT LIKE 'yw-%' AND a.item_id NOT LIKE 'sx%'
      AND a.session_id NOT LIKE '%quick-drill%'
      GROUP BY a.item_id
      HAVING c >= 2
    `).all();
    let n = 0;
    for (const r of rows) {
      const kp = classifyKnowledgePoint(r.item_id);
      db.prepare(`INSERT INTO retest_queue(item_id, knowledge_point, status, source_session)
        VALUES(?, ?, 'pending', ?)`)
        .run(r.item_id, kp, r.sid || '');
      n++;
    }
    return n;
  } catch { return 0; }
}

// 获取待复测列表（2026-10-20 Elouise 学科分离：只返回英语，语文 yw-/数学 sx 不混入）
function getPending() {
  try {
    return db.prepare(`
      SELECT id, item_id, knowledge_point, source_session, variant_item_id, created_at
      FROM retest_queue WHERE status = 'pending'
      AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'
      ORDER BY created_at
    `).all();
  } catch { return []; }
}

// 标记解决：复测题零帮助独立答对
function resolveRetest(itemId, knowledgePoint) {
  try {
    // 2026-10-16修：只按 item_id 匹配，不要求 knowledge_point 一致
    // （前端单题重做时只传 item_id，knowledge_point 对不上导致永远消不掉——Elouise 2026-10-16 报告阻塞性bug）
    const r = db.prepare(`
      UPDATE retest_queue SET status='resolved', resolved_at=datetime('now')
      WHERE item_id=? AND status='pending'
    `).run(itemId);
    if (r.changes > 0) return true;
    // 2026-10-16 21:35修：如果没有 pending 记录（比如只有1次wrong没进队列），直接插入一条 resolved
    // 否则错题本里永远消不掉——Elouise 21:32 报告"做了也不消失"
    // 2026-10-18修：先检查是否已有resolved，避免重复插入
    try {
      const existing = db.prepare(
        "SELECT id FROM retest_queue WHERE item_id=? AND status='resolved' LIMIT 1"
      ).get(itemId);
      if (!existing) {
        db.prepare(`
          INSERT INTO retest_queue(item_id, knowledge_point, status, resolved_at, source_session)
          VALUES(?, ?, 'resolved', datetime('now'), 'manual_resolve')
        `).run(itemId, knowledgePoint || 'general');
      }
      return true;
    } catch { return false; }
  } catch { return false; }
}

// 检查某题是否在待复测队列中（用于前端显示"复测题"标记）
function isPendingRetest(itemId) {
  try {
    const r = db.prepare(
      "SELECT id FROM retest_queue WHERE item_id=? AND status='pending' LIMIT 1"
    ).get(itemId);
    return !!r;
  } catch { return false; }
}

// 每日闯关选题（2026-10-14）：画像驱动，优先级：不规则变化 > 比较级 > 拼写 > 其他
// 返回 [{item_id, knowledge_point, priority, source}]
function selectDailyRetestItems(maxCount) {
  const max = Math.min(Math.max(Number(maxCount) || 8, 1), 12);
  try {
    // 候选1：retest_queue pending（已按知识点分类）
    // 2026-10-20 Elouise 学科分离：只选英语题，排除 yw-/sx
    const queued = db.prepare(`
      SELECT item_id, knowledge_point, created_at
      FROM retest_queue WHERE status = 'pending'
      AND item_id NOT LIKE 'yw-%' AND item_id NOT LIKE 'sx%'
    `).all();
    // 候选2：最近7天 weakness_events（去重，不在队列里的）
    const weak = db.prepare(`
      SELECT DISTINCT we.item_id, we.tag, MAX(we.created_at) AS last_at
      FROM weakness_events we
      LEFT JOIN retest_queue q ON q.item_id = we.item_id
      WHERE we.created_at >= datetime('now', '-7 days') AND q.id IS NULL
      AND we.item_id NOT LIKE 'yw-%' AND we.item_id NOT LIKE 'sx%'
      GROUP BY we.item_id
    `).all();

    const seen = new Set();
    const cands = [];
    const prioOf = (kp, tag) => {
      if (kp === 'irregular' || tag === '不规则变化') return 0;
      if (kp === 'comparative' || tag === '比较级') return 1;
      if (tag === '拼写') return 2;
      return 3;
    };
    for (const q of queued) {
      if (seen.has(q.item_id)) continue;
      seen.add(q.item_id);
      cands.push({ item_id: q.item_id, knowledge_point: q.knowledge_point || 'general',
        priority: prioOf(q.knowledge_point, null), created_at: q.created_at || '' });
    }
    for (const w of weak) {
      if (seen.has(w.item_id)) continue;
      seen.add(w.item_id);
      const kp = classifyKnowledgePoint(w.item_id);
      cands.push({ item_id: w.item_id, knowledge_point: kp,
        priority: prioOf(kp, w.tag), created_at: w.last_at || '' });
    }
    // 排序：优先级 > 知识点内按时间（旧的先，避免堆积）
    cands.sort((a, b) => (a.priority - b.priority) || (a.created_at < b.created_at ? -1 : 1));
    // 2026-10-18修：同优先级内随机打乱，避免每天题目顺序完全一样
    const result = [];
    let i = 0;
    while (i < cands.length && result.length < max) {
      const prio = cands[i].priority;
      const group = [];
      while (i < cands.length && cands[i].priority === prio) {
        group.push(cands[i++]);
      }
      // Fisher-Yates shuffle with daily seed
      const seed = new Date().toISOString().slice(0, 10);
      let h = 0;
      for (let k = 0; k < seed.length; k++) h = (h * 31 + seed.charCodeAt(k)) >>> 0;
      for (let k = group.length - 1; k > 0; k--) {
        h = (h * 1103515245 + 12345) >>> 0;
        const j = h % (k + 1);
        [group[k], group[j]] = [group[j], group[k]];
      }
      result.push(...group);
    }
    return result.slice(0, max);
  } catch { return []; }
}

// 课程升版后 item_id 版本号变化（如 u3r4-v1-s34 → u3r4-v2-s34），队列与弱点事件里的
// 旧版指针会成孤儿：孩子按当前版重做对了，旧版 pending 行消不掉、每日计数也不认。
// 本函数把 retest_queue 的 pending 行与 weakness_events 的 item_id 指针迁到当前版本
// （items 表同课同题步的最高版本；升版保步号、旧版 items 永不删除，故可安全对齐）。
// attempts（作答原始记录）与 resolved 历史行一律不动。幂等，可反复调用。
function normalizeRetestQueueVersions() {
  try {
    let movedQ = 0, movedW = 0, merged = 0;
    const currentId = (itemId) => {
      const m = /^(.+)-v(\d+)-s(\d+)$/.exec(itemId || '');
      if (!m) return null;
      const cur = db.prepare(
        'SELECT item_id FROM items WHERE lesson_id=? AND step_no=? ORDER BY version DESC LIMIT 1'
      ).get(m[1], Number(m[3]));
      return cur ? cur.item_id : null;
    };
    const pend = db.prepare("SELECT id, item_id FROM retest_queue WHERE status='pending'").all();
    for (const r of pend) {
      const cur = currentId(r.item_id);
      if (!cur || cur === r.item_id) continue;
      const clash = db.prepare(
        "SELECT id FROM retest_queue WHERE item_id=? AND status='pending' LIMIT 1"
      ).get(cur);
      if (clash) {
        db.prepare("UPDATE retest_queue SET status='resolved', resolved_at=datetime('now'), source_session='version_merge' WHERE id=?").run(r.id);
        merged++;
      } else {
        db.prepare('UPDATE retest_queue SET item_id=? WHERE id=?').run(cur, r.id);
        movedQ++;
      }
    }
    const weaks = db.prepare('SELECT DISTINCT item_id FROM weakness_events').all();
    for (const w of weaks) {
      const cur = currentId(w.item_id);
      if (!cur || cur === w.item_id) continue;
      db.prepare('UPDATE weakness_events SET item_id=? WHERE item_id=?').run(cur, w.item_id);
      movedW++;
    }
    if (movedQ || movedW || merged) {
      console.log(`[retest] version normalize: queue moved=${movedQ} merged=${merged} weakness moved=${movedW}`);
    }
    return movedQ + movedW + merged;
  } catch (e) { console.error('[retest] version normalize failed', e); return 0; }
}

// 从 item_id 反查原始 step 定义（格式如 u3r5-v1-s28）
const _lessonCache = {};
function loadOriginalStep(itemId) {
  try {
    const m = /^([a-z0-9-]+)-v\d+-s(\d+)$/i.exec(String(itemId || ''));
    if (!m) return null;
    const lid = m[1], snum = Number(m[2]);
    if (!_lessonCache[lid]) {
      const fp = path.join(seed.contentDir(), `lesson-${lid}.json`);
      if (!fs.existsSync(fp)) return null;
      _lessonCache[lid] = JSON.parse(fs.readFileSync(fp, 'utf-8'));
    }
    const lesson = _lessonCache[lid];
    const step = (lesson.steps || []).find(s => s.step === snum && (s.kind === 'mcq' || s.kind === 'short'));
    if (!step) return null;
    return { lessonId: lid, version: lesson.version || 1, step };
  } catch { return null; }
}

// 由原始 step 拼出一个复习步骤（每日闯关与 5 分钟快练共用）：
// 复用原始 step，标为复习题，step 序号重排；句子级 short 题转点词块拼句（2026-10-14）。
// salt 决定词块洗牌种子：每日闯关用固定盐（同一天同一题顺序一致），快练用随机盐（每组都不同）。
function buildReviewStep(it, n, salt) {
  const orig = loadOriginalStep(it.item_id);
  if (!orig) return null;
  const s = Object.assign({}, orig.step, {
    step: n,
    item_step: orig.step.step,  // 保留原始题号用于 item_id 生成
    review: true,
    daily_retest: false,
  });
  if (s.kind === 'short' && s.answer_text) {
    const words = String(s.answer_text).trim().split(/\s+/);
    if (words.length >= 4) {
      const shuffled = words.slice();
      const seedNum = salt;
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = (seedNum * (i + 1) + i * 13) % (i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      if (shuffled.join(' ') === words.join(' ') && shuffled.length > 1) {
        [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
      }
      s.kind = 'chunk';
      s.chunks = shuffled;
      s.task = '点词块拼出英文句子。';
    }
  }
  return { origLessonId: orig.lessonId, origVersion: orig.version, step: s,
    knowledge_point: it.knowledge_point };
}

// 生成每日闯关的步骤列表（供 /api/lesson?lesson=daily-retest）
function generateDailyRetest() {
  const items = selectDailyRetestItems(8);
  const steps = [];
  let n = 0;
  for (const it of items) {
    const built = buildReviewStep(it, ++n, n * 7919 + it.item_id.length);
    if (!built) { n--; continue; }
    built.step.daily_retest = true;
    steps.push(built);
  }
  return { steps, total: steps.length };
}

// 按指定 item_id 清单生成每日闯关步骤（2026-12-17 计数统一修）：
// 闯关轮次必须与面板/门禁的“今日还剩”清单同源同数——之前 generateDailyRetest
// 从 pending+weakness 回填池选题且上限写死 8，出现面板 7 道、闯关 8 步（s49 回填题），
// 以及昨晚面板 10 道、闯关一轮 8 道。清单由 index.js getTodayMistakes().remaining 给。
function generateDailyRetestFromItems(itemIds) {
  const steps = [];
  let n = 0;
  for (const itemId of (itemIds || [])) {
    const it = { item_id: itemId, knowledge_point: classifyKnowledgePoint(itemId) };
    const built = buildReviewStep(it, ++n, n * 7919 + itemId.length);
    if (!built) { n--; continue; }
    built.step.daily_retest = true;
    steps.push(built);
  }
  return { steps, total: steps.length };
}

// 5 分钟快练（2026-11-11 Elouise 批准，试 3–4 晚）：10 道题，错题 + 复习题混着来。
// 复习题只取"已学过、已答过"的英语正课题（有作答记录才入选），保证两点：
// ① 不剧透未开的新课（u7r5 这类没做过的课没有作答记录，天然进不来）；② 题目是复习，不是新学。
// 今天已做过的题、待复测队列里的题不再重复出；每组现取现洗，同一天两组题目也不同。
function selectQuickDrillReviewItems(need, excludeIds) {
  const n = Math.min(Math.max(Number(need) || 0, 0), 10);
  if (!n) return [];
  try {
    const rows = db.prepare(`
      SELECT i.item_id, MAX(a.created_at) AS last_at
      FROM items i JOIN attempts a ON a.item_id = i.item_id
      WHERE i.kind IN ('mcq', 'short')
      AND (i.lesson_id GLOB 'u[1-8]r[0-9]' OR i.lesson_id GLOB 'u[1-8]r[0-9][0-9]')
      AND i.item_id NOT IN (SELECT item_id FROM retest_queue WHERE status = 'pending')
      AND NOT EXISTS (
        SELECT 1 FROM attempts b WHERE b.item_id = i.item_id
        AND date(b.created_at, '+8 hours') = date('now', '+8 hours')
      )
      GROUP BY i.item_id
      ORDER BY last_at ASC
    `).all();
    const excluded = excludeIds || new Set();
    const pool = rows.filter(r => !excluded.has(r.item_id));
    // Fisher-Yates 洗牌（每组随机取，不按时间全取最旧的，避免天天同一批）
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, n).map(r => ({ item_id: r.item_id,
      knowledge_point: classifyKnowledgePoint(r.item_id) }));
  } catch { return []; }
}

function generateQuickDrill() {
  const mistakes = selectDailyRetestItems(5);
  const used = new Set(mistakes.map(m => m.item_id));
  let review = selectQuickDrillReviewItems(10 - mistakes.length, used);
  let picked = mistakes.concat(review);
  if (picked.length < 10) {
    // 错题不够 5 道、复习题也不够时，再从当日的错题候选里补（不重复）
    const more = selectDailyRetestItems(10).filter(m => !used.has(m.item_id));
    for (const m of more) {
      if (picked.length >= 10) break;
      picked.push(m);
      used.add(m.item_id);
    }
  }
  // 错题与复习题打散混排，不让孩子一眼看出哪几道是错题
  for (let i = picked.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [picked[i], picked[j]] = [picked[j], picked[i]];
  }
  const steps = [];
  let n = 0;
  for (const it of picked) {
    const built = buildReviewStep(it, ++n, Math.floor(Math.random() * 1000000000));
    if (!built) { n--; continue; }
    built.step.quick_drill = true;
    steps.push(built);
  }
  return { steps, total: steps.length };
}

module.exports = { backfillFromHistory, backfillWrongToRetest, normalizeRetestQueueVersions, getPending, resolveRetest, isPendingRetest, IRREGULAR_ITEMS, COMPARATIVE_ITEMS, classifyKnowledgePoint, selectDailyRetestItems, generateDailyRetest, generateDailyRetestFromItems, generateQuickDrill, loadOriginalStep };
