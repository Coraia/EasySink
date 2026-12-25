#!/usr/bin/env python3
"""Deliver a full EasySink Android APK (>100MB) through Feishu via lark-cli.

Uses Feishu Docx media chunked upload (``drive/v1/medias/upload_prepare`` ->
``upload_part`` -> ``upload_finish``) which supports >100MB single-file APK
attachments even on free/personal tenants where Drive root explorer caps at
20 MiB and IM files cap at 30 MB, binds the APK onto a native File block in
the user's Feishu Release Docx, and pushes a notification link into Feishu IM.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

DEFAULT_DOC_ID = os.environ.get("EASYSINK_FEISHU_DOC_ID", "")
DEFAULT_USER_OPEN_ID = os.environ.get("EASYSINK_FEISHU_USER_ID", "")


def _lark_api(
    method: str,
    path: str,
    *,
    identity: str = "user",
    data: dict | None = None,
    file_arg: str | None = None,
    cwd: Path | None = None,
) -> dict:
    cmd = ["lark-cli", "api", method, path, "--as", identity]
    if data is not None:
        cmd.extend(["--data", json.dumps(data, ensure_ascii=False)])
    if file_arg is not None:
        cmd.extend(["--file", file_arg])
    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        check=False,
    )
    raw = (proc.stdout or "").strip()
    try:
        parsed = json.loads(raw) if raw else {}
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"lark-cli non-JSON output (rc={proc.returncode}): {raw[:400]} {proc.stderr[:200]}") from exc
    if proc.returncode != 0 or (isinstance(parsed, dict) and parsed.get("code", 0) != 0) or parsed.get("ok") is False:
        raise RuntimeError(f"lark-cli failed ({method} {path}): {json.dumps(parsed, ensure_ascii=False)}")
    return parsed


def _create_doc_if_needed(doc_id: str) -> str:
    if doc_id:
        return doc_id
    res = _lark_api("POST", "/open-apis/docx/v1/documents", data={"title": "EasySink Android 安装包投递"})
    return res["data"]["document"]["document_id"]


def _insert_release_blocks(doc_id: str, heading: str, notes: str) -> str:
    """Insert a heading + notes + empty File block at the top of the release doc; return file_block_id."""
    children = [
        {
            "block_type": 4,  # heading2
            "heading2": {
                "elements": [{"text_run": {"content": heading}}],
            },
        },
        {
            "block_type": 2,  # text
            "text": {
                "elements": [{"text_run": {"content": notes}}],
            },
        },
        {
            "block_type": 23,  # file attachment
            "file": {},
        },
    ]
    res = _lark_api(
        "POST",
        f"/open-apis/docx/v1/documents/{doc_id}/blocks/{doc_id}/children",
        data={"children": children, "index": 0},
    )
    created = res["data"]["children"]
    file_wrapper = created[-1]
    # Feishu wraps block_type 23 (file) inside a view block (block_type 33) whose
    # first child is the actual file block_id.
    if file_wrapper.get("block_type") == 33 and file_wrapper.get("children"):
        return file_wrapper["children"][0]
    return file_wrapper["block_id"]


def upload_apk_to_docx(apk_path: Path, doc_id: str, *, heading: str, notes: str) -> dict:
    size = apk_path.stat().st_size
    file_name = apk_path.name
    sha256 = hashlib.sha256(apk_path.read_bytes()).hexdigest()[:16]
    started = time.monotonic()

    doc_id = _create_doc_if_needed(doc_id)
    summary_line = f"{notes} | 大小 {size / 1048576:.1f} MB | SHA256 {sha256}…"
    file_block_id = _insert_release_blocks(doc_id, heading, summary_line)

    prep = _lark_api(
        "POST",
        "/open-apis/drive/v1/medias/upload_prepare",
        data={
            "file_name": file_name,
            "parent_type": "docx_file",
            "parent_node": file_block_id,
            "size": size,
        },
    )
    upload_id = prep["data"]["upload_id"]
    block_size = int(prep["data"]["block_size"])
    block_num = int(prep["data"]["block_num"])
    print(f"Prepared Feishu upload: {file_name} ({size / 1048576:.1f} MB, {block_num} parts of {block_size // 1048576}MB)", flush=True)

    with tempfile.TemporaryDirectory(prefix="feishu-apk-parts-") as tmp:
        tmp_dir = Path(tmp)
        part_specs: list[tuple[int, str, int, str]] = []
        with open(apk_path, "rb") as fh:
            for seq in range(block_num):
                chunk = fh.read(block_size)
                if not chunk:
                    break
                part_name = f"part_{seq:03d}.bin"
                (tmp_dir / part_name).write_bytes(chunk)
                adler = str(zlib.adler32(chunk) & 0xFFFFFFFF)
                part_specs.append((seq, part_name, len(chunk), adler))

        def send_part(spec: tuple[int, str, int, str]) -> int:
            seq, part_name, part_len, adler = spec
            _lark_api(
                "POST",
                "/open-apis/drive/v1/medias/upload_part",
                data={
                    "upload_id": upload_id,
                    "seq": seq,
                    "size": part_len,
                    "checksum": adler,
                },
                file_arg=f"file=./{part_name}",
                cwd=tmp_dir,
            )
            return seq

        done = 0
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(send_part, sp) for sp in part_specs]
            for fut in as_completed(futs):
                fut.result()
                done += 1
                if done == len(part_specs) or done % 5 == 0:
                    print(f"Uploaded {done}/{len(part_specs)} parts ({time.monotonic() - started:.1f}s)", flush=True)

    fin = _lark_api(
        "POST",
        "/open-apis/drive/v1/medias/upload_finish",
        data={"upload_id": upload_id, "block_num": len(part_specs)},
    )
    file_token = fin["data"]["file_token"]

    _lark_api(
        "PATCH",
        f"/open-apis/docx/v1/documents/{doc_id}/blocks/{file_block_id}",
        data={"replace_file": {"token": file_token}},
    )

    # Fetch canonical Feishu document URL via drive metas if possible, else standard docx URL.
    doc_url = f"https://feishu.cn/docx/{doc_id}"
    elapsed = time.monotonic() - started
    return {
        "doc_id": doc_id,
        "doc_url": doc_url,
        "file_block_id": file_block_id,
        "file_token": file_token,
        "file_name": file_name,
        "size_mb": round(size / 1048576, 1),
        "elapsed_s": round(elapsed, 1),
    }


def notify_feishu(user_open_id: str, result: dict, notes: str) -> dict:
    text = (
        f"📦 EasySink Android 整包已投递到飞书\n"
        f"文件：{result['file_name']}（{result['size_mb']} MB）\n"
        f"说明：{notes}\n"
        f"飞书内直达下载：{result['doc_url']}\n"
        f"（在手机飞书点开文档 → 点顶部 APK 文件卡片即可满速下载安装）"
    )
    # Try bot DM first so the user gets a push notification on phone; fall back to user self-org chat if needed.
    proc = subprocess.run(
        ["lark-cli", "im", "+messages-send", "--as", "bot", "--user-id", user_open_id, "--text", text],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0:
        return {"channel": "bot_dm", "raw": proc.stdout.strip()}
    proc2 = subprocess.run(
        ["lark-cli", "im", "+messages-send", "--as", "user", "--user-id", user_open_id, "--text", text],
        capture_output=True,
        text=True,
        check=False,
    )
    return {"channel": "user_dm", "rc": proc2.returncode, "raw": (proc2.stdout or proc2.stderr).strip()}


def main() -> None:
    parser = argparse.ArgumentParser(description="Upload full EasySink APK to Feishu Docx & notify via Feishu IM.")
    parser.add_argument("--apk", required=True, help="Path to the built .apk file")
    parser.add_argument("--doc-id", default=os.environ.get("EASYSINK_FEISHU_DOC_ID", DEFAULT_DOC_ID))
    parser.add_argument("--user-id", default=os.environ.get("EASYSINK_FEISHU_USER_ID", DEFAULT_USER_OPEN_ID))
    parser.add_argument("--heading", default="", help="Release heading in the Feishu doc")
    parser.add_argument("--notes", default="EasySink Android Preview 更新")
    parser.add_argument("--no-notify", action="store_true")
    args = parser.parse_args()

    apk_path = Path(args.apk).resolve()
    if not apk_path.is_file():
        sys.exit(f"APK not found: {apk_path}")

    heading = args.heading or f"{apk_path.stem}"
    result = upload_apk_to_docx(apk_path, args.doc_id, heading=heading, notes=args.notes)
    if not args.no_notify and args.user_id:
        result["notify"] = notify_feishu(args.user_id, result, args.notes)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
