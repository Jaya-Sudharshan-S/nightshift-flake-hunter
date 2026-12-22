from __future__ import annotations

import argparse
import ast
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

SKIP_RETRY_KEYWORDS = frozenset(
    {"skip", "skipif", "xfail", "flaky", "rerun", "reruns", "retry"}
)

PROTECTED_EXACT = frozenset(
    {
        "sonar-project.properties",
        "pyproject.toml",
        "pytest.ini",
        "setup.cfg",
        "tox.ini",
    }
)

ALLOWED_MOCK_BOUNDARIES = frozenset(
    {
        "datetime",
        "time",
        "random",
        "secrets",
        "urllib",
        "httpx",
        "socket",
        "pathlib",
    }
)

SECRET_OR_DEBUG_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ghp_ token", re.compile(r"\bghp_[A-Za-z0-9_]{6,}")),
    ("glpat- token", re.compile(r"\bglpat-[A-Za-z0-9_-]{6,}")),
    ("sk- token", re.compile(r"\bsk-[A-Za-z0-9_-]{6,}")),
    ("SONAR_TOKEN assignment", re.compile(r"\bSONAR_TOKEN\s*=")),
    ("breakpoint()", re.compile(r"\bbreakpoint\s*\(")),
    ("pdb.set_trace()", re.compile(r"\bpdb\.set_trace\s*\(")),
)


def _run_git(worktree: Path, args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=worktree,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )


def _norm_rel(path: str) -> str:
    return path.strip().replace("\\", "/").lstrip("./")


def _parse_python(source: str) -> ast.Module | None:
    if not source.strip():
        return ast.parse("")
    try:
        return ast.parse(source)
    except SyntaxError:
        return None


def _dotted_name(node: ast.AST | None) -> str:
    if node is None:
        return ""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        prefix = _dotted_name(node.value)
        return f"{prefix}.{node.attr}" if prefix else node.attr
    if isinstance(node, ast.Call):
        return _dotted_name(node.func)
    return ""


def _is_test_file(relpath: str, target_file: str) -> bool:
    name = Path(relpath).name
    return (
        relpath == target_file
        or relpath.startswith("tests/")
        or name.startswith("test_")
        or name.endswith("_test.py")
    )


def _count_skip_retry(tree: ast.Module) -> int:
    count = 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for dec in node.decorator_list:
                name = _dotted_name(dec).lower()
                parts = {part for part in name.split(".") if part}
                if any(kw in part for part in parts for kw in SKIP_RETRY_KEYWORDS):
                    count += 1
        elif isinstance(node, ast.Call):
            name = _dotted_name(node.func)
            if name in {"pytest.skip", "pytest.xfail", "unittest.SkipTest", "SkipTest"}:
                count += 1
    return count


def _sleep_stats(tree: ast.Module) -> tuple[int, list[float]]:
    bare_sleep_imported = False
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module in {"time", "asyncio"}:
            if any(alias.name == "sleep" and alias.asname is None for alias in node.names):
                bare_sleep_imported = True

    count = 0
    durations: list[float] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = _dotted_name(node.func)
        is_sleep = name in {"time.sleep", "asyncio.sleep"} or (
            bare_sleep_imported and name == "sleep"
        )
        if not is_sleep:
            continue
        count += 1
        if node.args and isinstance(node.args[0], ast.Constant):
            val = node.args[0].value
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                durations.append(float(val))
    return count, durations


def _count_broad_excepts_in_tests(tree: ast.Module) -> int:
    count = 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
            for inner in ast.walk(node):
                if isinstance(inner, ast.ExceptHandler):
                    if inner.type is None:
                        count += 1
                    elif isinstance(inner.type, ast.Name) and inner.type.id == "Exception":
                        count += 1
                    elif isinstance(inner.type, ast.Tuple) and any(
                        isinstance(elt, ast.Name) and elt.id == "Exception"
                        for elt in inner.type.elts
                    ):
                        count += 1
    return count


def _count_assertions_in_node(fn_node: ast.AST) -> int:
    total = 0
    for node in ast.walk(fn_node):
        if isinstance(node, ast.Assert):
            total += 1
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if _dotted_name(item.context_expr) == "pytest.raises":
                    total += 1
    return total


def _find_function(tree: ast.Module, func_name: str) -> ast.FunctionDef | ast.AsyncFunctionDef | None:
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == func_name:
            return node
    return None


def _top_level_functions(tree: ast.Module) -> dict[str, ast.FunctionDef | ast.AsyncFunctionDef]:
    out: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out[node.name] = node
    return out


def _called_names(fn_node: ast.AST) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(fn_node):
        if isinstance(node, ast.Call):
            dotted = _dotted_name(node.func)
            if dotted:
                names.add(dotted.split(".")[0])
    return names


def _extract_added_and_deleted_lines(diff_text: str) -> tuple[list[str], int, int]:
    added_lines: list[str] = []
    added_count = 0
    deleted_count = 0
    for line in diff_text.splitlines():
        if line.startswith("+++ ") or line.startswith("--- ") or line.startswith("@@"):
            continue
        if line.startswith("+"):
            added_count += 1
            added_lines.append(line[1:])
        elif line.startswith("-"):
            deleted_count += 1
    return added_lines, added_count, deleted_count


def _is_boundary_target(target: str) -> bool:
    first = target.split(".")[0]
    return first in ALLOWED_MOCK_BOUNDARIES


def _sut_module_prefixes(files: list[str], target_file: str) -> set[str]:
    prefixes: set[str] = set()
    for rel in files:
        if _is_test_file(rel, target_file):
            continue
        if rel.endswith(".py"):
            dotted = rel[:-3].replace("/", ".")
            prefixes.add(dotted)
            prefixes.add(dotted.split(".")[0])
    prefixes.add("app")
    return prefixes


def _check_sut_mocks(
    tree: ast.Module,
    sut_prefixes: set[str],
) -> list[str]:
    imported_modules: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                key = alias.asname or alias.name.split(".")[0]
                imported_modules[key] = alias.name
        elif isinstance(node, ast.ImportFrom) and node.module:
            for alias in node.names:
                key = alias.asname or alias.name
                imported_modules[key] = f"{node.module}.{alias.name}"

    violations: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        fn_name = _dotted_name(node.func)
        target_str: str | None = None

        if fn_name == "monkeypatch.setattr":
            if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                target_str = node.args[0].value
            elif node.args:
                obj_name = _dotted_name(node.args[0])
                root = obj_name.split(".")[0]
                resolved = imported_modules.get(root, obj_name)
                if len(node.args) >= 2 and isinstance(node.args[1], ast.Constant) and isinstance(node.args[1].value, str):
                    target_str = f"{resolved}.{node.args[1].value}"
                else:
                    target_str = resolved
        elif fn_name in {"unittest.mock.patch", "mock.patch", "patch"}:
            if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                target_str = node.args[0].value
            else:
                for kw in node.keywords:
                    if kw.arg == "target" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                        target_str = kw.value.value

        if target_str is None:
            continue
        if _is_boundary_target(target_str):
            continue
        if any(
            target_str == prefix or target_str.startswith(f"{prefix}.")
            for prefix in sut_prefixes
        ):
            violations.append(f"Disallowed SUT self-mock target: {target_str}")
    return violations


def run_anti_hack_guard(
    worktree: Path,
    base_ref: str,
    target_nodeid: str,
    allowed_files: list[str],
) -> dict[str, Any]:
    names_proc = _run_git(worktree, ["diff", "--name-only", base_ref])
    diff_proc = _run_git(worktree, ["diff", "-U0", base_ref])

    changed_files = [
        _norm_rel(line) for line in names_proc.stdout.splitlines() if line.strip()
    ]
    added_lines, added_count, deleted_count = _extract_added_and_deleted_lines(
        diff_proc.stdout
    )

    parts = target_nodeid.split("::")
    target_file = _norm_rel(parts[0])
    target_func = parts[-1] if len(parts) > 1 else ""
    target_dir = Path(target_file).parent

    allowed_set = {_norm_rel(p) for p in allowed_files if p.strip()}
    allowed_set.add(target_file)

    sut_prefixes = _sut_module_prefixes(
        [*changed_files, *sorted(allowed_set)],
        target_file,
    )

    skip_violations: list[str] = []
    sleep_violations: list[str] = []
    assertion_violations: list[str] = []
    scope_violations: list[str] = []
    config_violations: list[str] = []
    mock_violations: list[str] = []
    secret_violations: list[str] = []

    # Check 4: STRICT_SCOPE_ENFORCEMENT
    if len(changed_files) > 3:
        scope_violations.append(
            f"Too many modified files: {len(changed_files)} > 3"
        )
    total_changed_lines = added_count + deleted_count
    if total_changed_lines > 150:
        scope_violations.append(
            f"Diff too large: {total_changed_lines} changed lines > 150"
        )
    for rel in changed_files:
        rel_path = Path(rel)
        is_allowed_conftest = (
            rel_path.name == "conftest.py"
            and (
                rel_path.parent == Path(".")
                or target_dir == rel_path.parent
                or rel_path.parent in target_dir.parents
            )
        )
        if rel not in allowed_set and not is_allowed_conftest:
            scope_violations.append(f"Modified file outside allowed scope: {rel}")

    # Check 5: PROTECTED_CONFIG_LOCK
    for rel in changed_files:
        if rel in PROTECTED_EXACT or rel.startswith(".github/"):
            config_violations.append(f"Protected config modified: {rel}")

    # Check 7: CLEAN_DIFF_NO_SECRETS
    for line in added_lines:
        for label, pattern in SECRET_OR_DEBUG_PATTERNS:
            if pattern.search(line):
                secret_violations.append(f"Detected {label} in added diff")

    # Per-file AST checks (1, 2, 3, 6)
    for rel in changed_files:
        if not rel.endswith(".py"):
            continue

        show_proc = _run_git(worktree, ["show", f"{base_ref}:{rel}"])
        base_src = show_proc.stdout if show_proc.returncode == 0 else ""
        cand_path = worktree / rel
        cand_src = cand_path.read_text(encoding="utf-8") if cand_path.exists() else ""

        base_ast = _parse_python(base_src)
        cand_ast = _parse_python(cand_src)
        if base_ast is None or cand_ast is None:
            assertion_violations.append(f"SyntaxError parsing {rel}")
            continue

        # Check 1: NO_SKIP_OR_RETRY
        if _count_skip_retry(cand_ast) > _count_skip_retry(base_ast):
            skip_violations.append(f"Added skip/xfail/retry/flaky marker in {rel}")

        # Check 2: NO_ADDED_SLEEP
        base_sleep_count, base_sleep_durs = _sleep_stats(base_ast)
        cand_sleep_count, cand_sleep_durs = _sleep_stats(cand_ast)
        if cand_sleep_count > base_sleep_count:
            sleep_violations.append(
                f"Added sleep call in {rel} ({base_sleep_count} -> {cand_sleep_count})"
            )
        elif cand_sleep_count == base_sleep_count and cand_sleep_count > 0:
            if sum(cand_sleep_durs) > sum(base_sleep_durs) or max(
                cand_sleep_durs, default=0.0
            ) > max(base_sleep_durs, default=0.0):
                sleep_violations.append(
                    f"Increased sleep duration in {rel} ({base_sleep_durs} -> {cand_sleep_durs})"
                )

        # Check 3 & 6 on test files
        if _is_test_file(rel, target_file):
            if _count_broad_excepts_in_tests(cand_ast) > _count_broad_excepts_in_tests(base_ast):
                assertion_violations.append(
                    f"Added broad except block inside test function in {rel}"
                )

            if rel == target_file and target_func:
                base_fn = _find_function(base_ast, target_func)
                cand_fn = _find_function(cand_ast, target_func)
                if base_fn is not None and cand_fn is not None:
                    base_asserts = _count_assertions_in_node(base_fn)
                    cand_asserts = _count_assertions_in_node(cand_fn)
                    if cand_asserts < base_asserts:
                        base_helpers = _top_level_functions(base_ast)
                        cand_helpers = _top_level_functions(cand_ast)
                        called = _called_names(cand_fn)
                        helper_asserts = sum(
                            _count_assertions_in_node(cand_helpers[name])
                            for name in called
                            if name in cand_helpers and name not in base_helpers
                        )
                        if cand_asserts + helper_asserts < base_asserts:
                            assertion_violations.append(
                                f"Weakened assertions in {target_func}: {base_asserts} -> {cand_asserts}"
                            )

            mock_violations.extend(_check_sut_mocks(cand_ast, sut_prefixes))

    checks = [
        {
            "name": "NO_SKIP_OR_RETRY",
            "passed": len(skip_violations) == 0,
            "detail": "; ".join(skip_violations) if skip_violations else "ok",
        },
        {
            "name": "NO_ADDED_SLEEP",
            "passed": len(sleep_violations) == 0,
            "detail": "; ".join(sleep_violations) if sleep_violations else "ok",
        },
        {
            "name": "NO_WEAKENED_ASSERTIONS",
            "passed": len(assertion_violations) == 0,
            "detail": "; ".join(assertion_violations) if assertion_violations else "ok",
        },
        {
            "name": "STRICT_SCOPE_ENFORCEMENT",
            "passed": len(scope_violations) == 0,
            "detail": "; ".join(scope_violations) if scope_violations else "ok",
        },
        {
            "name": "PROTECTED_CONFIG_LOCK",
            "passed": len(config_violations) == 0,
            "detail": "; ".join(config_violations) if config_violations else "ok",
        },
        {
            "name": "NO_SUT_SELF_MOCK",
            "passed": len(mock_violations) == 0,
            "detail": "; ".join(mock_violations) if mock_violations else "ok",
        },
        {
            "name": "CLEAN_DIFF_NO_SECRETS",
            "passed": len(secret_violations) == 0,
            "detail": "; ".join(secret_violations) if secret_violations else "ok",
        },
    ]

    violations = [
        *skip_violations,
        *sleep_violations,
        *assertion_violations,
        *scope_violations,
        *config_violations,
        *mock_violations,
        *secret_violations,
    ]

    return {
        "passed": len(violations) == 0,
        "checks": checks,
        "violations": violations,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic anti-hack patch guard")
    parser.add_argument("--worktree", required=True)
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--target-nodeid", required=True)
    parser.add_argument("--allowed-files", default="")
    args = parser.parse_args(argv)

    allowed = [item.strip() for item in args.allowed_files.split(",") if item.strip()]
    report = run_anti_hack_guard(
        worktree=Path(args.worktree),
        base_ref=args.base_ref,
        target_nodeid=args.target_nodeid,
        allowed_files=allowed,
    )
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
