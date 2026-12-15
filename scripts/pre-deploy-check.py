#!/usr/bin/env python3
"""
小禾英语发版检查单 v1
每次推送 GitHub 前运行：python3 scripts/pre-deploy-check.py
红线项任一失败 → 禁止推送；警告项失败 → 记录但可推送
借鉴：Duolingo AI 内容护栏（自动检查+人工确认）
"""
import json, glob, re, os, sys

import argparse as _argparse
_parser = _argparse.ArgumentParser()
_parser.add_argument('--base-dir',
                     default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     help='content/audio 仓库根目录（默认：脚本所在的仓库）')
_parser.add_argument('--audio-lessons', default=None,
                     help='只对这些课程执行音频红线检查（逗号分隔，如 u3r4,u3r5）；'
                     '空字符串表示跳过音频检查；默认检查全部课程')
_ARGS = _parser.parse_args()
_BASE_DIR = _ARGS.base_dir
_AUDIO_LESSONS = None if _ARGS.audio_lessons is None else set(
    x for x in _ARGS.audio_lessons.split(',') if x)
CONTENT_DIR = os.path.join(_BASE_DIR, 'content')
errors = []    # 红线：阻断发布
warnings = []  # 警告：记录但放行

def check(name, condition, msg, is_error=True):
    if not condition:
        (errors if is_error else warnings).append(f"[{name}] {msg}")

# 加载所有课程文件
files = sorted(glob.glob(os.path.join(CONTENT_DIR, '*.json')))
lessons = []
for f in files:
    try:
        d = json.load(open(f))
        lessons.append((os.path.basename(f), d))
    except Exception as e:
        errors.append(f"[JSON解析] {f}: {e}")

BANNED = ['很遗憾', '太棒了', '总体不错', '今天练得不错', '你真棒', '完美', '再想想', '选正确答案']
INTERNAL_PATTERNS = [r'step_\d+', r'item_[a-z0-9]{8,}', r'\bTODO\b', r'\bFIXME\b']

for fn, d in lessons:
    steps = d.get('steps', [])
    # 1. 禁用语
    for s in steps:
        for field in ['stem', 'teach_html', 'explain', 'task', 'title', 'help']:
            text = str(s.get(field, ''))
            clean = re.sub(r'<[^>]+>', '', text)
            for b in BANNED:
                check('禁用语', b not in clean, f"{fn} step {s.get('step')} 含'{b}'")
    # 2. 内部编号
    for s in steps:
        for field in ['stem', 'teach_html', 'task']:
            clean = re.sub(r'<[^>]+>', '', str(s.get(field, '')))
            for p in INTERNAL_PATTERNS:
                check('内部编号', not re.search(p, clean), f"{fn} step {s.get('step')} 疑似内部编号")
    # 3. 答案分布（mcq >= 8 题时检查；诊断卷降为警告）
    answers = [str(s['answer']).strip().upper() for s in steps
               if s.get('kind') == 'mcq' and str(s.get('answer', '')).strip().upper() in 'ABCD']
    is_diagnostic = fn.startswith('diagnostic-')
    if len(answers) >= 8:
        from collections import Counter
        c = Counter(answers)
        check('答案分布', max(c.values()) <= len(answers) * 0.5, f"{fn} 答案分布太偏: {dict(c)}",
              is_error=not is_diagnostic)
        max_run = cur = 1
        for i in range(1, len(answers)):
            cur = cur + 1 if answers[i] == answers[i-1] else 1
            max_run = max(max_run, cur)
        check('答案连续', max_run <= 2, f"{fn} 最长连续相同答案 {max_run} 次",
              is_error=not is_diagnostic)
    # 4. "请选择英文"类题目的选项检查
    for s in steps:
        if s.get('kind') == 'mcq' and '请选择英文' in str(s.get('stem', '')):
            opts = s.get('options', [])
            cn = sum(1 for o in opts if re.search(r'[\u4e00-\u9fff]', str(o)))
            check('中文干扰项', cn == 0, f"{fn} step {s.get('step')} '请选择英文'但有 {cn} 个中文选项")
    # 5. wrong_feedback 覆盖率（警告项）
    mcq = [s for s in steps if s.get('kind') == 'mcq']
    if mcq:
        wf = sum(1 for s in mcq if s.get('wrong_feedback'))
        check('错因反馈', wf / len(mcq) >= 0.8, f"{fn} wrong_feedback 覆盖率 {wf}/{len(mcq)}", is_error=False)
    # 6. 音频引用必须有文件（红线：缺失直接阻断）
    import glob as _glob
    audio_ids = set()
    def _walk(o):
        if isinstance(o, dict):
            if 'audio_id' in o: audio_ids.add(o['audio_id'])
            for v in o.values(): _walk(v)
        elif isinstance(o, list):
            for v in o: _walk(v)
    _walk(steps)
    _lid = fn.replace('lesson-', '').replace('.json', '')
    _do_audio = _AUDIO_LESSONS is None or _lid in _AUDIO_LESSONS
    for aid in sorted(audio_ids):
        if not _do_audio:
            continue
        _ap = os.path.join(_BASE_DIR, 'audio', _lid, f'{aid}.mp3')
        _ok = os.path.isfile(_ap) and os.path.getsize(_ap) > 1024
        check('音频文件', _ok, f"{fn} audio_id={aid} 无对应mp3文件（网站按 audio/{_lid}/{aid}.mp3 加载）")  # 红线：缺音频禁止推送

# 学生模拟器：发版前自动走查所有课程（2026-10-09）
import subprocess as _sp
sim = _sp.run([sys.executable, os.path.join(os.path.dirname(__file__), 'student-simulator.py'),
               '--base-dir', _BASE_DIR],
              capture_output=True, text=True)
print(sim.stdout[-500:] if len(sim.stdout) > 500 else sim.stdout)
if sim.returncode != 0:
    errors.append("学生模拟器未通过，禁止推送")
    print(sim.stderr[:500])

# 教育红线：标准答案自洽检查（2026-10-12）
# 每道 short 题的官方标准答案必须能通过自己的判分逻辑。
# 2026-10-12 事故：标准答案带标点，判分时标点转义导致"答案对也判错"，孩子被连判20次。
# 此红线确保此类事故永远发不出去。
_gs = _sp.run(['node', os.path.join(os.path.dirname(__file__), 'grade-selfcheck.js'),
               '--base-dir', _BASE_DIR],
              capture_output=True, text=True)
print(_gs.stdout[-800:] if len(_gs.stdout) > 800 else _gs.stdout)
if _gs.returncode != 0:
    errors.append("教育红线：标准答案自洽检查未通过（有题目的标准答案过不了自己的判分），禁止推送")
    print(_gs.stderr[:500])

# 教育红线：课程内容一致性检查（2026-10-16 Elouise 要求设立把关机制）
# 2026-10-10 u2r2 事故：标准答案写"Saturday at 7:00 p.m. on the playground"，
# 但配套通知材料写的是别的时间地点，答案和材料打架 = 教错知识。
# grade-selfcheck 只保证"答案能过自己的判分"，本检查保证"答案和材料一致"。
# 检查：answer_text 里的星期/时间/地点必须在 see_also 材料里找得到；学生可见文字无占位符。
import os as _os2
_cc = _sp.run(['python3', os.path.join(os.path.dirname(__file__), 'content-consistency-check.py')],
              capture_output=True, text=True,
              env={**_os2.environ, 'XIAOHE_BASE_DIR': _BASE_DIR})
print(_cc.stdout[-800:] if len(_cc.stdout) > 800 else _cc.stdout)
if _cc.returncode != 0:
    errors.append("教育红线：课程内容一致性检查未通过（答案与配套材料打架，教错知识），禁止推送")
    print(_cc.stderr[:500])

# 数据红线：u3-consolidate 完成页统计必须只算当前轮次（2026-10-14）
# 2026-10-14 事故：lessonAgg() 用 MAX() 聚合整门课全部历史作答，
# 历史轮次的误标 helped=1（bug 时期）被算进当前轮次，学生 0 求助却显示 11 求助，卡死 Unit 4 解锁。
# 此红线确保 lessonAgg 对 u3-consolidate 必须按 u3_consolidation_session 过滤。
_srv = os.path.join(_BASE_DIR, 'server', 'index.js')
if os.path.isfile(_srv):
    _code = open(_srv, encoding='utf-8').read()
    _has_sess_filter = ("u3_consolidation_session" in _code and
                        "lessonAgg" in _code and
                        "lid === 'u3-consolidate'" in _code)
    check('u3-consolidate统计口径', _has_sess_filter,
          "lessonAgg() 缺少 u3-consolidate 当前轮次过滤（u3_consolidation_session），"
          "完成页会把历史 helped 算进当前轮次，学生会被误锁。禁止推送")
else:
    warnings.append("server/index.js 不存在，跳过 u3-consolidate 统计口径检查")

# 面板点击路径红线（2026-12-15 事故：面板清错题/新课两行 href 指 /progress.html，
# 他点进去没有错题入口、新课又被门禁锁着，整晚"没有课可以上"，耽误一天。
# 检查单①④当时只验了行文案/API，没以学生身份点穿每一行。）
# 静态：buildTodayItems 里任务行 href 不许指统计/地图页，错题行与锁定新课行必须直达 daily-retest。
if os.path.isfile(_srv):
    _m = re.search(r'function buildTodayItems.*?(?=\napp\.get\()', _code, re.S)
    _seg = _m.group(0) if _m else ''
    check('面板点击路径', bool(_seg), "server/index.js 找不到 buildTodayItems，无法验面板行链接，禁止推送")
    for _bad in ("href: '/progress.html'", 'href: "/progress.html"', "href: '/growth.html'",
                 "href: '/map.html'", "href: '/plan.html'", "href: '/'"):
        check('面板点击路径', _bad not in _seg,
              f"面板任务行 href 指统计/地图页（{_bad}），学生点进去做不了这件事，禁止推送")
    check('面板点击路径', _seg.count("'/lesson?lesson=daily-retest'") >= 2,
          "错题行与门禁锁定新课行必须都直达 /lesson?lesson=daily-retest（解锁路径可做），禁止推送")
# 动态：真站逐行点穿（17:00 健康检查同命令）。真站不可达只警告，不误拦离线推送。
_pc = _sp.run([sys.executable, os.path.join(os.path.dirname(__file__), 'panel-clickpath-check.py')],
              capture_output=True, text=True, timeout=120)
print(_pc.stdout[-800:] if len(_pc.stdout) > 800 else _pc.stdout)
if _pc.returncode != 0:
    if 'plan-view 返回 0' in _pc.stdout:
        warnings.append("面板点击路径真站检查不可达（网络），未验；17:00 健康检查必须补跑")
    else:
        errors.append("面板点击路径红线：有面板行死链/落点做不了任务，禁止推送")

print(f"\n检查 {len(lessons)} 个文件")
if warnings:
    print(f"\n⚠️ 警告 {len(warnings)} 项（可推送）：")
    for w in warnings[:10]: print(f"  {w}")
if errors:
    print(f"\n🛑 红线 {len(errors)} 项（禁止推送）：")
    for e in errors[:20]: print(f"  {e}")
    sys.exit(1)
print("\n✅ 全部红线通过，可以推送")
