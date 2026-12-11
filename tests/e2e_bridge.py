#!/usr/bin/env python3
"""WonyAutoExtension v2 실제 Chromium E2E 테스트.

검사 항목
 1) 확장이 크롬에 로드되고 v2.0.x·bookmarks/offscreen 권한을 갖는다
 2) 북마크(북마클릿)를 이름으로 찾아 현재 탭에서 실행한다 (작업 단계 run_bookmark)
 3) PC 브리지(127.0.0.1)가 보낸 open_url_current_browser 명령을 현재 창에서 실행한다
 4) 브리지 run_bookmark 명령을 지금 보고 있는 탭에서 실행한다
 5) 브리지 run_web_steps 명령(클릭·요소 기다리기)을 실행한다
 6) 브리지 wait_for_login 명령이 완료 요소를 보고 성공을 돌려준다
 7) 결과에 URL·다운로드 목록 필드가 실린다
 8) v2.0.2: 퍼센트 인코딩(%20 · %ED%95%9C)된 북마클릿이 실제로 실행된다
 9) v2.0.2: 문법 오류가 있는 북마클릿은 '완료'가 아니라 오류로 보고된다

확장의 `Allow User Scripts` 토글을 프로필에 켜 두고 실행하므로,
사용자 브라우저와 같은 userScripts(MAIN) 주입 경로까지 실제로 검사한다.
(이 환경에서 토글을 켤 수 없으면 scripting(MAIN)+eval 경로로 자동 대체된다.)

실행:
    python3 tests/e2e_bridge.py            # xvfb 없이 headless Chromium
    WONY_E2E_STRICT=1 python3 tests/e2e_bridge.py
"""

from __future__ import annotations

import http.server
import tempfile
import json
import os
import pathlib
import queue
import socket
import socketserver
import sys
import threading
import time
import traceback
import urllib.parse

os.environ.setdefault(
    "LD_LIBRARY_PATH",
    "/workspace/.tooling/sysroot/usr/lib/x86_64-linux-gnu:/workspace/.tooling/sysroot/usr/lib",
)

from playwright.sync_api import sync_playwright  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXTENSION = str(ROOT)

PAGE1 = """<!doctype html><meta charset="utf-8"><title>E2E 1</title>
<h1 id="title">page1</h1><div id="status">none</div>
<button id="btn" onclick="document.getElementById('status').textContent='clicked'">click</button>
<div id="loginDone">로그인 완료</div>
"""
PAGE2 = """<!doctype html><meta charset="utf-8"><title>E2E 2</title>
<h1 id="title">page2</h1><div id="status">none</div>
<button id="btn" onclick="document.getElementById('status').textContent='clicked'">click</button>
<div id="loginDone">로그인 완료</div>
"""


class FixtureHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):  # noqa: A003
        return

    def do_GET(self):  # noqa: N802
        path = urllib.parse.urlsplit(self.path).path
        if path == "/page1.html":
            body = PAGE1.encode("utf-8")
            ctype = "text/html; charset=utf-8"
        elif path == "/page2.html":
            body = PAGE2.encode("utf-8")
            ctype = "text/html; charset=utf-8"
        elif path == "/report.csv":
            body = "계좌,잔액\n123-456,1000\n".encode("utf-8-sig")
            ctype = "text/csv"
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class FixtureServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


class BridgeHandler(http.server.BaseHTTPRequestHandler):
    server_version = "FakeWonyBridge/1.0"

    def log_message(self, *args):  # noqa: A003
        return

    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
        else:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _json(self, payload, status=200):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        state = self.server.state
        path = urllib.parse.urlsplit(self.path).path
        if path == "/api/bridge/ping":
            self._json(
                {
                    "ok": True,
                    "app": "WonyAutoRunner",
                    "version": "2.0.0-test",
                    "extensionConnected": bool(state.hello),
                    "hello": state.hello,
                }
            )
            return
        if path == "/api/bridge/next":
            wait = 20
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                wait = min(25, max(1, int((query.get("wait") or ["20"])[0])))
            except ValueError:
                pass
            deadline = time.time() + wait
            while time.time() < deadline:
                try:
                    command = state.commands.get(timeout=0.4)
                except queue.Empty:
                    continue
                state.log("보낸 명령: " + command.get("action", "?"))
                self._json({"ok": True, "command": command})
                return
            self._json({"ok": True, "command": None})
            return
        self._json({"ok": False, "message": "unknown"}, 404)

    def do_POST(self):  # noqa: N802
        state = self.server.state
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            payload = {}
        path = urllib.parse.urlsplit(self.path).path
        if path == "/api/bridge/hello":
            state.hello = payload
            state.log("hello: " + str(payload.get("version")))
            self._json({"ok": True, "pollMs": 1000})
            return
        if path == "/api/bridge/result":
            state.results[str(payload.get("id"))] = payload
            state.log("결과: " + str(payload.get("status")) + " · " + str(payload.get("message"))[:80])
            state.result_event.set()
            self._json({"ok": True})
            return
        if path == "/api/bridge/log":
            for line in payload.get("lines") or []:
                state.log("확장: " + str(line))
            self._json({"ok": True})
            return
        self._json({"ok": False, "message": "unknown"}, 404)


class BridgeState:
    def __init__(self):
        self.commands: queue.Queue = queue.Queue()
        self.results: dict[str, dict] = {}
        self.result_event = threading.Event()
        self.hello: dict | None = None
        self.lines: list[str] = []

    def log(self, line: str) -> None:
        self.lines.append(line)
        print("   [bridge]", line)

    def send(self, action: str, params: dict) -> str:
        command_id = "c%d" % (len(self.results) + 1)
        self.commands.put({"id": command_id, "action": action, "params": params})
        self.result_event.clear()
        return command_id

    def wait(self, command_id: str, timeout: float = 60.0) -> dict | None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if command_id in self.results:
                return self.results[command_id]
            time.sleep(0.25)
        return None


PASSED: list[str] = []
FAILED: list[str] = []


def check(name: str, fn):
    try:
        detail = fn()
        PASSED.append(name)
        print("✔", name, "·", detail or "")
        return True
    except Exception as exc:  # noqa: BLE001
        FAILED.append(name)
        print("✘", name, "·", exc)
        traceback.print_exc()
        return False


def free_port(preferred: int = 0) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", preferred))
        except OSError:
            sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def launch(pw, profile: str):
    return pw.chromium.launch_persistent_context(
        user_data_dir=profile,
        channel="chromium",
        headless=True,
        accept_downloads=True,
        args=[
            f"--disable-extensions-except={EXTENSION}",
            f"--load-extension={EXTENSION}",
            "--no-first-run",
            "--no-default-browser-check",
        ],
    )


def enable_user_scripts(profile: str, ext_id: str) -> bool:
    """chrome://extensions 의 'Allow User Scripts' 토글을 프로필 기본값에 켜 둔다.

    이 토글이 켜져 있어야 `chrome.userScripts` 가 보이고, 그때 확장은
    사용자 브라우저와 같은 userScripts(MAIN) 주입 경로를 쓴다.
    """
    patched = False
    for name in ("Preferences", "Secure Preferences"):
        path = pathlib.Path(profile) / "Default" / name
        if not path.exists():
            continue
        try:
            data = json.loads(path.read_text() or "{}")
        except ValueError:
            continue
        entry = data.setdefault("extensions", {}).setdefault("settings", {}).setdefault(ext_id, {})
        entry["user_scripts_enabled"] = True
        entry["user_scripts_allowed"] = True
        data.setdefault("extensions", {}).setdefault("ui", {})["developer_mode"] = True
        path.write_text(json.dumps(data))
        patched = True
    return patched


def live_worker(ctx, timeout: float = 20.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        for worker in ctx.service_workers:
            try:
                if worker.evaluate("() => chrome.runtime.id"):
                    return worker
            except Exception:  # noqa: BLE001
                continue
        time.sleep(0.3)
    raise RuntimeError("서비스워커를 찾지 못했습니다")


def extension_id(ctx) -> str:
    return live_worker(ctx).evaluate("() => chrome.runtime.id")


def sw_eval(ctx, expression, arg=None):
    worker = live_worker(ctx)
    if arg is None:
        return worker.evaluate(expression)
    return worker.evaluate(expression, arg)


def send_message(ctx, message, timeout: float = 90000):
    """확장 페이지(옵션 화면)에서 서비스워커로 메시지를 보낸다.

    서비스워커 자신이 보낸 sendMessage 는 자기 onMessage 로 돌아오지 않으므로
    반드시 다른 확장 컨텍스트에서 보내야 한다.
    """
    page = ctx._wony_console_page  # type: ignore[attr-defined]
    return page.evaluate(
        """(msg) => new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ok:false, error:'timeout'}), 80000);
            try {
              chrome.runtime.sendMessage(msg, (res) => { clearTimeout(timer); resolve(res || {ok:false, error:'no-response'}); });
            } catch (e) { clearTimeout(timer); resolve({ok:false, error:String(e)}); }
        })""",
        message,
    )


def wait_tab_url(ctx, url: str, timeout: float = 20.0):
    """확장(chrome.tabs) 기준으로 탭이 열렸는지 확인한다."""
    deadline = time.time() + timeout
    last = []
    while time.time() < deadline:
        last = sw_eval(ctx, "async () => (await chrome.tabs.query({})).map(t => t.url || '')")
        if any(url in item for item in last):
            return last
        time.sleep(0.3)
    raise RuntimeError("탭이 열리지 않았습니다: " + url + " · " + str(last))


def ensure_page(ctx, url: str):
    """Playwright 가 붙은 페이지를 확보한다(없으면 같은 주소로 연다 → 같은 탭 재사용)."""
    for candidate in ctx.pages:
        try:
            if url in candidate.url:
                return candidate
        except Exception:  # noqa: BLE001
            continue
    page = ctx.new_page()
    page.goto(url)
    return page


def wait_for_page(ctx, url: str, timeout: float = 20.0):
    """탭이 실제로 열릴 때까지 기다린다(Playwright 의 pages 목록은 조금 늦게 갱신된다)."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for candidate in ctx.pages:
            try:
                if url in candidate.url:
                    return candidate
            except Exception:  # noqa: BLE001
                continue
        time.sleep(0.3)
    raise RuntimeError("탭을 찾지 못했습니다: " + url + " · " + str([p.url for p in ctx.pages]))


def wait_json(page, selector, timeout: float = 15.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        text = page.inner_text(selector)
        if text:
            return text
        time.sleep(0.2)
    return ""


def main() -> int:
    fixture_port = free_port()
    fixture = FixtureServer(("127.0.0.1", fixture_port), FixtureHandler)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{fixture_port}"
    page1_url = base + "/page1.html"
    page2_url = base + "/page2.html"

    bridge_port = free_port(17891)
    bridge = Bridgeserver = FixtureServer(("127.0.0.1", bridge_port), BridgeHandler)
    bridge.state = BridgeState()  # type: ignore[attr-defined]
    threading.Thread(target=bridge.serve_forever, daemon=True).start()
    print(f"fixture {base} · bridge 127.0.0.1:{bridge_port}")

    with sync_playwright() as pw:
        profile = tempfile.mkdtemp(prefix="wony-e2e-profile-")
        # 1단계: 확장 id 를 먼저 얻고, 'Allow User Scripts' 토글을 켜서 다시 띄운다.
        boot = launch(pw, profile)
        try:
            boot_worker = live_worker(boot)
            ext_id = boot_worker.evaluate("() => chrome.runtime.id")
            print("extension", ext_id)
            print("chrome", boot_worker.evaluate("() => navigator.userAgent"))
        finally:
            boot.close()
        print("userScripts 토글:", "켜짐" if enable_user_scripts(profile, ext_id) else "기본값(끔)")

        ctx = launch(pw, profile)
        try:
            worker = live_worker(ctx)
            print("extension", worker.evaluate("() => chrome.runtime.id"))

            def t_manifest():
                manifest = worker.evaluate("() => chrome.runtime.getManifest()")
                assert tuple(int(x) for x in manifest["version"].split(".")) >= (2, 0, 0), manifest["version"]
                assert "bookmarks" in manifest["permissions"], manifest["permissions"]
                assert "offscreen" in manifest["permissions"]
                return f"v{manifest['version']} · 권한 {len(manifest['permissions'])}개"

            check("매니페스트 v2.0.x · bookmarks/offscreen 권한", t_manifest)

            options = ctx.new_page()
            options.goto(f"chrome-extension://{ext_id}/options.html")
            ctx._wony_console_page = options  # type: ignore[attr-defined]
            time.sleep(1)

            bookmarklet = (
                "javascript:(()=>{"
                "document.getElementById('status').textContent='bookmarklet-ran';"
                "window._WONY_RESULT={status:'success',message:'북마크릿 완료'};"
                "})()"
            )

            def t_create_bookmarks():
                options.evaluate(
                    """async (data) => {
                        const existing = await chrome.bookmarks.search({title: 'E2E 테스트 북마크'});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        await chrome.bookmarks.create({ title: 'E2E 테스트 북마크', url: data.bookmarklet });
                        await chrome.bookmarks.create({ title: 'E2E 일반 북마크', url: data.page2 });
                        return true;
                    }""",
                    {"bookmarklet": bookmarklet, "page2": page2_url},
                )
                found = send_message(ctx, {"type": "wat:listBookmarks"})
                assert found and found["ok"], found
                titles = [item["title"] for item in found["items"]]
                assert "E2E 테스트 북마크" in titles, titles[:10]
                return f"북마크 {found['total']}개"

            check("북마크 목록 · 이름으로 찾기", t_create_bookmarks)

            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(page1_url)
            time.sleep(0.5)

            def t_run_bookmark_now():
                page.bring_to_front()
                time.sleep(0.3)
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 테스트 북마크"})
                assert result and result.get("ok"), result
                text = wait_json(page, "#status")
                assert text == "bookmarklet-ran", text
                return result.get("message", "")

            check("팝업/메시지: 이름으로 북마클릿 지금 실행", t_run_bookmark_now)

            def t_inject_method():
                """실제 사용자 브라우저처럼 userScripts(MAIN) 경로를 쓰는지 확인한다."""
                has_api = bool(worker.evaluate("() => Boolean(chrome.userScripts)"))
                page.bring_to_front()
                page.evaluate("() => { delete window.__BM_METHOD; }")
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 테스트 북마크"})
                assert result and result.get("ok"), result
                method = (result.get("data") or {}).get("method")
                expected = "userScripts(MAIN)" if has_api else "scripting(MAIN)"
                assert method == expected, f"method={method} · userScripts={has_api}"
                return method

            check("주입 경로: userScripts(MAIN) 또는 scripting(MAIN)", t_inject_method)

            def t_bookmarklet_percent_encoded():
                """v2.0.2: %20·%7B 로 인코딩된 북마클릿이 실제로 실행된다(window.__BM_OK === 1)."""
                code = "javascript:(()=>%7Bconst%20TARGET=1;window.__BM_OK=TARGET;%7D)()"
                options.evaluate(
                    """async (data) => {
                        const existing = await chrome.bookmarks.search({title: data.title});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        const node = await chrome.bookmarks.create({ title: data.title, url: data.code });
                        return node.url;
                    }""",
                    {"title": "E2E 인코딩 북마크", "code": code},
                )
                page.goto(page1_url)
                page.evaluate("() => { delete window.__BM_OK; }")
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 인코딩 북마크"})
                assert result and result.get("ok"), result
                value = page.evaluate("() => window.__BM_OK")
                assert value == 1, f"window.__BM_OK={value!r} · {result}"
                return "window.__BM_OK=1 · " + str((result.get("data") or {}).get("method"))

            check("v2.0.2: %20/%7B 인코딩된 북마클릿 실제 실행", t_bookmarklet_percent_encoded)

            def t_bookmarklet_korean():
                """v2.0.2: Chrome 이 %ED%95%9C 으로 저장한 한글 북마클릿이 실행된다."""
                code = "javascript:(()=>{const 이름='한글';window.__BM_KO=이름;})()"
                stored = options.evaluate(
                    """async (data) => {
                        const existing = await chrome.bookmarks.search({title: data.title});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        const node = await chrome.bookmarks.create({ title: data.title, url: data.code });
                        return node.url;
                    }""",
                    {"title": "E2E 한글 북마크", "code": code},
                )
                assert "%" in stored, f"Chrome 이 인코딩해 저장하지 않았습니다: {stored}"
                page.goto(page1_url)
                page.evaluate("() => { delete window.__BM_KO; }")
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 한글 북마크"})
                assert result and result.get("ok"), result
                value = page.evaluate("() => window.__BM_KO")
                assert value == "한글", f"window.__BM_KO={value!r} · {stored} · {result}"
                return "window.__BM_KO=한글 · 저장된 주소 " + stored[stored.index("%") - 8 :][:28]

            check("v2.0.2: 한글(%ED%95%9C) 북마클릿 실제 실행", t_bookmarklet_korean)

            def t_bookmarklet_broken():
                """v2.0.2: 문법 오류 북마클릿은 '완료'가 아니라 오류로 보고된다."""
                code = "javascript:(()=>%7Bconst%20x%20=%20;window.__BM_BAD=x;%7D)()"
                options.evaluate(
                    """async (data) => {
                        const existing = await chrome.bookmarks.search({title: data.title});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        await chrome.bookmarks.create({ title: data.title, url: data.code });
                    }""",
                    {"title": "E2E 깨진 북마크", "code": code},
                )
                page.goto(page1_url)
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 깨진 북마크"})
                assert result, "응답 없음"
                assert result.get("status") == "error", result
                assert result.get("ok") is False, result
                ran = page.evaluate("() => window.__BM_BAD")
                assert ran is None, f"깨진 코드가 실행됐습니다: {ran!r}"
                return result.get("message", "")[:90]

            check("v2.0.2: 문법 오류 북마클릿을 오류로 보고", t_bookmarklet_broken)

            def t_bookmarklet_runtime_error():
                """v2.0.2: 실행 중 예외를 내는 북마클릿은 '경고'로 이유와 함께 남는다."""
                code = "javascript:(()=>{window.__BM_THROW=1;throw new Error('북마클릿 오류 테스트');})()"
                options.evaluate(
                    """async (data) => {
                        const existing = await chrome.bookmarks.search({title: data.title});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        await chrome.bookmarks.create({ title: data.title, url: data.code });
                    }""",
                    {"title": "E2E 오류 북마크", "code": code},
                )
                page.goto(page1_url)
                page.evaluate("() => { delete window.__BM_THROW; }")
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 오류 북마크"})
                assert result, "응답 없음"
                assert result.get("status") == "warning", result
                assert "북마클릿 오류 테스트" in str(result.get("message")), result
                assert page.evaluate("() => window.__BM_THROW") == 1, "예외 전 코드는 실행되어야 합니다"
                return result.get("message", "")[:90]

            check("v2.0.2: 실행 중 예외를 경고로 보고", t_bookmarklet_runtime_error)

            def t_bookmarklet_document_write():
                """v2.0.2: 문서를 새로 그리는 북마클릿도 '오류'로 오판하지 않는다."""
                code = (
                    "javascript:(()=>{document.open();"
                    "document.write('<h1 id=\"written\">written</h1>');"
                    "document.close();})()"
                )
                options.evaluate(
                    """async (data) => {
                        const existing = await chrome.bookmarks.search({title: data.title});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        await chrome.bookmarks.create({ title: data.title, url: data.code });
                    }""",
                    {"title": "E2E 문서 교체 북마크", "code": code},
                )
                page.goto(page1_url)
                result = send_message(ctx, {"type": "wat:runBookmarkNow", "title": "E2E 문서 교체 북마크"})
                assert result, "응답 없음"
                assert result.get("status") == "success", result
                text = wait_json(page, "#written")
                assert text == "written", text
                return result.get("message", "")

            check("v2.0.2: document.write 북마클릿을 성공으로 처리", t_bookmarklet_document_write)

            def t_task_step():
                task = {
                    "name": "E2E 북마크 단계",
                    "startUrl": page1_url,
                    "mode": "steps",
                    "keepCurrentPage": True,
                    "steps": [
                        {"type": "run_bookmark", "title": "E2E 테스트 북마크", "url": page1_url, "waitDoneMs": 15000}
                    ],
                    "schedule": {"type": "manual", "time": "09:00"},
                }
                page.goto(page1_url)
                time.sleep(0.3)
                page.evaluate("() => { document.getElementById('status').textContent = 'none'; }")
                saved = send_message(ctx, {"type": "wat:saveTask", "task": task})
                assert saved and saved.get("ok"), saved
                task_id = saved["task"]["id"]
                started = send_message(ctx, {"type": "wat:runNow", "id": task_id})
                assert started and started.get("ok"), started
                entry = None
                deadline = time.time() + 60
                while time.time() < deadline:
                    state = send_message(ctx, {"type": "wat:getState"})
                    entry = next((log for log in state.get("logs", []) if log.get("taskId") == task_id), None)
                    if entry:
                        break
                    time.sleep(1)
                assert entry, "실행 기록이 없습니다"
                assert entry["status"] == "success", entry
                text = wait_json(page, "#status")
                assert text == "bookmarklet-ran", text
                send_message(ctx, {"type": "wat:deleteTask", "id": task_id})
                return entry["status"] + " · " + entry.get("message", "")

            check("작업 단계 run_bookmark 실행·기록", t_task_step)

            def t_bridge_offscreen():
                opts = worker.evaluate(
                    """async (port) => {
                        const data = await chrome.storage.local.get('settings');
                        const settings = Object.assign({}, data.settings || {}, { bridgeEnabled: true, bridgePort: port });
                        await chrome.storage.local.set({ settings });
                        try {
                          if (!(await chrome.offscreen.hasDocument())) {
                            await chrome.offscreen.createDocument({
                              url: 'offscreen.html', reasons: ['BLOBS'],
                              justification: 'e2e bridge test',
                            });
                          }
                        } catch (e) { return { error: String(e) }; }
                        return { document: await chrome.offscreen.hasDocument(), settings };
                    }""",
                    bridge_port,
                )
                assert opts.get("document"), opts
                deadline = time.time() + 40
                while time.time() < deadline:
                    if bridge.state.hello:
                        return f"hello v{bridge.state.hello.get('version')} · port {bridge_port}"
                    time.sleep(0.5)
                raise RuntimeError("확장이 브리지에 hello 를 보내지 않았습니다")

            check("오프스크린 문서 · 브리지 hello", t_bridge_offscreen)

            def t_bridge_open_url():
                command_id = bridge.state.send("open_url_current_browser", {"url": page2_url, "taskName": "E2E 브리지"})
                result = bridge.state.wait(command_id, 40)
                assert result, "결과 없음"
                assert result["status"] == "success", result
                wait_tab_url(ctx, page2_url)
                return result["message"]

            check("브리지: 현재 브라우저에서 주소 열기", t_bridge_open_url)

            def t_bridge_bookmark():
                pg2 = ensure_page(ctx, page2_url)
                pg2.bring_to_front()
                pg2.evaluate("() => { document.getElementById('status').textContent='none'; }")
                command_id = bridge.state.send("run_bookmark", {"title": "E2E 테스트 북마크", "taskName": "E2E 북마크"})
                result = bridge.state.wait(command_id, 40)
                assert result, "결과 없음"
                assert result["status"] == "success", result
                text = wait_json(pg2, "#status")
                assert text == "bookmarklet-ran", text
                return result.get("message", "")

            check("브리지: 북마크 이름으로 지금 탭에서 실행", t_bridge_bookmark)

            def t_bridge_steps():
                pg2 = ensure_page(ctx, page2_url)
                pg2.bring_to_front()
                pg2.evaluate("() => { document.getElementById('status').textContent='none'; }")
                command_id = bridge.state.send(
                    "run_web_steps",
                    {
                        "taskName": "E2E 웹 단계",
                        "startUrl": page2_url,
                        "keepCurrentPage": True,
                        "steps": [
                            {"type": "click", "selector": "#btn"},
                            {"type": "waitFor", "selector": "text=clicked"},
                        ],
                        "timeoutSeconds": 60,
                    },
                )
                result = bridge.state.wait(command_id, 60)
                assert result, "결과 없음"
                assert result["status"] == "success", result
                text = wait_json(pg2, "#status")
                assert text == "clicked", text
                assert isinstance(result.get("downloads"), list)
                return result.get("message", "")

            check("브리지: 클릭·요소 기다리기 단계 실행", t_bridge_steps)

            def t_bridge_login():
                pg2 = ensure_page(ctx, page2_url)
                pg2.bring_to_front()
                command_id = bridge.state.send("wait_for_login", {"selector": "#loginDone", "timeoutMin": 1})
                result = bridge.state.wait(command_id, 30)
                assert result, "결과 없음"
                assert result["status"] == "success", result
                return result.get("message", "")

            check("브리지: 로그인 완료 대기", t_bridge_login)

            def t_bridge_normal_url_bookmark():
                command_id = bridge.state.send("run_bookmark", {"title": "E2E 일반 북마크", "taskName": "E2E 링크"})
                result = bridge.state.wait(command_id, 40)
                assert result, "결과 없음"
                assert result["status"] == "success", result
                wait_tab_url(ctx, page2_url)
                return result.get("message", "")

            check("브리지: 일반 북마크 주소 열기", t_bridge_normal_url_bookmark)

            def t_download_report():
                pg2 = ensure_page(ctx, page2_url)
                pg2.bring_to_front()
                dl_bookmarklet = (
                    "javascript:(()=>{"
                    "const a=document.createElement('a');a.href='/report.csv';a.download='report.csv';"
                    "document.body.appendChild(a);a.click();a.remove();"
                    "window._WONY_RESULT={status:'success',message:'다운로드 시작'};"
                    "})()"
                )
                options.evaluate(
                    """async (url) => {
                        const existing = await chrome.bookmarks.search({title: 'E2E 다운로드 북마크'});
                        for (const node of existing) { try { await chrome.bookmarks.remove(node.id); } catch (e) {} }
                        await chrome.bookmarks.create({ title: 'E2E 다운로드 북마크', url });
                    }""",
                    dl_bookmarklet,
                )
                command_id = bridge.state.send(
                    "run_bookmark",
                    {"title": "E2E 다운로드 북마크", "waitDoneMs": 15000, "taskName": "E2E 다운로드"},
                )
                result = bridge.state.wait(command_id, 60)
                assert result, "결과 없음"
                assert result["status"] == "success", result
                downloads = result.get("downloads") or []
                assert downloads, result
                return ", ".join(pathlib.Path(p).name for p in downloads)

            check("브리지: 다운로드 완료 파일 보고", t_download_report)

            def t_bridge_error_validated():
                command_id = bridge.state.send("open_url_current_browser", {"url": "javascript:alert(1)"})
                result = bridge.state.wait(command_id, 20)
                assert result, "결과 없음"
                assert result["status"] == "error", result
                return result.get("message", "")

            check("브리지: 잘못된 명령 거부", t_bridge_error_validated)
        finally:
            ctx.close()

    fixture.shutdown()
    bridge.shutdown()

    print()
    print(f"통과 {len(PASSED)}건 · 실패 {len(FAILED)}건")
    if FAILED:
        print("실패:", ", ".join(FAILED))
        return 1 if os.environ.get("WONY_E2E_STRICT", "1") != "0" else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
