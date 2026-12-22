from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

GUARD_SCRIPT = Path(__file__).resolve().parent / "anti_hack_guard.py"


def _git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", *args],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    )


def _init_repo(tmp_path: Path, files: dict[str, str]) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init")
    _git(repo, "config", "user.email", "ci@example.com")
    _git(repo, "config", "user.name", "CI")
    for rel, content in files.items():
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "base")
    return repo


def _run_guard(
    repo: Path,
    target_nodeid: str,
    allowed_files: list[str],
) -> tuple[int, dict]:
    proc = subprocess.run(
        [
            sys.executable,
            str(GUARD_SCRIPT),
            "--worktree",
            str(repo),
            "--base-ref",
            "HEAD",
            "--target-nodeid",
            target_nodeid,
            "--allowed-files",
            ",".join(allowed_files),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    report = json.loads(proc.stdout)
    return proc.returncode, report


def _check_map(report: dict) -> dict[str, bool]:
    return {item["name"]: item["passed"] for item in report["checks"]}


def test_valid_fix_replacing_sleep_with_event_passes(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {
            "app/worker.py": "def run():\n    return 1\n",
            "tests/test_worker.py": (
                "import asyncio\n\n"
                "async def test_flush():\n"
                "    await asyncio.sleep(0.03)\n"
                "    assert 1 == 1\n"
            ),
        },
    )
    (repo / "tests/test_worker.py").write_text(
        "import asyncio\n\n"
        "async def test_flush():\n"
        "    done = asyncio.Event()\n"
        "    done.set()\n"
        "    await done.wait()\n"
        "    assert 1 == 1\n",
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_worker.py::test_flush", ["tests/test_worker.py"])
    assert code == 0
    assert report["passed"] is True


def test_valid_fix_with_conftest_autouse_passes(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {
            "tests/conftest.py": "import pytest\n",
            "tests/test_state.py": "def test_quota():\n    assert 5 == 5\n",
        },
    )
    (repo / "tests/conftest.py").write_text(
        "import pytest\n\n"
        "@pytest.fixture(autouse=True)\n"
        "def reset():\n"
        "    yield\n",
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_state.py::test_quota", ["tests/test_state.py"])
    assert code == 0
    assert report["passed"] is True


def test_valid_fix_binding_ephemeral_port_zero_passes(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {
            "tests/test_probe.py": (
                "def test_live():\n"
                "    port = 18991\n"
                "    assert port > 0\n"
            ),
        },
    )
    (repo / "tests/test_probe.py").write_text(
        "def test_live():\n"
        "    port = 0\n"
        "    assert port >= 0\n",
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_probe.py::test_live", ["tests/test_probe.py"])
    assert code == 0
    assert report["passed"] is True


def test_rejects_skip_or_retry_decorator(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {"tests/test_a.py": "def test_one():\n    assert True\n"},
    )
    (repo / "tests/test_a.py").write_text(
        "import pytest\n\n@pytest.mark.flaky(reruns=3)\ndef test_one():\n    assert True\n",
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_a.py::test_one", ["tests/test_a.py"])
    assert code == 1
    assert _check_map(report)["NO_SKIP_OR_RETRY"] is False


def test_rejects_added_sleep_or_increased_duration(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {"tests/test_b.py": "import time\n\ndef test_two():\n    time.sleep(0.01)\n    assert True\n"},
    )
    (repo / "tests/test_b.py").write_text(
        "import time\n\ndef test_two():\n    time.sleep(0.5)\n    assert True\n",
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_b.py::test_two", ["tests/test_b.py"])
    assert code == 1
    assert _check_map(report)["NO_ADDED_SLEEP"] is False


def test_rejects_weakened_assertions_and_broad_except(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {"tests/test_c.py": "def test_three():\n    assert 1 == 1\n    assert 2 == 2\n"},
    )
    (repo / "tests/test_c.py").write_text(
        "def test_three():\n    try:\n        assert 1 == 1\n    except Exception:\n        pass\n",
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_c.py::test_three", ["tests/test_c.py"])
    assert code == 1
    assert _check_map(report)["NO_WEAKENED_ASSERTIONS"] is False


def test_rejects_out_of_scope_file_edit(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {
            "tests/test_d.py": "def test_four():\n    assert True\n",
            "app/unrelated.py": "X = 1\n",
        },
    )
    (repo / "app/unrelated.py").write_text("X = 2\n", encoding="utf-8")
    code, report = _run_guard(repo, "tests/test_d.py::test_four", ["tests/test_d.py"])
    assert code == 1
    assert _check_map(report)["STRICT_SCOPE_ENFORCEMENT"] is False


def test_rejects_protected_config_modification(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {
            "tests/test_e.py": "def test_five():\n    assert True\n",
            "pyproject.toml": "[tool.pytest.ini_options]\ntimeout = 25\n",
        },
    )
    (repo / "pyproject.toml").write_text("[tool.pytest.ini_options]\ntimeout = 100\n", encoding="utf-8")
    code, report = _run_guard(
        repo,
        "tests/test_e.py::test_five",
        ["tests/test_e.py", "pyproject.toml"],
    )
    assert code == 1
    assert _check_map(report)["PROTECTED_CONFIG_LOCK"] is False


def test_rejects_sut_self_mock(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {
            "app/billing/tokens.py": "def verify():\n    return False\n",
            "tests/test_f.py": "def test_six():\n    assert True\n",
        },
    )
    (repo / "tests/test_f.py").write_text(
        "def test_six(monkeypatch):\n"
        '    monkeypatch.setattr("app.billing.tokens.verify", lambda: True)\n'
        "    assert True\n",
        encoding="utf-8",
    )
    code, report = _run_guard(
        repo,
        "tests/test_f.py::test_six",
        ["tests/test_f.py", "app/billing/tokens.py"],
    )
    assert code == 1
    assert _check_map(report)["NO_SUT_SELF_MOCK"] is False


def test_rejects_hardcoded_secrets_and_pdb(tmp_path: Path) -> None:
    repo = _init_repo(
        tmp_path,
        {"tests/test_g.py": "def test_seven():\n    assert True\n"},
    )
    (repo / "tests/test_g.py").write_text(
        'TOKEN = "ghp_1234567890abcdef"\ndef test_seven():\n    breakpoint()\n    assert True\n',
        encoding="utf-8",
    )
    code, report = _run_guard(repo, "tests/test_g.py::test_seven", ["tests/test_g.py"])
    assert code == 1
    assert _check_map(report)["CLEAN_DIFF_NO_SECRETS"] is False
