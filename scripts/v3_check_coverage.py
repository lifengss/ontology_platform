# -*- coding: utf-8 -*-
"""V3.0 功能点覆盖率机器核验（格物本体平台 · 改编自 dev-tech-docs 通用模板）。

用法：
    python v3_check_coverage.py <wiki_dir> [--catalog 目录页.md] [--tc-glob "用例-*.md"]

默认参数适配本项目：
    wiki_dir  = proj_wiki/wiki-knowledge/wiki
    catalog   = V3.0开发文档-功能点目录.md（§2 为 FP 总表，§2 至 §3 之间抽取）
    tc_glob   = V3.0开发文档-用例-*.md

编号体系（与目录页一致）：
    FP：FP-[ABCDEFGX]NN（A~G 主题 + X 候选，共 35 个，与 V3.0 需求 1:1）
    TC：TC-V[A-Z]NN（VA= A批 / VB= B批 / VC= C批 / VD= D批 / VL= 全局回归）
    目录 §2「覆盖 TC」列采用裸尾号（VA01,VA02）或带前缀（TC-VA01），均支持；
    用例页页头支持同前缀区间缩写（FP-A01–FP-A10 → 逐号展开）。

核验三式：
    1) 全局  C∖T = ∅（35 个 FP 全部被用例覆盖）
    2) 分层  每主题前缀各自差集为空
    3) 反向  用例页引用的 FP 必须存在于 C（防编造）；
             目录 §2 引用的 TC 必须存在于用例页行首定义（防悬空）
另：TC 总量（各页行首 TC-ID 去重，分批计数）与每 FP 覆盖数分布。
"""
import re
import sys
import glob
import os

FP_PREFIXES = ["A", "B", "C", "D", "E", "F", "G", "X"]
TC_BATCHES = ["VA", "VB", "VC", "VD", "VL"]


def expand_fps(text):
    """展开文本中的 FP 引用：单号、同前缀区间（FP-A01–FP-A10 / FP-A01~A10）。"""
    out = set()
    # 区间：FP-A01 – FP-A10 / FP-A01 – A10（en-dash、~、～、- 均可）
    for m in re.finditer(
            r"FP-([ABCDEFGX])(\d{2})\s*[–~～-]\s*(?:FP-\1)?\s*(\d{2})", text):
        p, a, b = m.group(1), int(m.group(2)), int(m.group(3))
        for i in range(a, b + 1):
            out.add(f"FP-{p}{i:02d}")
    # 单号（排除已被区间消费的部分不敏感——集合去重）
    for m in re.finditer(r"FP-([ABCDEFGX])(\d{2})(?!\d)", text):
        out.add(f"FP-{m.group(1)}{int(m.group(2)):02d}")
    return out


def expand_tcs(text):
    """展开文本中的 TC 引用：TC-VA01 带前缀、裸尾号 VA01（目录覆盖列/编排注）。"""
    out = set()
    for m in re.finditer(r"\bTC-V([A-Z])(\d{2})(?!\d)", text):
        out.add(f"TC-V{m.group(1)}{m.group(2)}")
    # 裸尾号：V+大写+两位数字，且前面不是字母/数字/连字符（避免吞掉 TC-14-13 之类历史编号）
    for m in re.finditer(r"(?<![A-Za-z0-9-])V([A-Z])(\d{2})(?![0-9])", text):
        out.add(f"TC-V{m.group(1)}{m.group(2)}")
    # 区间：VA01–VA39 / TC-VA01~TC-VA39
    for m in re.finditer(
            r"(?:TC-)?V([A-Z])(\d{2})\s*[–~～-]\s*(?:TC-)?\1?(\d{2})", text):
        p, a, b = m.group(1), int(m.group(2)), int(m.group(3))
        for i in range(a, b + 1):
            out.add(f"TC-V{p}{i:02d}")
    return out


def main():
    args = sys.argv[1:]
    wiki = args[0] if args else r"D:\self_coding\ontology_platform\proj_wiki\wiki-knowledge\wiki"
    catalog_name = "V3.0开发文档-功能点目录.md"
    tc_glob_pat = "V3.0开发文档-用例-*.md"
    if "--catalog" in args:
        catalog_name = args[args.index("--catalog") + 1]
    if "--tc-glob" in args:
        tc_glob_pat = args[args.index("--tc-glob") + 1]

    cat_path = os.path.join(wiki, catalog_name)
    with open(cat_path, encoding="utf-8") as f:
        cat = f.read()

    # C：目录 §2（FP 总表）抽 FP
    m = re.search(r"## 2\..*?(?=## 3\.)", cat, re.S)
    if not m:
        m = re.search(r"(## 2\..*?)(?=\n## )", cat, re.S)
    section2 = m.group(0) if m else cat
    C = expand_fps(section2)
    # §2 中引用的 TC（覆盖列 + 编排注）
    tc_refs = expand_tcs(section2)

    print(f"[C] 目录 §2 抽出 FP 数 = {len(C)}（预期 35）")
    for p in FP_PREFIXES:
        n = len([x for x in C if x.startswith(f"FP-{p}")])
        if n:
            print(f"    FP-{p}: {n}")

    # T：用例页引用 FP（整页展开）+ 行首定义 TC
    tc_pages = sorted(glob.glob(os.path.join(wiki, tc_glob_pat)))
    T = set()
    tc_defined = set()
    per_page = {}
    for pg in tc_pages:
        with open(pg, encoding="utf-8") as f:
            txt = f.read()
        page_fps = expand_fps(txt)
        T |= page_fps
        page_tcs = set()
        for line in txt.splitlines():
            mm = re.match(r"^\|\s*(TC-V[A-Z]\d{2})\s*\|", line)
            if mm:
                tc_defined.add(mm.group(1))
                page_tcs.add(mm.group(1))
        per_page[os.path.basename(pg)] = (len(page_tcs), len(page_fps))

    print(f"\n[T] 用例页引用 FP 数 = {len(T)}")
    print(f"[T] 用例页行首定义 TC 数 = {len(tc_defined)}（预期 97）")
    for name, (ntc, nfp) in per_page.items():
        print(f"    {name}: TC={ntc}, 引用 FP={nfp}")

    # 1) 全局
    diff = C - T
    print(f"\n[1 全局] C∖T = {len(diff)}  "
          + ("✓ 为空（35/35 覆盖，100%）" if not diff
             else "✗ 未覆盖: " + ", ".join(sorted(diff))))

    # 2) 分层
    print("[2 分层]")
    for p in FP_PREFIXES:
        cp = set(x for x in C if x.startswith(f"FP-{p}"))
        d = cp - T
        print(f"    FP-{p}: {len(cp)} 个, 未覆盖 {len(d)}"
              + ("" if not d else " -> " + ", ".join(sorted(d))))

    # 3a) 反向-编造
    inv1 = T - C
    print(f"\n[3a 反向-编造] 用例页引用但 C 中不存在的 FP = {len(inv1)}  "
          + (", ".join(sorted(inv1)) if inv1 else "✓ 无编造"))

    # 3b) 反向-悬空
    tc_defined_norm = {re.match(r"TC-V([A-Z])(\d{2})", t).group(0) for t in tc_defined}
    inv2 = tc_refs - tc_defined_norm
    print(f"[3b 反向-悬空] 目录 §2 引用但用例页未定义的 TC = {len(inv2)}"
          + ("" if not inv2 else "\n    " + ", ".join(sorted(inv2))))

    # TC 总量分批
    print("\n[TC 总量] 行首定义去重 = %d 条" % len(tc_defined))
    for b in TC_BATCHES:
        n = len([x for x in tc_defined if x.startswith(f"TC-{b}")])
        if n:
            print(f"    TC-{b}: {n}")

    # 每 FP 覆盖数分布（防单点覆盖）
    fp_tc_count = {}
    for pg in tc_pages:
        with open(pg, encoding="utf-8") as f:
            txt = f.read()
        for line in txt.splitlines():
            mm = re.match(r"^\|\s*(TC-V[A-Z]\d{2})\s*\|\s*(FP-[ABCDEFGX]\d{2})\s*\|", line)
            if mm:
                fp_tc_count.setdefault(mm.group(2), set()).add(mm.group(1))
    thin = {fp: len(tcs) for fp, tcs in fp_tc_count.items() if len(tcs) < 1}
    uncovered_in_rows = C - set(fp_tc_count.keys())
    print(f"\n[分布] 表行直接映射 FP 数 = {len(fp_tc_count)}；"
          f"未在任何表行出现的 FP = {len(uncovered_in_rows)}"
          + ("" if not uncovered_in_rows
             else " -> " + ", ".join(sorted(uncovered_in_rows))))
    if thin:
        print(f"[警告] 覆盖不足 FP: {thin}")

    ok = not diff and not inv1 and not inv2 and not uncovered_in_rows
    print(f"\n=== {'PASS：覆盖率 100%，反向一致' if ok else 'FAIL：见上方 ✗/警告'} ===")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())