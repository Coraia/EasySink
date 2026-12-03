"""Deterministic HTTP fixture, not a real translation or voice quality evaluation."""

import io
import json
import math
import struct
import threading
import time
import re
import wave
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def grammar_analysis(selection, model):
    source = selection["source"]
    tokens = list(re.finditer(r"\S+", source))
    def bounds(quote):
        start = source.find(quote)
        end = start + len(quote)
        indices = [i for i, m in enumerate(tokens) if m.start() < end and m.end() > start]
        return {"first": indices[0], "last": indices[-1]} if indices else {"first": 0, "last": len(tokens)-1}
    nodes = [{"id": "overview", "parent": None, "label": "整句", "explanation": "主干与原因，原因包含两个并列内容从句。", "kind": "clause", "ranges": [bounds(source)]}]
    parts = [
        ("main", "overview", "主干", "The reasoning of these two men did not carry conviction", "这两个人的论证未能令人信服。"),
        ("cause", "overview", "原因：since", "since it was felt", "since 引出原因，it 是形式主语。"),
        ("felt", "cause", "无人称表达", "it was felt", "不是指向某物的 it；后面两个 that 从句是认为的内容。"),
        ("content-one", "cause", "第一项内容", "the Absolute or Inﬁnite does not necessarily exist outside of all relations, but can enter into various relations", "不一定在一切关系之外，也可进入关系。"),
        ("content-two", "cause", "第二项内容", "the fact that we know things only in their relations does not mean that the knowledge so acquired is merely a relative or unreal knowledge", "the fact … does not mean that …"),
        ("fact", "content-two", "同位语从句", "that we know things only in their relations", "说明 the fact 的内容。"),
        ("modifier", "content-two", "过去分词后置修饰", "so acquired", "修饰 knowledge，以这种方式获得。"),
        ("so", "modifier", "so 的回指", "so", "回指通过关系认识事物的方式。relative 不等于 unreal。"),
    ]
    for id, parent, label, quote, explanation in parts:
        if quote in source:
            node = {"id": id, "parent": parent, "label": label, "explanation": explanation, "kind": "reference" if id == "so" else "clause", "ranges": [bounds(quote), bounds("that we know things only in their relations")] if id == "so" else [bounds(quote)]}
            if id == "felt":
                node["role"] = "formal_it"
                node["target_ranges"] = []
            elif id == "fact":
                node["role"] = "clause_modifier"
                node["target_ranges"] = [bounds("the fact")]
            nodes.append(node)
    if "which reveals its origin" in source and "The doctrine" in source:
        nodes.append({"id": "which-clause", "parent": "overview", "label": "定语从句：which", "explanation": "which 引导非限制性定语从句，修饰 The doctrine。", "kind": "clause", "role": "clause_modifier", "ranges": [bounds("which reveals its origin")], "target_ranges": [bounds("The doctrine")]})
    if "It remains central" in source:
        prev = selection.get("preceding_context") or ""
        ref_node = {"id": "ref-it", "parent": "overview", "label": "代词回指：It", "explanation": "It 回指前句的 The doctrine。", "kind": "reference", "role": "referential", "ranges": [bounds("It")]}
        if "The doctrine" in prev:
            ref_node["antecedent_quote"] = "The doctrine"
        nodes.append(ref_node)
    if "It is clear that" in source:
        nodes.append({"id": "formal-it-2", "parent": "overview", "label": "形式主语：It", "explanation": "形式主语，无先行词；真正主语是后面的 that 从句。", "kind": "reference", "role": "formal_it", "ranges": [bounds("It")], "target_ranges": []})
    if len(nodes) == 1:
        nodes.append({"id": "main", "parent": "overview", "label": "主干", "explanation": "确定性语法样例，仅供链路验收。", "kind": "clause", "ranges": [bounds(source)]})
    if model == "bad-grammar":
        nodes[-1]["parent"] = nodes[-1]["id"]
    return {"summary": "先读主干，再读 since 引出的原因；两个 that 内容并列。", "nodes": nodes}


def timeline_output(blocks):
    people, events, relationships, aliases = {}, [], [], []
    names = {
        "Bennet": "Bennet", "Elizabeth": "Elizabeth", "Darcy": "Darcy",
        "Bingley": "Bingley", "亚伯兰": "亚伯兰", "亚伯拉罕": "亚伯拉罕",
        "撒拉": "撒拉", "以撒": "以撒", "雅各": "雅各",
    }
    titles = [
        ("Netherfield Park is let at last", "内瑟菲尔德庄园租出"),
        ("ball", "舞会相遇"),
        ("danced", "人物共舞"),
        ("叙述到此", "后续情节"),
        ("亚伯兰出哈兰的时候年七十五岁", "亚伯兰离开哈兰"),
        ("你的名不再叫亚伯兰", "亚伯兰改名"),
        ("从此以后，你的名不再叫亚伯兰", "亚伯兰改名"),
        ("硫磺与火", "所多玛被毁"),
        ("到罗得出所多玛的那日", "所多玛的回顾"),
        ("一百岁的人还能得孩子吗", "亚伯拉罕听见生子的应许"),
        ("亚伯拉罕年一百岁", "以撒出生"),
        ("一百七十五岁", "亚伯拉罕享年一百七十五岁"),
        ("六十岁", "以扫与雅各出生"),
    ]
    seen = set()
    for block in blocks:
        text = block["text"]
        quote = text.strip()
        if not quote or len(quote) > 1000:
            continue
        evidence = [{"block": block["id"], "quote": quote}]
        cast = [name for needle, name in names.items() if needle in quote]
        for name in cast:
            people.setdefault(name, dict(id=name, name=name, evidence=evidence))
        match = next((title for phrase, title in titles if phrase in quote and title not in seen), None)
        if match:
            seen.add(match)
            time = next((term for term in ("一百七十五岁", "七十五岁", "一百岁", "六十岁") if term in quote), "")
            events.append(dict(title=match, summary="依照已发送的原文。", people=cast, evidence=evidence, time=time))
        if "亚伯兰" in cast and "亚伯拉罕" in cast and "不再叫" in quote:
            aliases.append(dict(people=["亚伯兰", "亚伯拉罕"], evidence=evidence))
        if "亚伯拉罕" in cast and "以撒" in cast and not relationships:
            relationships.append(dict(people=["亚伯拉罕", "以撒"], label="父子", kind="parent", evidence=evidence))
        if "Bingley" in cast and "Darcy" in cast and not relationships:
            relationships.append(dict(people=["Bingley", "Darcy"], label="朋友", kind="other", evidence=evidence))
    return dict(people=list(people.values()), events=events, relationships=relationships, aliases=aliases)


class Provider:
    def __init__(self):
        self.observed = {"speech": [], "chat": []}
        observed = self.observed

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, code, body, kind="application/json"):
                self.send_response(code)
                self.send_header("Content-Type", kind)
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def do_GET(self):
                self.send(200, json.dumps(observed).encode())

            def do_POST(self):
                p = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.headers.get("Authorization") != "Bearer e2e-no-secret":
                    self.send(401, b'{"error":"invalid fixture credential"}')
                    return
                if self.path == "/v1/chat/completions":
                    user = p["messages"][-1]["content"]
                    try:
                        selection = json.loads(user)
                    except ValueError:
                        selection = {}
                    task = selection.get("task", "legacy")
                    observed["chat"].append({
                        "model": p["model"], "task": task,
                        "source": selection.get("source"), "context": selection.get("context"),
                        "selected_text": selection.get("selected_text"),
                        "nearby_excerpt": selection.get("nearby_excerpt"),
                        "focus_sources": selection.get("focus_sources"),
                        "traces": selection.get("traces"),
                        "paragraphs": selection.get("paragraphs"),
                        "sentences": selection.get("sentences"),
                        "blocks": selection.get("blocks"),
                    })
                    if p["model"] in ("slow-assist", "slow-assist-rate-limit"):
                        time.sleep(1.2)
                    if p["model"] == "broken-json":
                        self.send(200, b"not json")
                        return
                    system = p["messages"][0]["content"]
                    if task == "reading-timeline":
                        content = json.dumps(timeline_output(selection["blocks"]), ensure_ascii=False)
                    elif task == "selection-translation":
                        source = selection["source"]
                        pieces = re.findall(r"[^,;.!?]+[,;.!?]*", source)
                        content = json.dumps({"segments": [{"quote": text.lstrip(), "zh": "测试译文：" + str(i + 1)} for i, text in enumerate(pieces) if text.strip()]})
                        if p["model"] == "echo-selection":
                            content = json.dumps({"segments": [{"quote": source, "zh": "凭借"}]})
                        if p["model"] == "bad-alignment":
                            content = '{"segments":[{"quote":"invented source","zh":"虚构对应"}]}'
                    elif task == "page-translation":
                        if p["model"] == "page-rate-limit":
                            self.send(429, b'{"error":"fixture rate limit"}')
                            return
                        paragraphs = [
                            {"id": unit["id"], "segments": [
                                {"quote": quote.strip(), "zh": f"测试段落译文 {index + 1}：{quote.strip().split()[0]}"}
                                for index, quote in enumerate(re.findall(r"[^.!?]+[.!?]*", unit["source"]))
                                if quote.strip()
                            ]}
                            for unit in selection["paragraphs"]
                        ]
                        if p["model"] == "bad-alignment":
                            paragraphs.pop()
                        if p["model"] == "partial-page":
                            paragraphs[0]["segments"][0]["quote"] = "Invented source."
                        content = json.dumps({"paragraphs": paragraphs})
                    elif task == "anchored-usage-then-gloss-and-source-rendering":
                        explanation = "测试译文：这两个人的论证未能令人信服。"
                        gloss = "令人信服"
                        if p["model"] == "long-context":
                            gloss = "用于测试卡片滚动的上下文解释"
                            explanation = "这是本机验收用的长解释，检查滚动范围与边界。" * 35
                        content = json.dumps({
                            "target_usage": {
                                "quote": selection["nearby_excerpt"]["quote"],
                                "usage": "此处表示论证具有令人信服的力量",
                            },
                            "lexical_gloss": gloss,
                            "translations": [
                                {
                                    "unit_id": source["id"],
                                    "plain_chinese": explanation,
                                }
                                for source in selection["focus_sources"]
                            ],
                        }, ensure_ascii=False)
                    elif task == "source-grounded-draft-verification":
                        if p["model"] == "slow-assist-rate-limit":
                            self.send(429, b'{"error":"fixture rate limit"}')
                            return
                        content = json.dumps(selection["draft"], ensure_ascii=False)
                    elif task == "reading-review":
                        content = '{"body":"AI 回顾草稿：保留读者的原始笔记，复习请求过的句子结构与词义。"}'
                    elif task == "grammar-map":
                        content = json.dumps(grammar_analysis(selection, p["model"]), ensure_ascii=False)
                    elif task == "grammar-map-batch":
                        content = json.dumps({"results": [
                            {"id": sentence["id"], "analysis": grammar_analysis(sentence, p["model"])}
                            for sentence in selection["sentences"]
                        ]}, ensure_ascii=False)
                    else:
                        content = (
                        "OK"
                        if "Connection test." in p["messages"][-1]["content"]
                        else '{"annotations":[{"first_token":0,"last_token":1,"kind":"culture","note":"测试背景","detail":"确定性测试注释","difficulty":3}]}'
                        if "annotations" in system
                        else "测试译文：好奇心让故事继续。"
                        )
                    self.send(
                        200,
                        json.dumps(
                            {"choices": [{"message": {"content": content}}]},
                            ensure_ascii=False,
                        ).encode(),
                    )
                    return
                if self.path == "/v1/audio/speech":
                    observed["speech"].append(p)
                    if p.get("voice") == "bad-audio":
                        self.send(200, b'{"error":"invalid audio fixture"}')
                        return
                    if p.get("voice") == "slow":
                        time.sleep(1.2)
                    buffer = io.BytesIO()
                    with wave.open(buffer, "wb") as out:
                        out.setnchannels(1)
                        out.setsampwidth(2)
                        out.setframerate(16000)
                        out.writeframes(
                            b"".join(
                                struct.pack(
                                    "<h",
                                    int(800 * math.sin(2 * math.pi * 440 * i / 16000)),
                                )
                                for i in range(16000 * 4)
                            )
                        )
                    self.send(200, buffer.getvalue(), "audio/wav")
                    return
                self.send(404, b"{}")

        port = int(os.environ.get("WR_E2E_PROVIDER_PORT", "18768"))
        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
