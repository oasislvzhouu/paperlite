# -*- coding: utf-8 -*-
"""
PaperLite 与「论文下载」系统之间的桥：一次浏览器会话里把一批论文下完，进度一行一个 JSON 报给 PaperLite。

只做调度，不含任何登录、适配器逻辑——那些都在「论文下载」系统的 downloader.py 里
（VPN 登录、域名改写代理、Springer / ScienceDirect / IEEE 适配器、OA 兜底、history.json 去重）。
密码只在那个系统自己的 config.json 里，这个脚本和 PaperLite 都不碰。

用法（由 PaperLite 调用，一般不用手工运行）：
    python pl_bridge.py --system-dir "<论文下载目录>" --job <job.json> [--stop-file <路径>]

job.json：
    {"dest_subdir": "PaperLite",
     "items": [{"id": "1", "doi": "10.xxxx/yyy", "ident": "", "title": "…",
                "db": "springer|ieee|sciencedirect|other", "try_oa_first": false}, …]}

标准输出：每行一个 JSON 对象（UTF-8）
    {"type":"phase","phase":"start"|"oa"|"vpn"}
    {"type":"log","level":"INFO","msg":"…"}                downloader.py 的日志，原样转出来
    {"type":"item","id":"1","status":"ok|no_pdf|rate_limited|unsupported|error|skipped",
     "path":"…|null","title":"…","db":"…","source":"…","msg":"…"}
    {"type":"done","ok":N,"total":N,"stopped":false}
    {"type":"fatal","msg":"…"}                              没法开始（配置缺、登录失败等），随后退出码 1

--stop-file 指定的文件一出现，就不再开始下一篇，正常收尾退出（当前这篇做完为止）。
"""
import argparse
import json
import logging
import os
import sys
import traceback
from datetime import datetime
from pathlib import Path


def out(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class JsonLogHandler(logging.Handler):
    """把 downloader.py 的日志转成 JSON 行，PaperLite 界面上原样显示"""

    def emit(self, record: logging.LogRecord) -> None:
        try:
            out({"type": "log", "level": record.levelname, "msg": self.format(record)})
        except Exception:
            pass


class Bridge:
    def __init__(self, dl, cfg: dict, logger: logging.Logger, stop_file: Path | None):
        self.dl = dl
        self.cfg = cfg
        self.log = logger
        self.stop_file = stop_file

    # -- 小工具
    def stopped(self) -> bool:
        return bool(self.stop_file and self.stop_file.exists())

    def item(self, it: dict, status: str, path=None, title: str = "", db: str = "", source: str = "none", msg: str = "") -> None:
        out({
            "type": "item", "id": it.get("id"), "status": status,
            "path": str(path) if path else None,
            "title": title or it.get("title") or "", "db": db or it.get("db") or "other",
            "source": source, "msg": msg,
        })

    def route(self, it: dict):
        """这一篇交给哪个适配器、用什么标识。三大出版社之外的只能靠 OA。"""
        doi = (it.get("doi") or "").strip()
        ident = (it.get("ident") or "").strip()
        db = (it.get("db") or "").strip()
        # 带 PII / 文章号的直接用（IEEE 没有 DOI 也能下）
        if ident and db in ("ieee", "sciencedirect"):
            return db, ident, doi
        if not doi:
            raise ValueError("这一篇既没有 DOI 也没有文章编号")
        rdb, rident = self.dl.route_doi(doi)
        return rdb, rident, doi

    def skip_rest(self, items: list[dict]) -> None:
        for it in items:
            self.item(it, "skipped", msg="已取消")

    # -- 主流程
    def run(self, job: dict) -> int:
        items = [it for it in (job.get("items") or []) if isinstance(it, dict)]
        dest_subdir = str(job.get("dest_subdir") or "PaperLite")
        out({"type": "phase", "phase": "start"})
        self.log.info("PaperLite 任务：%d 篇", len(items))
        ok = 0
        stopped = False

        # 第一步：不用登录 VPN 的先做完。开放获取的（有 arXiv 副本）走公网；
        # 非三大出版社的只能靠 OA。这里没拿到的原样留给下一步重试
        todo: list[dict] = []
        for n, it in enumerate(items):
            if self.stopped():
                stopped = True
                self.skip_rest(items[n:])
                todo = []
                break
            if it.get("try_oa_first") or it.get("db") == "other":
                out({"type": "phase", "phase": "oa"})
                path, src = self.try_public_oa(it, dest_subdir)
                if path:
                    ok += 1
                    self.item(it, "ok", path, db="other", source=src, msg="开放获取，公网直接下载")
                    continue
                self.log.info("[%s] 公网没拿到 OA 副本（%s），转学校 VPN", it.get("id"), src)
            todo.append(it)

        # 第二步：登录一次 VPN，逐篇下载
        if todo:
            if self.stopped():
                stopped = True
                self.skip_rest(todo)
            else:
                ok += self.vpn_batch(todo, dest_subdir)
                if self.stopped():
                    stopped = True

        out({"type": "done", "ok": ok, "total": len(items), "stopped": stopped})
        return 0

    def try_public_oa(self, it: dict, dest_subdir: str):
        """公网找 arXiv 副本。返回 (path, source)；没拿到时 path 为 None，第二个值是原因"""
        dl = self.dl
        dest_dir = dl.BASE / "downloads" / dest_subdir / "other"
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / (dl.sanitize_filename(it.get("title") or it.get("doi") or "untitled") + ".pdf")
        doi = (it.get("doi") or "").strip()
        try:
            return dl.oa_fallback_download({"id": doi, "doi": doi}, dest, vpn=None)
        except Exception as e:
            self.log.warning("[%s] 查 OA 副本出错：%s", it.get("id"), str(e)[:100])
            return None, f"error({str(e)[:60]})"

    def vpn_batch(self, todo: list[dict], dest_subdir: str) -> int:
        """一个浏览器会话里下完 todo，返回成功的篇数（每篇的结果都已经报出去了）"""
        dl = self.dl
        cfg = self.cfg
        ok = 0
        out({"type": "phase", "phase": "vpn"})
        with dl.sync_playwright() as p:
            ctx = dl.launch_browser(p, cfg)
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                page.set_default_navigation_timeout(cfg["nav_timeout_ms"])
                vpn = dl.Vpn(cfg, page)
                vpn.login()
                for n, it in enumerate(todo, 1):
                    if self.stopped():
                        self.skip_rest(todo[n - 1:])
                        break
                    title = it.get("title") or ""
                    doi = (it.get("doi") or "").strip()
                    self.log.info("[%d/%d] %s", n, len(todo), (title or doi)[:70])
                    try:
                        db, ident, doi = self.route(it)
                        res = dl.download_one(vpn, db, ident, doi, title, dest_subdir)
                    except Exception as e:
                        res = {"status": "error", "path": None, "title": title, "db": it.get("db", "other"),
                               "source": "none", "msg": str(e)[:150]}
                    if res.get("status") == "ok":
                        ok += 1
                    self.item(it, res.get("status", "error"), res.get("path"), res.get("title") or title,
                              res.get("db", ""), res.get("source", "none"), res.get("msg", ""))
                    # 两篇之间歇 4–9 秒（config.json 的 min/max_delay_sec）：短时间高频访问会触发出版社反爬
                    if n < len(todo) and not self.stopped():
                        dl.polite_sleep(cfg)
            finally:
                try:
                    ctx.close()
                except Exception:
                    pass
        return ok


def main() -> int:
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="PaperLite 论文下载桥")
    ap.add_argument("--system-dir", required=True, help="论文下载系统的目录（里面有 downloader.py）")
    ap.add_argument("--job", required=True, help="任务 JSON 文件")
    ap.add_argument("--stop-file", default="", help="这个文件出现就停止")
    args = ap.parse_args()

    system_dir = Path(args.system_dir).resolve()
    # 任务、停止文件先换成绝对路径：下面要切到系统目录去
    job_path = Path(args.job).resolve()
    stop_path = Path(args.stop_file).resolve() if args.stop_file else None
    if not (system_dir / "downloader.py").exists():
        out({"type": "fatal", "msg": f"「论文下载」系统里找不到 downloader.py：{system_dir}"})
        return 1
    # downloader.py 用 __file__ 定位自己的 config / history / browser_profile，不靠当前目录；
    # 切过去只是让它的日志、相对路径都落在系统目录里
    os.chdir(system_dir)
    sys.path.insert(0, str(system_dir))
    try:
        import downloader as dl
    except SystemExit:
        out({"type": "fatal", "msg": "下载系统一启动就退出了（多半是 Python 里没装 playwright：pip install playwright）"})
        return 1
    except Exception as e:
        out({"type": "fatal", "msg": f"导入 downloader.py 失败：{str(e)[:160]}"})
        return 1

    # 日志：一份写进系统的 logs/，一份转成 JSON 行
    log_dir = dl.BASE / "logs"
    log_dir.mkdir(exist_ok=True)
    logger = logging.getLogger("paperdl")
    logger.setLevel(logging.INFO)
    logger.propagate = False
    logger.handlers.clear()
    fh = logging.FileHandler(log_dir / f"{datetime.now().strftime('%Y-%m-%d_%H%M%S')}_paperlite.log", encoding="utf-8")
    fh.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(fh)
    jh = JsonLogHandler()
    jh.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(jh)

    try:
        job = json.loads(job_path.read_text(encoding="utf-8"))
    except Exception as e:
        out({"type": "fatal", "msg": f"任务文件读不出来：{str(e)[:120]}"})
        return 1
    try:
        cfg = dl.load_config()
    except SystemExit:
        out({"type": "fatal", "msg": "读不到下载系统的 config.json（或格式不对）"})
        return 1

    bridge = Bridge(dl, cfg, logger, stop_path)
    try:
        return bridge.run(job)
    except Exception:
        # 登录失败之类：把原因报出去再退，别只剩一段 traceback
        lines = traceback.format_exc().strip().splitlines()
        logger.error("任务中断：%s", lines[-1])
        out({"type": "fatal", "msg": lines[-1][:200]})
        return 1


if __name__ == "__main__":
    sys.exit(main())
