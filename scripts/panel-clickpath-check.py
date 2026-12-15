#!/usr/bin/env python3
"""面板点击路径回归检查（2026-12-15 事故：面板两行 href 指 /progress.html，
他点进去没有错题入口、新课又锁着，整晚没课上）。
逐行跟随 /api/plan-view today_items/carry_over 的 href，断言：
- HTTP 200；
- 落点页真的能做这件事（课页有步骤/题目、错题页有题、练习页有题、听力页有条目）；
  落在统计/地图页无可做任务 = FAIL；
- 新课被门禁锁时，错题行必须直达错题题（解锁路径可做），锁定行文案说清怎么开锁。
用法: python3 scripts/panel-clickpath-check.py [--base http://192.220.55.97] [--day YYYY-MM-DD]
退出码非 0 = 有行死链，禁止上线/必须当晚修。
"""
import argparse, datetime, json, re, sys, urllib.request, urllib.error

def fetch(base, path):
    req = urllib.request.Request(base + path, headers={'User-Agent': 'panel-clickpath-check'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.read().decode('utf-8', 'ignore')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8', 'ignore')
    except Exception as e:
        return 0, str(e)

# 落点页"能做事"的证据：题目/选项/输入/播放等可交互任务标记
TASK_MARKERS = [
    r'class="[^"]*(?:option|choice|question|quiz|card)[^"]*"',
    r'<button[^>]*>[^<]*(?:提交|发送|开始|下一|播放|听|答)',
    r'<input[^>]+type="(?:text|radio|checkbox)"',
    r'<textarea',
    r'data-qid|practice_progress|/api/attempt|/api/practice',
    r'<audio|speechSynthesis|playAudio',
]
STATS_ONLY = [r'我的进步', r'学习地图', r'成长']

def page_affords_task(base, href, body):
    """返回 (ok, 说明)。课页走 /api/lesson 验步骤；静态页验任务标记。"""
    m = re.search(r'[?&]lesson=([^&]+)', href)
    if m:
        lid = m.group(1)
        st, txt = fetch(base, '/api/lesson?lesson=' + lid)
        if st == 403 and 'lesson_locked' in txt:
            return False, f'课 {lid} 被门禁锁（403 lesson_locked），面板行不该把他送到锁着的课'
        if st != 200:
            return False, f'/api/lesson?lesson={lid} 返回 {st}'
        try:
            d = json.loads(txt)
            steps = d.get('steps') or []
            gradable = [s for s in steps if s.get('kind') in ('mcq', 'short', 'chunk', 'choice', 'fill') or s.get('stem') or s.get('options')]
            if steps and gradable:
                return True, f'课 {lid} {len(steps)} 步、{len(gradable)} 步有题'
            return False, f'课 {lid} 无可做题目（steps={len(steps)}）'
        except Exception as e:
            return False, f'课 {lid} 响应不可解析: {e}'
    # 统计/地图/计划页永远不算"能做这件事"（JS 模板里的按钮字样会骗过标记检查，
    # 2026-12-15 progress.html 正是这样混过去的）；任务行必须直达任务页本身
    path_only = href.split('?')[0].split('#')[0]
    if path_only in ('/progress.html', '/growth.html', '/', '/index.html', '/map.html', '/plan.html', '/settings.html'):
        return False, f'落在 {path_only} 统计/地图页，没有可做的任务（死链）'
    hits = [p for p in TASK_MARKERS if re.search(p, body)]
    if hits:
        return True, f'页面含任务标记 {len(hits)} 类'
    if any(re.search(p, body) for p in STATS_ONLY):
        return False, '落在统计/地图页，没有可做的任务（死链）'
    return False, '页面无任务标记，疑似死链'

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://192.220.55.97')
    ap.add_argument('--day', default=None)
    a = ap.parse_args()
    day = a.day or (datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))).strftime('%Y-%m-%d')
    st, txt = fetch(a.base, f'/api/plan-view?day={day}')
    if st != 200:
        print(f'FAIL plan-view 返回 {st}'); return 1
    d = json.loads(txt)
    items = d.get('today_items') or []
    if not items:
        print(f'FAIL {day} 面板 today_items 为空'); return 1
    fails = []
    print(f'面板点击路径检查 {a.base} day={day}，共 {len(items)} 行')
    by_key = {}
    for it in items:
        by_key[it.get('key')] = it
        href = it.get('href') or ''
        label = it.get('label', '')
        if not href:
            fails.append(it); print(f'  FAIL [{it.get("key")}] {label}：href 为空'); continue
        code, body = fetch(a.base, href)
        if code != 200:
            fails.append(it); print(f'  FAIL [{it.get("key")}] {label}：{href} 返回 {code}'); continue
        ok, why = page_affords_task(a.base, href, body)
        print(f'  {"PASS" if ok else "FAIL"} [{it.get("key")}] {label} -> {href}（{why}）')
        if not ok: fails.append(it)
    # 门禁锁定时解锁路径必须可做 + 锁定行说清开锁条件
    lesson = by_key.get('lesson'); mistakes = by_key.get('mistakes')
    if lesson and ('锁' in (lesson.get('detail') or '') or '🔒' in (lesson.get('btn') or '')):
        if not re.search(r'清完|开锁|解锁', (lesson.get('detail') or '') + (lesson.get('btn') or '')):
            fails.append(lesson); print('  FAIL [lesson] 锁定行没说清怎么开锁')
        if mistakes and 'daily-retest' not in (mistakes.get('href') or ''):
            fails.append(mistakes); print('  FAIL [mistakes] 新课锁着时错题行必须直达 daily-retest 题目')
    if fails:
        print(f'结果：FAIL {len(fails)} 行死链/不可做，禁止上线')
        return 1
    print('结果：PASS 全部行可达且能做')
    return 0

if __name__ == '__main__':
    sys.exit(main())
