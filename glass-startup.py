#!/usr/bin/env python3
"""Keep the classic Cursor model refresh on the extension transport."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


KEY = "cursor.experimental.startupConnectTransport"
SETTING = f'"{KEY}": false'
STRING = r'"(?:\\.|[^"\\])*"'
EMPTY_SHA = hashlib.sha256(b"").hexdigest()


def parse(text):
    # Mask comments and trailing commas without changing offsets or quoted text.
    def mask(match):
        token = match[0]
        return token if token.startswith('"') else re.sub(r"[^\r\n]", " ", token)

    cleaned = re.sub(STRING + r"|//[^\r\n]*|/\*.*?\*/", mask, text, flags=re.S)
    cleaned = re.sub(STRING + r"|,(?=\s*[}\]])", mask, cleaned)
    data = json.loads(cleaned.lstrip("\ufeff"))
    if not isinstance(data, dict) or (KEY in data and type(data[KEY]) is not bool):
        raise ValueError("无法识别 Cursor 设置格式，未修改 settings.json。")
    return data, cleaned


def read(path):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError(f"拒绝替换非普通文件 {path}")
    return path.read_bytes() if path.exists() else None


def write(path, original, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with tmp:
            tmp.write(data)
            if original is not None and path.name == "settings.json":
                os.fchmod(tmp.fileno(), stat.S_IMODE(path.stat().st_mode))
        if read(path) != original:
            raise RuntimeError(f"文件已发生变化，未覆盖 {path}")
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def change(action):
    user = Path.home() / "Library/Application Support/Cursor/User"
    settings = user / "settings.json"
    backup = user / "globalStorage/cursor-opus-hack-backups/glass-startup.json"
    if action == "uninstall" and not backup.exists():
        return
    previous = read(settings)
    text = previous.decode("utf-8") if previous is not None else "{\n}\n"
    data, cleaned = parse(text)
    if action == "check":
        if KEY not in data:
            raise RuntimeError(f"尚未设置 {KEY}。")
        return
    if action == "install" and KEY in data:
        print(f"保留已有设置 {KEY} = {json.dumps(data[KEY])}。")
        if data[KEY]:
            print("当前允许首轮请求先于扩展执行。若启动后没有 Claude，请在 Settings → Models 刷新。")
        return

    saved = read(backup)
    if saved is not None:
        record = json.loads(saved)
        if (not isinstance(record, dict) or record.get("key") != KEY
                or record.get("previouslyPresent") is not False
                or not re.fullmatch(r"[0-9a-f]{64}", str(record.get("previousSha256")))
                or not re.fullmatch(r"(?:\r?\n)?[ \t]*" + re.escape(SETTING) + r",?\r?\n",
                                    str(record.get("line")))):
            raise ValueError("无法识别启动设置备份，未修改配置。")

    if action == "install":
        newline = "\r\n" if "\r\n" in text else "\n"
        indent = re.search(r'(?m)^([ \t]*)"', cleaned)
        line = (indent[1] if indent else "    ") + SETTING + ("," if data else "") + newline
        pos = cleaned.index("{") + 1
        if text.startswith(newline, pos):
            pos += len(newline)
        else:
            line = newline + line
        updated = text[:pos] + line + text[pos:]
        parse(updated)
        record = {"key": KEY, "previouslyPresent": False,
                  "previousSha256": hashlib.sha256(previous or b"").hexdigest(), "line": line}
        marker = json.dumps(record, indent=2).encode()
        write(backup, saved, marker)
        try:
            write(settings, previous, updated.encode())
        except (OSError, RuntimeError, ValueError):
            if read(backup) == marker:
                if saved is None:
                    backup.unlink()
                else:
                    write(backup, marker, saved)
            raise
        print(f"已设置 {KEY} = false。")
    elif saved is not None:
        line = record["line"]
        pos = text.find(line)
        if (data.get(KEY) is False and pos >= 0 and text.count(line) == 1
                and (line.startswith(("\n", "\r")) or text[pos - 1] == "\n")):
            updated = text.replace(line, "", 1)
            del data[KEY]
            if parse(updated)[0] != data:
                raise ValueError("无法单独移除启动设置，保留现有配置。")
            if (record["previousSha256"] == EMPTY_SHA
                    and updated == "{\n}\n" and read(settings) == previous):
                settings.unlink()
            else:
                write(settings, previous, updated.encode())
            print(f"已移除本项目设置的 {KEY}。")
        if read(backup) == saved:
            backup.unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["install", "uninstall", "check"])
    try:
        change(parser.parse_args().action)
    except (OSError, RuntimeError, ValueError) as error:
        sys.exit(str(error))
