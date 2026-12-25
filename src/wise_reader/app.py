from __future__ import annotations

import hashlib
import sqlite3
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from anyio import CancelScope
from starlette.concurrency import run_in_threadpool
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from wise_reader.ai import AIConfig, register_ai
from wise_reader.app_update import register_app_updates
from wise_reader import diagnostics_log
from wise_reader.engine import Engine
from wise_reader.jobs import Jobs
from wise_reader.l1 import NullLLM, OpenAICompatLLM
from wise_reader.lexicon import Lexicon
from wise_reader.native_input import register as register_native_input
from wise_reader.pdf.prose import resolve as resolve_pdf_prose
from wise_reader.plugins import PluginContext, mount_plugins
from wise_reader.plugins.importer import start_url_import
from wise_reader.profile import DOMAINS, EXAM_VOCAB
from wise_reader.picturebook import register_picturebook
from wise_reader.picturebook_edition import children_document_ids
from wise_reader.reading_assist import close_assistance, register as register_reading_assist
from wise_reader.reading_state import compute_reading_states
from wise_reader.settings import ROOT, Settings
from wise_reader.store import Store, _now
from wise_reader.url_commit import URLCommitter
from wise_reader.url_transport import ImportFailure
from wise_reader.vocab_test import VocabTester, question_payload

WEB = ROOT / "web"


class DocumentIn(BaseModel):
    text: str = Field(min_length=1, max_length=500000)
    title: str = ""


class FeedbackIn(BaseModel):
    lemma: str = ""
    target: str = ""
    verdict: Literal["known", "unknown", "reset"]


class ProfilePatch(BaseModel):
    vocab_size: int | None = Field(default=None, ge=500, le=50000)
    density: float | None = Field(default=None, ge=0, le=15)
    domains: list[str] | None = None
    focus_domains: list[str] | None = None
    repeat: bool | None = None
    l1_enabled: bool | None = None
    exam: str | None = None
    onboarding_completed: bool | None = None
    guides_v2_completed: bool | None = None
    guide_seen: str | None = Field(default=None, min_length=1, max_length=64)
    guides_seen: list[str] | None = None


class LookupIn(BaseModel):
    word: str
    mark_unknown: bool = True


class VocabAnswerIn(BaseModel):
    session: str
    word: str
    known: bool


class FinishIn(BaseModel):
    annotation_count: int
    manual_lookups: int = 0
    felt_density: str | None = None


class DiagnosticExportIn(BaseModel):
    note: str = Field(default="", max_length=2000)
    device_info: dict[str, Any] = Field(default_factory=dict)
    client_events: list[dict[str, Any]] = Field(default_factory=list, max_length=300)
    host_logs: str = Field(default="", max_length=80000)


def _compute_asset_prefix(web_dir: Path) -> str:
    assets = hashlib.sha256()
    if web_dir.exists():
        for path in sorted(web_dir.rglob("*")):
            if path.is_file() and path.suffix in (".js", ".css", ".html"):
                assets.update(str(path.relative_to(web_dir)).encode())
                assets.update(path.read_bytes())
    return "/assets/" + assets.hexdigest()[:16]


class _VersionedStaticFiles:
    """Serve ``/assets/<rev>/<relpath>`` from a live ``WEB`` directory.

    Recomputing ``app.state.asset_prefix`` after an Android overlay swap
    immediately rotates every static URL emitted by ``GET /`` without
    restarting the Python process, so WebView reloads fresh JS/CSS instead of
    serving the previous build from cache.
    """

    def __init__(self, directory: Path):
        self._static = StaticFiles(directory=directory)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self._static(scope, receive, send)
        mounted = (scope.get("path_params") or {}).get("path", "")
        if not mounted:
            root = scope.get("root_path", "")
            raw = scope.get("path", "")
            mounted = raw[len(root):] if root and raw.startswith(root) else raw
        parts = mounted.lstrip("/").split("/", 1)
        rel = "/" + parts[1] if len(parts) == 2 else "/"
        forwarded = dict(scope, path=rel, root_path="", path_params={})
        await self._static(forwarded, receive, send)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    lexicon = Lexicon()
    store = Store(Path(settings.wr_user_db) if settings.wr_user_db else None)
    llm = NullLLM()
    l1_on = False
    if settings.wr_llm_enabled and settings.wr_llm_api_key:
        llm = OpenAICompatLLM(
            settings.wr_llm_base_url,
            settings.wr_llm_api_key,
            settings.wr_llm_model,
        )
        l1_on = True
    engine = Engine(lexicon, store, llm=llm, l1_enabled=l1_on)
    ai = AIConfig(settings, engine, store)
    tester = VocabTester(lexicon)
    jobs = Jobs(store, engine)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        pdf = getattr(_app.state, "pdf", None)
        errors = []
        try:
            start_url_import(_app, store)
            jobs.start()
            if pdf is not None:
                await pdf.start()
            yield
        except BaseException as exc:
            errors.append(exc)
        finally:
            with CancelScope(shield=True):
                committer = getattr(_app.state, "url_committer", None)
                if committer is not None:
                    try:
                        await run_in_threadpool(committer.shutdown)
                    except BaseException as exc:
                        # An unconfirmed drain cannot authorize closing its dependencies.
                        raise BaseExceptionGroup("Application URL shutdown failed", [*errors, exc]) from None
                if pdf is not None:
                    try:
                        await pdf.close()
                    except BaseException as exc:
                        errors.append(exc)
                try:
                    await close_assistance(_app)
                except BaseException as exc:
                    errors.append(exc)
                for close in (jobs.close, lexicon.close, store.close):
                    try:
                        close()
                    except BaseException as exc:
                        errors.append(exc)
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise BaseExceptionGroup("Application lifecycle failed", errors)

    app = FastAPI(title="EasySink", lifespan=lifespan)
    diagnostics_log.install_log_handler()

    @app.middleware("http")
    async def _diag_api_middleware(request: Request, call_next):
        path = request.url.path
        if not path.startswith("/api/") or path in ("/api/sources/import-progress", "/api/diagnostics/export-log"):
            return await call_next(request)
        t0 = time.monotonic()
        try:
            response = await call_next(request)
        except Exception as exc:
            ms = round((time.monotonic() - t0) * 1000)
            diagnostics_log.record_event(
                "http.exc",
                f"{request.method} {diagnostics_log.sanitize_path(path, request.url.query)}",
                err=type(exc).__name__,
                ms=ms,
            )
            raise
        ms = round((time.monotonic() - t0) * 1000)
        if response.status_code >= 400 or path.startswith(("/api/sources/", "/api/collections/", "/api/profile")):
            diagnostics_log.record_event(
                "http",
                f"{request.method} {diagnostics_log.sanitize_path(path, request.url.query)}",
                status=response.status_code,
                ms=ms,
            )
        return response

    app.state.engine = engine
    app.state.store = store
    app.state.tester = tester
    app.state.jobs = jobs
    app.state.ai = ai
    app.state.provider_stopping = False
    register_native_input(app, ROOT)
    register_ai(app, ai)
    register_picturebook(app, store, ai)

    @app.get("/health")
    def health():
        return {"ok": True, "version": "0.2.0", "product_version": "1.3.0", "web_revision": "20261023-product-restore"}

    @app.post("/api/diagnostics/export-log")
    def export_diagnostic_log(body: DiagnosticExportIn):
        return diagnostics_log.build_export_bundle(
            note=body.note,
            device_info=body.device_info,
            client_events=body.client_events,
            host_logs=body.host_logs,
            app_version="1.5.3",
        )

    @app.get("/api/jobs")
    def job_list():
        return [
            jobs.payload(r)
            for r in store.query("SELECT * FROM wr_job ORDER BY id DESC LIMIT 30")
        ]

    @app.post("/api/jobs/{job_id}/{action}")
    def job_action(job_id: int, action: Literal["retry", "cancel"]):
        return jobs.control(job_id, action)

    @app.post("/api/documents/{doc_id}/analyze")
    def analyze_document(doc_id: int):
        pdf = getattr(app.state, "pdf", None)
        if pdf is not None and pdf.document_metadata(doc_id) is not None:
            raise HTTPException(422, "PDF 请选定句段使用语境解释、翻译或语法分析。")
        return jobs.enqueue([doc_id], "annotations")

    @app.post("/api/documents/{doc_id}/archive")
    def archive_document(doc_id: int):
        if not store.get_document(doc_id):
            raise HTTPException(404, "not found")
        store.execute("INSERT OR REPLACE INTO wr_archive VALUES(?,?)", (doc_id, _now()))
        return {"ok": True}

    @app.post("/api/documents/{doc_id}/restore")
    def restore_document(doc_id: int):
        store.execute("DELETE FROM wr_archive WHERE doc_id=?", (doc_id,))
        return {"ok": True}

    @app.get("/api/profile")
    def get_profile():
        p = store.get_profile()
        return {
            "vocab_size": p.vocab_size,
            "density": p.density,
            "domains": sorted(p.domains),
            "focus_domains": sorted(p.focus_domains),
            "repeat": p.repeat,
            "l1_enabled": p.l1_enabled,
            "onboarding_completed": p.onboarding_completed,
            "guides_v2_completed": p.guides_v2_completed,
            "guides_seen": sorted(p.guides_seen),
            "known_count": len(p.known),
            "unknown_count": len(p.unknown),
            "verdict_count": len(p.known) + len(p.unknown),
            "domain_catalog": DOMAINS,
            "exam_vocab": EXAM_VOCAB,
            "l1_available": engine.l1_enabled,
        }

    @app.patch("/api/profile")
    def patch_profile(body: ProfilePatch):
        fields = {}
        if body.exam:
            if body.exam not in EXAM_VOCAB:
                raise HTTPException(400, "unknown exam")
            fields["vocab_size"] = EXAM_VOCAB[body.exam]
        if body.vocab_size is not None:
            fields["vocab_size"] = body.vocab_size
        if body.density is not None:
            fields["density"] = body.density
        if body.domains is not None:
            fields["domains"] = [d for d in body.domains if d in DOMAINS]
        if body.focus_domains is not None:
            fields["focus_domains"] = sorted({d for d in body.focus_domains if d in DOMAINS})
        if body.repeat is not None:
            fields["repeat"] = body.repeat
        if body.l1_enabled is not None:
            fields["l1_enabled"] = body.l1_enabled
        if body.onboarding_completed is not None:
            fields["onboarding_completed"] = body.onboarding_completed
        if body.guides_v2_completed is not None:
            fields["guides_v2_completed"] = body.guides_v2_completed
        if body.guides_seen is not None:
            fields["guides_seen"] = [g.strip() for g in body.guides_seen if g.strip()]
        if body.guide_seen is not None:
            fields["guide_seen"] = body.guide_seen.strip()
        store.update_profile(**fields)
        return get_profile()

    @app.post("/api/documents")
    def create_document(body: DocumentIn):
        if not body.text.strip():
            raise HTTPException(400, "请输入英文原文")
        profile = store.get_profile()
        doc = engine.ingest(body.title, body.text, profile, analyze=False)
        return doc

    @app.get("/api/documents")
    def list_documents():
        archived = {r["doc_id"] for r in store.query("SELECT doc_id FROM wr_archive")}
        children = children_document_ids(store)
        states = compute_reading_states(store)
        result = []
        committer = getattr(app.state, "url_committer", None)
        for row in URLCommitter.list_documents(store, committer):
            result.append({
                **row,
                "archived": row["id"] in archived,
                "reading_space": "children" if row["id"] in children else "standard",
                **states.for_document(row["id"]).as_dict(),
            })
        return result

    @app.get("/api/documents/{doc_id}")
    def get_document(
        doc_id: int,
        density: float | None = Query(default=None, ge=0, le=15),
        compact: bool = False,
    ):
        profile = store.get_profile()
        try:
            with URLCommitter.document_access(store, doc_id, getattr(app.state, 'url_committer', None)) as info:
                if info is not None and info['availability'] != 'ready':
                    state = info['availability']
                    code = {'source_removed': 410, 'unavailable': 409}.get(state, 503)
                    return JSONResponse(info, status_code=code, headers={'Cache-Control': 'private, no-store'})
                result = engine.present(doc_id, profile, density=density, compact=compact)
                child_book = store.query_one(
                    "SELECT b.id FROM wr_chapter c JOIN wr_book b ON b.id=c.book_id"
                    " WHERE c.doc_id=? AND b.source LIKE 'picturebook:%' LIMIT 1", (doc_id,))
                result["reading_space"] = "children" if doc_id in children_document_ids(store) else "standard"
                result["children_book_id"] = child_book["id"] if child_book else None
                if info is not None:
                    result.update(info)
                pdf = getattr(app.state, "pdf", None)
                if pdf is not None:
                    metadata = pdf.document_metadata(doc_id)
                    if metadata is not None:
                        result["pdf"] = metadata
                        projection = resolve_pdf_prose(store, doc_id, result["version"], result["blocks"])
                        if projection:
                            result["pdf"]["prose"] = projection.metadata()
                return JSONResponse(result, headers={'Cache-Control': 'private, no-store'} if info else None)
        except KeyError:
            raise HTTPException(404, "not found")
        except ImportFailure:
            raise HTTPException(503, 'URL document state unknown')

    @app.delete("/api/documents/{doc_id}")
    def delete_document(doc_id: int):
        pdf = getattr(app.state, "pdf", None)
        if pdf is not None and pdf.document_metadata(doc_id) is not None:
            raise HTTPException(409, "PDF 阅读范围属于原书，请从书架回收整本书；原件与记录会保留。")
        committer = getattr(app.state, 'url_committer', None)
        try:
            with URLCommitter.document_access(store, doc_id, committer) as info:
                if info is None:
                    store.delete_document(doc_id)
                elif info['availability'] == 'source_removed':
                    return {'ok': True}
                elif committer is None or info['availability'] == 'unknown':
                    raise HTTPException(503, 'URL document state unknown')
                elif committer.delete_document(doc_id) != 'source_removed':
                    raise HTTPException(503, 'URL deletion unconfirmed')
        except (ImportFailure, sqlite3.Error, OSError):
            raise HTTPException(503, 'Document deletion unconfirmed')
        return {"ok": True}

    @app.post("/api/documents/{doc_id}/finish")
    def finish_document(doc_id: int, body: FinishIn):
        if store.get_document(doc_id) is None:
            raise HTTPException(404, "not found")
        store.add_reading_log(
            doc_id, body.annotation_count, body.manual_lookups, body.felt_density
        )
        return {"ok": True}

    @app.post("/api/feedback")
    def feedback(body: FeedbackIn):
        target = (body.target or body.lemma).strip().lower()
        if not target or len(target) > 500:
            raise HTTPException(400, "无效的标注目标")
        with store.transaction():
            previous = (
                store.query_one(
                    "SELECT verdict FROM wr_target WHERE target=?", (target,)
                )
                if ":" in target
                else store.query_one(
                    "SELECT verdict FROM word_verdict WHERE lemma=?", (target,)
                )
            )
            if ":" in target:
                if body.verdict == "reset":
                    store.execute("DELETE FROM wr_target WHERE target=?", (target,))
                else:
                    store.execute(
                        "INSERT OR REPLACE INTO wr_target VALUES(?,?,?)",
                        (target, body.verdict, _now()),
                    )
            elif body.verdict == "reset":
                store.execute("DELETE FROM word_verdict WHERE lemma=?", (target,))
            else:
                store.set_verdict(target, body.verdict, "feedback")
        return {"ok": True, "previous": previous["verdict"] if previous else "reset"}

    @app.post("/api/lookup")
    def lookup(body: LookupIn):
        result = engine.lookup(body.word)
        if body.mark_unknown and result["found"]:
            store.set_verdict(result["lemma"], "unknown", "feedback")
        return result

    @app.get("/api/reading-log")
    def reading_log():
        return store.list_reading_logs()

    @app.post("/api/vocab-test/start")
    def vocab_start():
        session = tester.start()
        return question_payload(session)

    @app.post("/api/vocab-test/answer")
    def vocab_answer(body: VocabAnswerIn):
        try:
            session = tester.answer(body.session, body.word, body.known)
        except KeyError:
            raise HTTPException(404, "测试已过期，请重新开始")
        except ValueError as e:
            raise HTTPException(409, str(e))
        if session.finished and session.estimate:
            store.update_profile(vocab_size=session.estimate)
            for w in session.known_words:
                store.set_verdict(w, "known", "vocab_test")
        return question_payload(session)

    ctx = PluginContext(
        store=store,
        engine=engine,
        llm=engine.llm,
        l1_on=engine.l1_enabled,
        settings=settings,
    )
    ai.ctx = ctx
    register_reading_assist(app, ctx)
    mount_plugins(app, ctx)
    register_app_updates(app, WEB)

    app.state.asset_prefix = _compute_asset_prefix(WEB)

    def refresh_assets() -> str:
        app.state.asset_prefix = _compute_asset_prefix(WEB)
        return app.state.asset_prefix

    app.state.refresh_assets = refresh_assets

    @app.get("/")
    def index():
        return HTMLResponse(
            (WEB / "index.html").read_text().replace("/static/", app.state.asset_prefix + "/"),
            headers={"Cache-Control": "no-store"},
        )

    if WEB.exists():
        app.mount("/assets", _VersionedStaticFiles(WEB), name="versioned-assets")
        app.mount("/static", StaticFiles(directory=WEB), name="static")

    return app
