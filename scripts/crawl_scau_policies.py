"""Archive selected publicly published SCAU policy documents by responsible office."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from time import sleep
from urllib.parse import urldefrag, urljoin, urlsplit
from zipfile import ZipFile, is_zipfile

from docx import Document
from lxml import html
from pypdf import PdfReader
from requests import Session, RequestException

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = ROOT / "rag" / "corpus" / "scau"
DEPARTMENTS = {
    "academic": "本科生院 / 教务",
    "student": "党委学生工作部 / 学工",
    "finance": "财务处",
    "graduate": "研究生院",
}
HOSTS = {
    "jwc.scau.edu.cn", "xg.scau.edu.cn", "cwc.scau.edu.cn", "yjsy.scau.edu.cn",
    "xxgk.scau.edu.cn", "xngk.scau.edu.cn", "estop.scau.edu.cn", "sfs.scau.edu.cn",
    "www.scau.edu.cn",
}
MAX_BYTES = 64 * 1024 * 1024
ATTACHMENT = re.compile(r"\.(pdf|docx?)$", re.I)
ARTICLE = 'contains(concat(" ",normalize-space(@class)," ")," wp_articlecontent ")'
SEEDS = """academic|华南农业大学2026学生手册|https://jwc.scau.edu.cn/2026/0831/c19374a442576/page.htm
academic|华南农业大学本科学生学籍管理实施细则|https://jwc.scau.edu.cn/2021/0830/c5127a288407/page.htm
academic|华南农业大学本科学生学业预警实施细则|https://jwc.scau.edu.cn/2021/0830/c5127a288406/page.htm
academic|华南农业大学本科学生转学工作实施细则|https://jwc.scau.edu.cn/2021/0830/c5127a288405/page.htm
academic|华南农业大学本科学生转专业实施办法|https://jwc.scau.edu.cn/2021/0830/c5127a288404/page.htm
academic|华南农业大学学士学位授予工作细则|https://jwc.scau.edu.cn/2025/0612/c5127a411489/page.htm
academic|华南农业大学本科生辅修管理办法|https://jwc.scau.edu.cn/2025/1010/c5127a418916/page.htm
academic|华南农业大学本科学生考场工作细则|https://jwc.scau.edu.cn/2022/0628/c5128a319923/page.htm
academic|华南农业大学本科课程考核管理规定|https://jwc.scau.edu.cn/2016/0330/c5128a146487/page.htm
academic|华南农业大学本科学生考试违规处理办法|https://jwc.scau.edu.cn/2017/1204/c5128a146488/page.htm
academic|华南农业大学本科推荐免试研究生实施办法|https://jwc.scau.edu.cn/2025/0609/c5127a411093/page.htm
academic|华南农业大学本科考试命题与试卷管理实施办法|https://jwc.scau.edu.cn/2024/0416/c5128a372063/page.htm
student|华南农业大学学生资助工作实施办法|https://xg.scau.edu.cn/2022/1018/c11387a327369/page.psp
student|华南农业大学优秀毕业生评选办法|https://xg.scau.edu.cn/2026/0908/c11387a443467/page.psp
student|华南农业大学家庭经济困难学生认定办法|https://xg.scau.edu.cn/2020/0909/c11387a250229/page.psp
student|华南农业大学学生竞赛奖励办法|https://xg.scau.edu.cn/2023/0529/c11387a347801/page.psp
student|华南农业大学本科生国家奖助学金实施办法|https://xg.scau.edu.cn/2022/1018/c11387a327371/page.psp
student|华南农业大学研究生国家奖助学金实施办法|https://xg.scau.edu.cn/2022/1018/c11387a327370/page.psp
student|华南农业大学本科生综合测评及评优实施办法|https://xg.scau.edu.cn/2020/0909/c11387a250230/page.psp
student|华南农业大学本科生勤工助学管理办法|https://xg.scau.edu.cn/2020/0818/c11387a248301/page.psp
student|华南农业大学国家开发银行助学贷款管理实施细则|https://xg.scau.edu.cn/2020/0818/c11387a248298/page.psp
student|华南农业大学学生违纪处分实施办法|https://xg.scau.edu.cn/2020/0818/c11387a248297/page.psp
finance|华南农业大学票据管理办法|https://cwc.scau.edu.cn/2025/0702/c19067a413014/page.htm
finance|华南农业大学停车场经费收支管理办法|https://cwc.scau.edu.cn/2025/0702/c19067a413017/page.htm
finance|华南农业大学学分制收费管理暂行办法|https://cwc.scau.edu.cn/2025/0702/c19067a413018/page.htm
finance|华南农业大学学生收费管理办法|https://cwc.scau.edu.cn/2025/0702/c19067a413019/page.htm
finance|华南农业大学银行账户管理暂行办法|https://xngk.scau.edu.cn/2019/1010/c2619a198354/page.htm
finance|华南农业大学经费审批管理办法|https://estop.scau.edu.cn/portal/resource/file/1535423700742342.pdf
finance|华南农业大学包干制纵向科研项目经费管理办法|https://xxgk.scau.edu.cn/2026/1026/c2231a449826/page.htm
finance|华南农业大学无纸化报销办理通知|https://cwc.scau.edu.cn/2026/1111/c94a451086/page.htm
finance|华南农业大学2026学年学宿费缴纳通知|https://xxgk.scau.edu.cn/2026/0820/c2259a442043/page.htm
finance|华南农业大学统一支付平台缴费指南|https://jwc.scau.edu.cn/_upload/article/files/bf/98/2c5e9d49485499c7386015d858da/4b82cc58-eb5f-45c9-afa6-e6aac5bf3126.pdf
graduate|华南农业大学2026年研究生手册|https://yjsy.scau.edu.cn/2026/0922/c205a446910/page.htm
graduate|华南农业大学研究生导师管理办法|https://yjsy.scau.edu.cn/2026/0429/c205a433446/page.htm
graduate|华南农业大学校外研究生导师岗位资格选聘办法|https://yjsy.scau.edu.cn/2025/0902/c205a415554/page.htm
graduate|华南农业大学硕士生导师岗位资格选聘办法|https://yjsy.scau.edu.cn/2025/0902/c205a415551/page.htm
graduate|华南农业大学博士生导师岗位资格选聘办法|https://yjsy.scau.edu.cn/2025/0902/c205a415550/page.htm
graduate|华南农业大学硕士和博士学位授予工作细则|https://yjsy.scau.edu.cn/2025/0916/c205a417022/page.htm
graduate|华南农业大学研究生课程考核与成绩管理规定|https://yjsy.scau.edu.cn/2023/0413/c205a342549/page.htm
graduate|华南农业大学研究生学籍管理实施细则|https://estop.scau.edu.cn/portal/resource/file/1489825016309059.pdf
graduate|华南农业大学研究生学位答辩及学位申请管理办法|https://sfs.scau.edu.cn/2026/0529/c3518a435828/page.htm"""


def allowed(url):
    target = urlsplit(url)
    return target.scheme == "https" and target.hostname in HOSTS and target.port in (None, 443)


def fetch(session, url):
    current = urldefrag(url)[0]
    for _ in range(5):
        if not allowed(current):
            raise ValueError("地址跳转到允许的公开官网范围之外")
        for attempt in range(3):
            try:
                with session.get(current, timeout=(10, 40), stream=True, allow_redirects=False) as response:
                    if response.is_redirect:
                        current = urljoin(current, response.headers["Location"])
                        target = urlsplit(current)
                        if target.scheme == "http" and target.hostname in HOSTS and target.port is None:
                            current = target._replace(scheme="https").geturl()
                        break
                    response.raise_for_status()
                    parts = []
                    size = 0
                    for part in response.iter_content(128 * 1024):
                        size += len(part)
                        if size > MAX_BYTES:
                            raise ValueError("文件超过大小上限")
                        parts.append(part)
                    sleep(0.3)
                    return b"".join(parts), response.url
            except RequestException:
                if attempt == 2:
                    raise
                sleep(0.75 * (attempt + 1))
        else:
            raise ValueError("没有收到有效官网响应")
    raise ValueError("官网跳转次数过多")


def clean(text):
    return " ".join(text.replace("\u200b", "").replace("\ufeff", "").split())


def coverage(content):
    if content.lstrip().startswith(b"%PDF-"):
        pdf = PdfReader(BytesIO(content), strict=False)
        if not pdf.pages:
            raise ValueError("PDF 没有页面")
        check = min(len(pdf.pages), 8)
        readable = any(len(clean(pdf.pages[i].extract_text() or "")) >= 40 for i in range(check))
        return ".pdf", {"pages": len(pdf.pages), "readiness": "text" if readable else "ocr_needed"}
    if is_zipfile(BytesIO(content)):
        with ZipFile(BytesIO(content)) as archive:
            if "word/document.xml" not in archive.namelist():
                raise ValueError("附件不是 DOCX")
        doc = Document(BytesIO(content))
        readable = bool(doc.tables or any(p.text.strip() for p in doc.paragraphs))
        return ".docx", {"readiness": "text" if readable else "ocr_needed"}
    if content.startswith(bytes.fromhex("d0cf11e0a1b11ae1")):
        return ".doc", {"readiness": "convert_doc"}
    return None


def publication(tree):
    heading = tree.xpath('(//h1[normalize-space()])[1]//text()')
    page_title = tree.xpath('//title/text()')
    name = clean(" ".join(heading)) or clean(page_title[0] if page_title else "")
    visible = clean(tree.text_content())
    stamp = re.search(r"(?:发布时间|发布日期|发布于)\s*[：:]?\s*(20\d{2}[-./]\d{1,2}[-./]\d{1,2})", visible)
    return name, stamp.group(1).replace("/", "-").replace(".", "-") if stamp else None


def document_text(article):
    for n in article.xpath('.//script|.//style|.//iframe|.//object|.//embed'):
        n.drop_tree()
    lines = []
    for n in article.xpath('.//p|.//li|.//tr|.//h1|.//h2|.//h3|.//h4'):
        if n.tag != "tr" and n.xpath('ancestor::tr'):
            continue
        if n.tag == "li" and n.xpath('.//p|.//li'):
            continue
        for br in n.xpath('.//br'):
            br.tail = "\n" + (br.tail or "")
        if n.tag == "tr":
            value = " | ".join(clean(cell.text_content()) for cell in n.xpath('./td|./th'))
        else:
            value = n.text_content()
        for raw in value.splitlines():
            line = clean(raw)
            if not line or (lines and lines[-1] == line):
                continue
            if n.tag.startswith("h") or re.match(r"^第\s*[一二三四五六七八九十百\d]+\s*[章节目]", line):
                line = "## " + line
            lines.append(line)
    return "\n\n".join(lines) or clean(article.text_content())


def attachments(article, page_url):
    found = []
    for node in article.xpath('.//*[@pdfsrc]|.//a[@href]|.//iframe[@src]|.//embed[@src]|.//object[@data]'):
        path = node.get("pdfsrc") or node.get("href") or node.get("src") or node.get("data")
        url = urldefrag(urljoin(page_url, path))[0]
        if allowed(url) and ATTACHMENT.search(urlsplit(url).path) and url not in found:
            found.append(url)
    return found


def collect(seed):
    dept, label, url = seed
    with Session() as session:
        session.trust_env = False
        session.headers["User-Agent"] = "SCAU-Public-Policy-Archive/1.0"
        content, resolved = fetch(session, url)
        if (info := coverage(content)) is not None:
            ext, flags = info
            return dept, label, resolved, resolved, None, ext, content, flags

        tree = html.fromstring(content)
        name, date = publication(tree)
        nodes = tree.xpath(f'//*[{ARTICLE}]')
        if not nodes:
            raise ValueError("官网页面没有可识别的正文区域")
        article = nodes[0]
        links = attachments(article, resolved)
        body = document_text(article)
        # Prefer the published file when the page contains only an attachment introduction.
        if len(body) < 350 or re.search(r"全文[见详].{0,8}附件", body[:200]):
            for link in links:
                try:
                    binary, download_url = fetch(session, link)
                    info = coverage(binary)
                    if info is not None:
                        ext, flags = info
                        return dept, name or label, resolved, download_url, date, ext, binary, flags
                except (RequestException, ValueError):
                    continue
        if len(body) < 160:
            raise ValueError("正文过短且没有通过校验的制度附件")
        heading = name or label
        date_line = f"\n\n官网发布日期：{date}" if date else ""
        markdown = f"# {heading}\n\n官方原文：{resolved}{date_line}\n\n{body}\n"
        return dept, heading, resolved, None, date, ".md", markdown.encode("utf8"), {"readiness": "text"}


def try_collect(seed):
    try:
        return collect(seed)
    except Exception as error:
        dept, label, url = seed
        return {"department": dept, "title": label, "source_url": url, "error": str(error)[:240]}


def filename(title):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', " ", title)
    return clean(name).strip(" .")[:95] or "制度文档"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()
    output = args.out.resolve()
    for department in DEPARTMENTS:
        (output / department).mkdir(parents=True, exist_ok=True)

    manifest = []
    failed = []
    seen = set()
    seeds = [tuple(line.split("|", 2)) for line in SEEDS.splitlines() if line.strip()]
    with ThreadPoolExecutor(max_workers=3) as pool:
        for result in pool.map(try_collect, seeds):
            if isinstance(result, dict):
                failed.append(result)
                print(f"Skip: {result['department']} {result['title']} [{result['error']}]", flush=True)
                continue
            dept, title, source, download, date, extension, binary, flags = result
            digest = sha256(binary).hexdigest()
            if (dept, digest) in seen:
                continue
            seen.add((dept, digest))
            path = output / dept / (filename(title) + extension)
            if path.exists() and sha256(path.read_bytes()).hexdigest() != digest:
                path = path.with_name(f"{path.stem}-{digest[:8]}{extension}")
            path.write_bytes(binary)
            manifest.append({
                "department": dept, "title": title, "path": path.relative_to(output).as_posix(),
                "source_url": source, "download_url": download, "published_on": date,
                "sha256": digest, "bytes": len(binary), **flags,
            })
            print(f"Saved: {dept} {title}{extension} [{flags['readiness']}]", flush=True)

    stamp = datetime.now().astimezone().isoformat()
    (output / "sources.json").write_text(json.dumps({
        "collected_at": stamp, "departments": DEPARTMENTS, "documents": manifest, "unavailable": failed,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    counts = Counter(row["department"] for row in manifest)
    lines = ["# 华南农业大学公开制度文档", "", f"采集时间：{stamp}", "", "| 目录 | 部门 | 文件数 |", "|---|---|---:|"]
    lines.extend(f"| \x60{key}\x60 | {label} | {counts[key]} |" for key, label in DEPARTMENTS.items())
    lines += ["", "sources.json 记录每份文件的发布页、附件、校验值和可读性。", "",
              "来源均为学校公开页面。发布时间是网页披露时间，制度执行日期以原文为准。"]
    if failed:
        lines += ["", f"{len(failed)} 条来源未生成文件，原因见 sources.json 的 unavailable。"]
    (output / "README.md").write_text("\n".join(lines) + "\n", encoding="utf8")
    print(json.dumps({"counts": counts, "documents": len(manifest), "unavailable": len(failed)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
