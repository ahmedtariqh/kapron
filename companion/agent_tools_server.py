"""Local, single-owner broker for Kapron's Agent Tools."""
import asyncio
import hmac
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
import sys
import threading
from urllib.parse import urlsplit

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

os.environ.setdefault("ANONYMIZED_TELEMETRY", "false")
os.environ.setdefault("MEM0_TELEMETRY", "false")
state_dir = Path(os.environ.get("KAPRON_AGENT_DATA", ".kapron/agent-tools")).resolve()
os.environ.setdefault("MEM0_DIR", str(state_dir / "mem0"))

root_setting = os.environ.get("KAPRON_AGENT_ROOT")
root = Path(root_setting).resolve() if root_setting else None
git_setting = os.environ.get("KAPRON_AGENT_GIT_ROOT")
git_root = Path(git_setting).resolve() if git_setting else None
mcp_bin = Path(__file__).parent / "mcp/node_modules/.bin"
hosts = sorted({host.strip().lower() for host in os.environ.get("KAPRON_AGENT_WEB_HOSTS", "").split(",")
                if re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+", host.strip().lower())})
browser_path = os.environ.get("KAPRON_AGENT_CHROMIUM")
memory_enabled = bool(os.environ.get("OPENAI_API_KEY") and importlib.util.find_spec("mem0"))
browser_enabled = bool(hosts and browser_path and Path(browser_path).is_file() and importlib.util.find_spec("browser_use")
                       and importlib.util.find_spec("playwright"))
memory = None
memory_lock = threading.Lock()
capacity = asyncio.Semaphore(2)


class ToolError(Exception):
    def __init__(self, status):
        self.status = status


def available():
    capabilities = {
        "file": bool(root and root.is_dir() and (mcp_bin / "mcp-server-filesystem").is_file()),
        "git": bool(git_root and git_root.is_dir() and shutil.which("git")),
        "fetch": bool(hosts),
        "graph": (mcp_bin / "mcp-server-memory").is_file(),
        "browser": browser_enabled,
        "memory": memory_enabled,
    }
    return {**capabilities, "directory": capabilities["file"]}


def approved_url(value):
    try:
        url = urlsplit(value)
        return url.scheme == "https" and url.hostname in hosts and url.port in (None, 443) and not (
            url.username or url.password or any(c.isspace() for c in value) or chr(92) in value)
    except ValueError:
        return False


def approved_path(value):
    path = Path(value)
    if not value or path.is_absolute() or ".." in path.parts or any(part.startswith(".") for part in path.parts):
        raise ToolError(400)
    dest = (root / path).resolve()
    if not dest.is_relative_to(root) or any(part.startswith(".") for part in dest.relative_to(root).parts):
        raise ToolError(400)
    return dest


async def mcp_call(program, args, tool, arguments, env=None):
    if not os.path.isabs(program) and not shutil.which(program):
        raise ToolError(409)
    server = StdioServerParameters(command=program, args=args, env=env)
    async with stdio_client(server) as (reader, writer):
        async with ClientSession(reader, writer) as session:
            await session.initialize()
            result = await session.call_tool(tool, arguments)
    if result.is_error:
        raise ToolError(409)
    return {"text": "\n".join(item.text[:10000] for item in result.content[:10] if item.type == "text")[:10000]}


async def run_mcp(action, value):
    if action in ("file", "directory"):
        path = approved_path(value)
        if action == "file" and (not path.is_file() or path.stat().st_size > 100000):
            raise ToolError(400)
        return await mcp_call(str(mcp_bin / "mcp-server-filesystem"), ["--read-only", "--confine-roots", str(root)],
                              "read_text_file" if action == "file" else "list_directory", {"path": str(path)})
    if action == "git":
        if value not in ("status", "diff", "log"):
            raise ToolError(400)
        tool = {"status": "git_status", "diff": "git_diff_unstaged", "log": "git_log"}[value]
        args = {"repo_path": str(git_root), **({"max_count": 5} if value == "log" else {})}
        return await mcp_call(sys.executable, ["-m", "mcp_server_git", "--repository", str(git_root)], tool, args)
    if action == "fetch":
        if not approved_url(value):
            raise ToolError(400)
        transport = {key: os.environ[key] for key in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
            "SSL_CERT_FILE", "SSL_CERT_DIR",
        ) if key in os.environ}
        return await mcp_call(sys.executable, ["-m", "mcp_server_fetch", "--no-readability-js", "--allowed-hosts", *hosts], "fetch",
                              {"url": value, "max_length": 9000}, transport)
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    return await mcp_call(str(mcp_bin / "mcp-server-memory"), [], "search_nodes", {"query": value, "limit": 12},
                          {"MEMORY_FILE_PATH": str(state_dir / "graph.jsonl")})


def run_memory(action, scope, value):
    global memory
    if memory is None:
        from mem0 import Memory
        state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        embed_config = {"model": os.environ.get("KAPRON_AGENT_EMBEDDING_MODEL", "text-embedding-3-small")}
        dimensions = int(os.environ.get("KAPRON_AGENT_EMBEDDING_DIMENSIONS", "1536"))
        memory = Memory.from_config({
            "embedder": {"provider": "openai", "config": embed_config},
            "vector_store": {"provider": "qdrant", "config": {
                "collection_name": "kapron_agent_memory", "path": str(state_dir / "vectors"), "embedding_model_dims": dimensions,
            }},
            "history_db_path": str(state_dir / "memory-history.sqlite"),
        })
        memory.embedding_model.client = memory.embedding_model.client.with_options(timeout=8, max_retries=0)
    filters = {"user_id": scope}
    if action == "memory-add":
        memory.add([{"role": "user", "content": value}], user_id=scope, infer=False)
        return {"saved": True}
    if action == "memory-delete":
        if not re.fullmatch(r"[a-f0-9-]{36}", value):
            raise ToolError(400)
        entry = memory.get(value)
        if not entry or entry.get("user_id") != scope:
            raise ToolError(404)
        memory.delete(value)
        return {"removed": True}
    if action == "memory-search":
        if not memory.get_all(filters=filters, top_k=1)["results"]:
            return {"facts": []}
        results = memory.search(value, filters=filters, top_k=5, threshold=0.35)["results"]
        return {"facts": [item["memory"][:1000] for item in results if item.get("user_id") == scope]}
    results = memory.get_all(filters=filters, top_k=100)["results"]
    return {"entries": [{"id": item["id"], "text": item["memory"]} for item in results if item.get("user_id") == scope]}


def locked_memory(action, scope, value):
    with memory_lock:
        return run_memory(action, scope, value)


async def public_host(host):
    with_address = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    return bool(with_address) and all(ipaddress.ip_address(result[4][0]).is_global for result in with_address)


async def run_browser(value, interaction=None):
    from browser_use.browser.local import LocalBrowser
    from playwright.async_api import async_playwright

    if not approved_url(value):
        raise ToolError(400)
    if interaction is not None:
        if not isinstance(interaction, dict) or interaction.get("kind") not in ("click", "fill"):
            raise ToolError(400)
        selector, text = interaction.get("selector"), interaction.get("text", "")
        if not isinstance(selector, str) or not selector.strip() or len(selector) > 180 or not isinstance(text, str) or len(text) > 300:
            raise ToolError(400)
    allowed = {host for host, permitted in zip(hosts, await asyncio.gather(*(public_host(host) for host in hosts),
               return_exceptions=True)) if permitted is True}
    if urlsplit(value).hostname not in allowed:
        raise ToolError(409)
    browser = LocalBrowser()
    try:
        # The pinned Browser Use runtime owns the fresh process and profile. Playwright applies request routing over CDP.
        ws = await asyncio.to_thread(browser.start, headless=True, executable_path=browser_path)
        async with async_playwright() as playwright:
            chromium = await playwright.chromium.connect_over_cdp(ws)
            context = await chromium.new_context(service_workers="block", accept_downloads=False)
            try:
                async def intercept(route):
                    request = route.request
                    if not approved_url(request.url) or urlsplit(request.url).hostname not in allowed or request.method not in ("GET", "HEAD"):
                        return await route.abort()
                    upstream = await route.fetch(max_redirects=0, timeout=8000)
                    if 300 <= upstream.status < 400:
                        return await route.abort()
                    return await route.fulfill(response=upstream)

                await context.route("**/*", intercept)
                await context.route_web_socket("**/*", lambda ws: ws.close())
                page = await context.new_page()
                response = await page.goto(value, wait_until="domcontentloaded", timeout=15000)
                if not response or not response.ok or not approved_url(page.url):
                    raise ToolError(409)
                if interaction:
                    target = page.locator("css=" + selector)
                    if interaction["kind"] == "click":
                        await target.click(timeout=4000)
                        await page.wait_for_load_state("domcontentloaded", timeout=5000)
                    else:
                        await target.fill(text, timeout=4000)
                if not approved_url(page.url):
                    raise ToolError(409)
                return {"text": (await page.locator("body").inner_text(timeout=5000))[:10000], "url": page.url}
            finally:
                await context.close()
    finally:
        await asyncio.to_thread(browser.stop)


async def execute(request):
    token = os.environ.get("KAPRON_AGENT_TOOLS_TOKEN", "")
    if not token or not hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
        return JSONResponse({"error": "Unauthorized"}, status_code=401)
    try:
        chunks = bytearray()
        async for chunk in request.stream():
            chunks.extend(chunk)
            if len(chunks) > 12000:
                raise ToolError(400)
        data = json.loads(chunks)
        if not isinstance(data, dict):
            raise ToolError(400)
        action = data.get("action")
        if action == "status":
            return JSONResponse({**available(), "webHosts": hosts})
        if not isinstance(action, str):
            raise ToolError(400)
        value = data.get("value", "")
        if not isinstance(value, str) or len(value) > 2000 or "\x00" in value:
            raise ToolError(400)
        async with asyncio.timeout(35), capacity:
            if action in ("memory-add", "memory-delete", "memory-list", "memory-search"):
                if not memory_enabled:
                    raise ToolError(409)
                scope = data.get("scope", "")
                if not isinstance(scope, str) or not re.fullmatch(r"(?:personal|project-[a-zA-Z0-9-]{1,80})", scope):
                    raise ToolError(400)
                result = await asyncio.to_thread(locked_memory, action, scope, value)
            elif not available().get(action) or action == "memory":
                raise ToolError(409)
            elif action == "browser":
                result = await run_browser(value, data.get("interaction"))
            else:
                result = await run_mcp(action, value)
        return JSONResponse(result)
    except ToolError as exc:
        return JSONResponse({"error": "The tool could not complete this request."}, status_code=exc.status)
    except (ValueError, TypeError):
        return JSONResponse({"error": "Invalid request."}, status_code=400)
    except Exception as exc:
        print("Agent tool failed:", type(exc).__name__, file=sys.stderr)
        return JSONResponse({"error": "The tool could not complete this request."}, status_code=424)


app = Starlette(routes=[Route("/execute", execute, methods=["POST"])])
