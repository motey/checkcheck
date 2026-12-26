"""
Pytest harness for the CheckCheck backend integration tests.

The tests talk to a *real* running server over HTTP (see ``utils.req``), so this
conftest is responsible for the whole session lifecycle:

* set the env vars the server reads (``test_defaults.env`` plus an optional
  local ``tests/.env``, DB URL, admin user, provisioning)
* spin up the database — a fresh SQLite file (default) or a throwaway Docker
  Postgres container (``--db=postgres``)
* boot ``checkcheckserver/main.py`` as a subprocess and wait until ``/api/health``
  reports healthy
* log in as the admin user and set the token as the global default so plain
  ``req(...)`` calls are authenticated
* monitor the server and tear everything down at the end of the session

Run with:
    python -m pytest tests                 # SQLite (default)
    python -m pytest tests --db=postgres   # Docker Postgres

This mirrors the pytest setup used by the sibling DZDMedLog project.
"""

import atexit
import os
import shutil
import sys
import json
import tempfile
import time
import threading
import subprocess
import logging
from collections import deque
from pathlib import Path

import pytest

logger = logging.getLogger("conftest")

# ── sys.path so checkcheckserver / utils / statics import during collection ────
TESTS_DIR = Path(__file__).parent
BACKEND_DIR = TESTS_DIR.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(TESTS_DIR))  # so test modules can import utils/statics

from statics import (
    DB_PATH,
    TEST_DEFAULTS_ENV_FILE_PATH,
    LOCAL_ENV_FILE_PATH,
    ADMIN_USER_EMAIL,
    ADMIN_USER_PW,
    ADMIN_USER_NAME,
    OIDC_TEST_PROVIDER_DISPLAY_NAME,
    OIDC_TEST_PROVIDER_SLUG,
    OIDC_TEST_ROLE_GROUP,
    OIDC_TEST_MAPPED_ROLE,
    MAIL_CAPTURE_FROM_ADDRESS,
    INTERNAL_TEST_EMAIL_DOMAIN,
)

PROVISIONING_DATA_PATH = TESTS_DIR / "provisioning_data" / "test_users.yaml"
CHECKCHECK_MAIN = BACKEND_DIR / "checkcheckserver" / "main.py"


def _load_test_env_files():
    """Put the file-based test config into ``os.environ`` without overriding it.

    Precedence, highest first: real environment variables, then the optional
    gitignored ``tests/.env`` (personal overrides), then the tracked
    ``tests/test_defaults.env``. Going through the environment rather than
    ``CHECKCHECK_DOT_ENV_FILE`` is what allows two files, and the server
    subprocess inherits the result.
    """
    from dotenv import dotenv_values

    for path in (LOCAL_ENV_FILE_PATH, TEST_DEFAULTS_ENV_FILE_PATH):
        if not os.path.exists(path):
            continue
        for key, value in dotenv_values(path).items():
            if value is not None:
                os.environ.setdefault(key, value)


def set_config_for_test_env():
    """Inject the env vars the server needs — must run before any test module
    (and ``utils``, which instantiates ``Config()``) is imported."""
    _load_test_env_files()
    # Point the server's .env lookup at the tracked defaults (already loaded
    # above, so this adds nothing) so it can never fall back to a developer's
    # checkcheckserver/.env and pick up their dev config.
    os.environ["CHECKCHECK_DOT_ENV_FILE"] = TEST_DEFAULTS_ENV_FILE_PATH
    os.environ.setdefault("SQL_DATABASE_URL", f"sqlite+aiosqlite:///{DB_PATH}")
    os.environ["ADMIN_USER_NAME"] = ADMIN_USER_NAME
    os.environ["ADMIN_USER_PW"] = ADMIN_USER_PW
    os.environ["ADMIN_USER_EMAIL"] = ADMIN_USER_EMAIL
    os.environ["APP_PROVISIONING_DATA_YAML_FILES"] = json.dumps(
        [str(PROVISIONING_DATA_PATH)]
    )
    # Phase 8 (invite/accept) behaviour is gated by a server-side config flag that
    # changes how sharing works for the whole process, so it cannot be toggled
    # per-request. The flag-on tests run in a *separate* pytest invocation that
    # sets CHECKCHECK_TEST_SHARING_REQUIRE_INVITE_ACCEPT=1 (see the run scripts);
    # that boots the test server with the invite flow on. The default suite leaves
    # it off, so all the instant-add tests keep passing unchanged. The test process
    # reads the same env (utils.server_config) so test modules can branch on it.
    if os.getenv("CHECKCHECK_TEST_SHARING_REQUIRE_INVITE_ACCEPT", "").lower() in (
        "1",
        "true",
        "yes",
    ):
        os.environ["SHARING_REQUIRE_INVITE_ACCEPT"] = "True"
    else:
        os.environ["SHARING_REQUIRE_INVITE_ACCEPT"] = "False"

    # Mail: switched on so the mail-facing endpoints are reachable in tests, with
    # the `null` transport so the test server itself can never send anything.
    #
    # NOTIFY_DISPATCH_IN_PROCESS=False is the important part. The server runs as a
    # subprocess, so a dispatcher inside it would deliver queued rows through the
    # server's own (null) transport, where no test can see them, and would race
    # every assertion about the queue. With it off, the outbox tests drive
    # `drain_once()` in *this* process against the same database, with a capturing
    # transport installed, and observe the actual message.
    os.environ["EMAIL_ENABLED"] = "True"
    os.environ["EMAIL_TRANSPORT"] = "null"
    os.environ["EMAIL_FROM_ADDRESS"] = MAIL_CAPTURE_FROM_ADDRESS
    os.environ["NOTIFY_DISPATCH_IN_PROCESS"] = "False"

    # Chunk E6: mailing a public link is off by default in production, so the
    # test instance has to switch it on for those endpoints to be reachable at
    # all. The "…but not on an instance that disabled it" case cannot be an HTTP
    # test for the same reason the invite gate cannot (it is a process-level
    # flag), so it is asserted against the gate dependency directly.
    # One internal domain is declared so the client's "that address looks like a
    # colleague" hint has something real to be driven by.
    os.environ["SHARING_PUBLIC_LINK_EMAIL_ENABLED"] = "True"
    os.environ["SHARING_INTERNAL_EMAIL_DOMAINS"] = json.dumps([INTERNAL_TEST_EMAIL_DOMAIN])
    # Images: a fresh folder per run, and limits small enough to run into.
    os.environ["IMAGE_STORAGE_DIR"] = tempfile.mkdtemp(prefix="checkcheck-test-images-")
    atexit.register(shutil.rmtree, os.environ["IMAGE_STORAGE_DIR"], ignore_errors=True)
    os.environ["IMAGE_MAX_FILE_SIZE_MB"] = "2"
    os.environ["IMAGE_MAX_PER_CARD"] = "4"
    os.environ["IMAGE_QUOTA_PER_USER_MB"] = "1"
    # Webhooks stay OFF here: tests_notification_prefs.py asserts what a locked
    # channel looks like against this instance, and the webhook channel is the
    # one that is locked. Everything about the channel itself is driven in-process
    # with a substituted Config (tests_notification_webhooks.py).

    # Push is deliberately left alone, which since chunk K1 means ON with no
    # VAPID_* configured: the server generates its own key pair on first boot and
    # keeps it in `instance_secret`. That is the default an unconfigured instance
    # gets, and tests_vapid_keys.py asserts the whole of it against this live
    # server. Its default *mode* is off for every type (NOTIFY_DEFAULT_MODES has
    # no push entry), so no other suite gains a push row it did not ask for.
    # A test that needs the channel switched off drives the route function
    # in-process with a substituted Config, the way the webhook tests do.


# Set at module level so it is in place during pytest's collection phase.
set_config_for_test_env()

# ── Postgres docker constants ─────────────────────────────────────────────────
# Dedicated container name + port so this never collides with the dev server
# (5434) or the Playwright E2E suite (5435).
_PG_CONTAINER = "checkcheck-backend-tests-postgres"
_PG_USER = "checkcheck_test"
_PG_PW = "checkcheck_test"
_PG_PORT = 5436
_PG_DB = "checkcheck_test"
_PG_URL = f"postgresql+asyncpg://{_PG_USER}:{_PG_PW}@localhost:{_PG_PORT}/{_PG_DB}"
# ─────────────────────────────────────────────────────────────────────────────


def pytest_addoption(parser):
    parser.addoption(
        "--db",
        default="sqlite",
        choices=["sqlite", "postgres"],
        help="Database backend: 'sqlite' (default, file) or 'postgres' (Docker)",
    )


# ── OIDC mock provider ────────────────────────────────────────────────────────
# A throwaway OpenID Connect provider (oidc_provider_mock) is started in-process
# so the OIDC login flow can be exercised end-to-end without a real IdP. Its URL
# and provider config are injected into the env *before* the server subprocess
# starts, so the server registers the provider's OAuth client at boot.
# tests_oidc_mapping.py skips itself when OIDC_MOCK_SERVER_URL is unset.

_OIDC_TEST_USERS = [
    {
        "sub": "oidc-role-test-user",
        "userinfo": {
            "name": "oidc-role-test-user",
            "email": "oidc-role-test@test.com",
            "given_name": "OIDC Role Test",
            "groups": [OIDC_TEST_ROLE_GROUP],
        },
    },
    {
        "sub": "oidc-relogin-test-user",
        "userinfo": {
            "name": "oidc-relogin-test-user",
            "email": "oidc-relogin-test@test.com",
            "given_name": "OIDC Relogin Test",
            "groups": [OIDC_TEST_ROLE_GROUP],
        },
    },
]

_oidc_mock_ctx = None


def _start_oidc_mock():
    """Start the mock OIDC provider, register the test users, and export the
    provider config the server reads at startup. No-op if the optional
    oidc_provider_mock dependency is not installed."""
    global _oidc_mock_ctx
    try:
        import oidc_provider_mock
        import requests as _requests
    except ImportError:
        logger.warning("oidc_provider_mock not installed — skipping OIDC test setup")
        return

    ctx = oidc_provider_mock.run_server_in_thread(port=0)
    server = ctx.__enter__()
    _oidc_mock_ctx = ctx

    mock_url = f"http://localhost:{server.server_port}"
    os.environ["OIDC_MOCK_SERVER_URL"] = mock_url
    logger.info("OIDC mock server started at %s", mock_url)

    for user in _OIDC_TEST_USERS:
        res = _requests.put(f"{mock_url}/users/{user['sub']}", json=user)
        res.raise_for_status()

    provider_config = {
        "PROVIDER_DISPLAY_NAME": OIDC_TEST_PROVIDER_DISPLAY_NAME,
        "CONFIGURATION_ENDPOINT": f"{mock_url}/.well-known/openid-configuration",
        "CLIENT_ID": "test-client-id",
        "CLIENT_SECRET": "test-client-secret",
        "USER_NAME_ATTRIBUTE": "name",
        "USER_DISPLAY_NAME_ATTRIBUTE": "given_name",
        "USER_MAIL_ATTRIBUTE": "email",
        "USER_GROUPS_ATTRIBUTE": "groups",
        "ROLE_MAPPING": {OIDC_TEST_ROLE_GROUP: [OIDC_TEST_MAPPED_ROLE]},
        # Phase 10 group-share scoping: an OIDC caller may only target groups they
        # themselves belong to. Turned on here so tests_sharing_groups can exercise
        # the restriction; it only affects OIDC-authed callers (local users such as
        # the admin owner are unrestricted), so other suites are unaffected.
        "RESTRICT_USER_SEARCH_TO_OWN_GROUPS": True,
    }
    os.environ["AUTH_OIDC_TOKEN_STORAGE_SECRET"] = "oidc-test-storage-secret-checkcheck"
    os.environ["AUTH_OIDC_PROVIDERS"] = json.dumps([provider_config])
    logger.info("OIDC provider configured with slug '%s'", OIDC_TEST_PROVIDER_SLUG)


def _stop_oidc_mock():
    global _oidc_mock_ctx
    if _oidc_mock_ctx is not None:
        _oidc_mock_ctx.__exit__(None, None, None)
        _oidc_mock_ctx = None


# ── Database lifecycle helpers ────────────────────────────────────────────────


def _docker(*args) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True)


def _setup_postgres() -> str:
    if _docker("info").returncode != 0:
        pytest.exit(
            "--db=postgres requires Docker. Use --db=sqlite if Docker is unavailable.",
            returncode=3,
        )
    logger.info("Removing any leftover postgres container...")
    _docker("stop", _PG_CONTAINER)
    _docker("rm", _PG_CONTAINER)

    logger.info("Starting postgres container '%s'...", _PG_CONTAINER)
    result = _docker(
        "run", "-d",
        "--name", _PG_CONTAINER,
        "-e", f"POSTGRES_USER={_PG_USER}",
        "-e", f"POSTGRES_PASSWORD={_PG_PW}",
        "-e", f"POSTGRES_DB={_PG_DB}",
        "-p", f"{_PG_PORT}:5432",
        "postgres:16-alpine",
    )
    if result.returncode != 0:
        pytest.exit(
            f"docker run failed: {result.stderr.decode().strip()}", returncode=3
        )

    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if _docker(
            "exec", _PG_CONTAINER, "pg_isready", "-U", _PG_USER, "-d", _PG_DB
        ).returncode == 0:
            logger.info("Postgres is ready.")
            return _PG_URL
        time.sleep(0.5)

    pytest.exit("Postgres container did not become ready within 30s.", returncode=3)


def _teardown_postgres():
    logger.info("Stopping and removing postgres container...")
    _docker("stop", _PG_CONTAINER)
    _docker("rm", _PG_CONTAINER)


# ─────────────────────────────────────────────────────────────────────────────


def _rebind_engine_in_test_process(url: str):
    """Point the app's shared async engine at the database under test.

    Tests that do database work in this process (the outbox tests call
    ``drain_once()`` directly) go through ``checkcheckserver.db._session``, whose
    engine is built at *import* time from ``SQL_DATABASE_URL``. Some test modules
    import the app's auth code during collection, which drags that engine in
    before this fixture has chosen the database, so under ``--db=postgres`` it
    would otherwise be left pointing at the SQLite fallback and in-process work
    would silently land in the wrong database. ``_session`` imported the engine by
    value, so both modules have to be rebound.
    """
    from sqlalchemy.ext.asyncio import create_async_engine

    import checkcheckserver.db._engine as engine_module
    import checkcheckserver.db._session as session_module

    engine = create_async_engine(url, future=True)
    engine_module.db_engine = engine
    session_module.db_engine = engine


@pytest.fixture(scope="session")
def database(request):
    db = request.config.getoption("--db")

    if db == "postgres":
        url = _setup_postgres()
    else:
        # Set by test_defaults.env, overridable through tests/.env or the env.
        reset = os.getenv("CHECKCHECK_TESTS_RESET_DB", "True").lower() in (
            "true",
            "1",
            "t",
            "y",
            "yes",
        )
        if reset:
            Path(DB_PATH).unlink(missing_ok=True)
            logger.info("Deleted SQLite DB at %s", DB_PATH)
        url = f"sqlite+aiosqlite:///{DB_PATH}"
        logger.info("SQLite DB will persist at %s after the run.", DB_PATH)

    os.environ["SQL_DATABASE_URL"] = url
    logger.info("Database URL: %s", url.replace(_PG_PW, "***"))
    _rebind_engine_in_test_process(url)

    yield

    if db == "postgres":
        _teardown_postgres()


# ── mail harness ──────────────────────────────────────────────────────────────


@pytest.fixture
def mail_capture():
    """A capturing email transport, installed for the duration of one test.

    Every message an in-process caller sends through
    ``notify.transports.get_email_transport()`` lands in ``.sent`` (the
    :class:`OutgoingEmail`) and ``.messages`` (the rendered MIME message)
    instead of going anywhere. Set ``.raise_on_send`` to a
    ``TransientEmailError``/``PermanentEmailError`` to make the next send fail,
    which is how the dispatcher's retry and dead-letter behaviour gets tested.

    Scope note: this patches the *test* process, not the server subprocess that
    conftest boots. It is for code called directly from a test (the dispatcher's
    ``drain_once()``), not for mail triggered by an HTTP request against the live
    server. That is not a gap: the test environment runs the server with
    NOTIFY_DISPATCH_IN_PROCESS=False, so a row queued over HTTP stays in the
    outbox until a test drains it here and sees the message.
    """
    from checkcheckserver.config import Config
    from checkcheckserver.notify.transports import (
        CapturingEmailTransport,
        reset_email_transport,
        set_email_transport,
    )

    # The test environment has mail switched off, so give the capturing
    # transport a config that looks like a configured instance. Otherwise every
    # captured message would render without a sender address.
    transport = CapturingEmailTransport(
        Config(
            EMAIL_ENABLED=True,
            EMAIL_TRANSPORT="null",
            EMAIL_FROM_ADDRESS=MAIL_CAPTURE_FROM_ADDRESS,
        )
    )
    set_email_transport(transport)
    try:
        yield transport
    finally:
        reset_email_transport()


# The most recent server output lines. Every line is also logged at DEBUG, which
# a normal run does not show; this buffer is what a startup failure prints.
_SERVER_OUTPUT_TAIL_LINES = 80
_server_output_tail: deque[str] = deque(maxlen=_SERVER_OUTPUT_TAIL_LINES)
_server_logger_thread: threading.Thread | None = None


def _start_server() -> subprocess.Popen:
    """Boot the backend exactly as run_dev_backend_server_with_oidc.sh does:
    ``python ./checkcheckserver/main.py`` from the backend dir, so __main__ and
    the CWD are set up the way the provisioner expects."""
    global _server_logger_thread
    proc = subprocess.Popen(
        [sys.executable, str(CHECKCHECK_MAIN)],
        env=dict(os.environ),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        cwd=str(BACKEND_DIR),
    )

    def _stream():
        for raw in proc.stdout:
            line = raw.decode(errors="replace").rstrip()
            if line:
                _server_output_tail.append(line)
                logger.debug("[server] %s", line)

    _server_logger_thread = threading.Thread(
        target=_stream, daemon=True, name="server-logger"
    )
    _server_logger_thread.start()
    return proc


def _abort_server_startup(server_proc: subprocess.Popen, reason: str):
    """Stop everything startup has begun and end the session with the server's
    last output in the message.

    This runs before ``live_server`` reaches its ``yield``, so the fixture's own
    teardown never runs. Without stopping the OIDC mock here, its non-daemon
    werkzeug thread keeps pytest alive forever after ``pytest.exit``.
    """
    if server_proc.poll() is None:
        server_proc.terminate()
        try:
            server_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server_proc.kill()
            server_proc.wait()
    # Let the reader drain what the dead process wrote last (the traceback).
    if _server_logger_thread is not None:
        _server_logger_thread.join(timeout=5)
    _stop_oidc_mock()
    tail = "\n".join(_server_output_tail) or "(the server wrote no output)"
    logger.error("%s Last server output:\n%s", reason, tail)
    pytest.exit(
        f"{reason}\n--- last {_SERVER_OUTPUT_TAIL_LINES} lines of server output ---\n"
        f"{tail}",
        returncode=3,
    )


@pytest.fixture(scope="session", autouse=True)
def live_server(database):
    import requests
    from utils import get_server_base_url, authorize_for_access_token

    # Start the OIDC mock first so AUTH_OIDC_PROVIDERS is in the env the server
    # subprocess inherits.
    _start_oidc_mock()

    logger.info("Starting CheckCheck server subprocess...")
    server_proc = _start_server()

    base_url = get_server_base_url()
    timeout_sec = 60
    deadline = time.monotonic() + timeout_sec
    last_log = time.monotonic()

    logger.info("Waiting for server at %s ...", base_url)
    while True:
        now = time.monotonic()

        # Detect an early crash so we surface the traceback instead of timing out.
        if server_proc.poll() is not None:
            _abort_server_startup(
                server_proc,
                f"Server process exited unexpectedly with code {server_proc.returncode}.",
            )

        if now > deadline:
            _abort_server_startup(
                server_proc,
                f"Server did not become healthy within {timeout_sec}s, aborting.",
            )

        if now - last_log >= 10:
            logger.info("  still waiting for server... (%ds elapsed)",
                        int(now - (deadline - timeout_sec)))
            last_log = now

        try:
            r = requests.get(f"{base_url}/api/health")
            r.raise_for_status()
            if r.json().get("healthy"):
                break
        except (requests.HTTPError, requests.ConnectionError):
            pass
        time.sleep(1)

    logger.info("Server is up — logging in as admin '%s'.", ADMIN_USER_NAME)
    try:
        authorize_for_access_token(
            username=ADMIN_USER_NAME,
            pw=ADMIN_USER_PW,
            set_as_global_default_login=True,
        )
    except Exception as exc:
        _abort_server_startup(server_proc, f"Admin login after startup failed: {exc!r}.")

    logger.info("Server ready — starting test run.")

    stop_event = threading.Event()

    def _monitor():
        while not stop_event.is_set():
            if server_proc.poll() is not None:
                logger.error(
                    "Server process died unexpectedly (exit code %s)",
                    server_proc.returncode,
                )
                os._exit(1)
            time.sleep(1)

    monitor_thread = threading.Thread(target=_monitor, daemon=True)
    monitor_thread.start()

    yield

    stop_event.set()
    monitor_thread.join()
    server_proc.terminate()
    try:
        server_proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        server_proc.kill()
        server_proc.wait()
    _stop_oidc_mock()
    logger.info("Test session complete — server shut down.")
