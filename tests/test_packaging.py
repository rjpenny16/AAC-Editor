import importlib.util
import os
import re
import subprocess
import sys
from pathlib import Path
from xml.etree import ElementTree

import pytest

import tdsnap

ROOT = Path(__file__).parents[1]


def read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def test_version_has_one_source_and_is_ready_for_release():
    project = read("pyproject.toml")
    assert tdsnap.__version__ == "2.4.0rc1"
    assert 'dynamic = ["version"]' in project
    assert 'version = { attr = "tdsnap.__version__" }' in project
    assert f'\nversion = "{tdsnap.__version__}"' not in project


def _requested_execution_level(name: str) -> dict:
    manifest = ElementTree.parse(ROOT / "packaging" / name)
    level = manifest.find(
        ".//{urn:schemas-microsoft-com:asm.v3}requestedExecutionLevel"
    )
    assert level is not None, f"{name} states no requestedExecutionLevel"
    return level.attrib


def test_unsigned_build_never_requests_uiaccess():
    """The default build is the unsigned one, and it must not ask for uiAccess.

    Windows will not start a uiAccess="true" executable without a trusted
    Authenticode signature, so an unsigned build that embedded it would ship a
    binary nobody can launch.
    """
    assert _requested_execution_level("aac-editor.manifest") == {
        "level": "asInvoker", "uiAccess": "false",
    }

    spec = read("packaging/tdsnap.spec")
    # The default with nothing set is the unsigned manifest; only build.ps1
    # under -Sign asks for the other one.
    assert 'os.environ.get("AAC_EDITOR_MANIFEST", "asinvoker")' in spec
    assert "uac_uiaccess" not in spec

    build = read("packaging/build.ps1")
    assert '$manifestMode = if ($Sign) { "uiaccess" } else { "asinvoker" }' in build
    # Nothing else may choose it: an unsigned release build gets asinvoker
    # whatever the environment says, because build.ps1 sets the variable.
    assert '$env:AAC_EDITOR_MANIFEST = $manifestMode' in build


def test_the_manifest_is_chosen_from_an_allow_list_not_a_path():
    """The manifest decides what the process may do, so the build must not
    accept an arbitrary one from the environment."""
    spec = read("packaging/tdsnap.spec")
    assert '"asinvoker": "aac-editor.manifest"' in spec
    assert '"uiaccess": "aac-editor-uiaccess.manifest"' in spec
    assert "AAC_EDITOR_MANIFEST must be one of" in spec
    assert "manifest=manifest_path," in spec


def test_the_signed_manifest_differs_only_in_uiaccess():
    """The day a certificate arrives, turning uiAccess on is a build flag
    rather than a hand edit through guardrails that throw."""
    signed = _requested_execution_level("aac-editor-uiaccess.manifest")
    assert signed == {"level": "asInvoker", "uiAccess": "true"}

    # Administrator is never requested up front in either build: elevation is
    # asked for at the moment Grid 3 needs it, not for the whole session.
    unsigned = _requested_execution_level("aac-editor.manifest")
    assert signed["level"] == unsigned["level"] == "asInvoker"


def test_a_uiaccess_binary_is_refused_unless_it_is_validly_signed():
    """The invariant, and it is checked whatever the caller said to expect."""
    verifier = read("packaging/verify_manifest.ps1")
    assert "Get-AuthenticodeSignature" in verifier
    assert '$signature.Status -ne "Valid"' in verifier
    assert "Windows would refuse to start it" in verifier

    # Signing happens before verification for exactly that reason.
    build = read("packaging/build.ps1")
    sign_first = build.index("if ($Sign) { Sign-File $exe }")
    verify_after = build.index("verify_manifest.ps1\" -Executable $exe -Expect")
    assert sign_first < verify_after


def test_the_build_refuses_to_ship_without_both_engines():
    spec = read("packaging/tdsnap.spec")
    assert 'for package in ("llama_cpp", "uiautomation")' in spec
    assert "Required packaged dependency is missing" in spec
    assert "except Exception" not in spec


def test_the_installer_lands_under_program_files():
    installer = read("packaging/installer.iss")
    assert "DefaultDirName={autopf}\\AAC Editor" in installer
    assert "DisableDirPage=yes" in installer
    assert "UsePreviousAppDir=no" in installer
    assert "PrivilegesRequired=admin" in installer
    assert 'Source: "..\\dist\\AACEditor\\*"; DestDir: "{app}"' in installer
    assert 'Filename: "{app}\\AAC Editor.exe"' in installer
    assert "Permissions: users-" not in installer


def test_packaged_executable_manifest_is_extracted_from_the_binary():
    verifier = read("packaging/verify_manifest.ps1")
    assert "FindResource" in verifier
    assert "No embedded application manifest was found" in verifier

    executable = ROOT / "dist" / "AACEditor" / "AAC Editor.exe"
    if sys.platform != "win32" or not executable.exists():
        pytest.skip("packaged executable is validated by Package smoke CI")
    result = subprocess.run(
        [
            "powershell", "-ExecutionPolicy", "Bypass", "-File",
            str(ROOT / "packaging" / "verify_manifest.ps1"),
            "-Executable", str(executable),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "Verified embedded" in result.stdout


def test_local_signing_is_explicit_and_fails_without_configuration():
    script = read("packaging/build.ps1")
    assert "AAC_EDITOR_SIGNING_THUMBPRINT" in script
    assert "New-SelfSignedCertificate" not in script
    assert "Import-Certificate" not in script
    assert '[ValidateSet("All", "App", "Installer")]' in script
    assert '"/fd", "SHA256"' in script

    if sys.platform != "win32":
        pytest.skip("local Authenticode guard is Windows-only")
    env = os.environ.copy()
    env.pop("AAC_EDITOR_SIGNING_THUMBPRINT", None)
    result = subprocess.run(
        [
            "powershell", "-ExecutionPolicy", "Bypass", "-File",
            str(ROOT / "packaging" / "build.ps1"), "-Sign",
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert result.returncode != 0
    assert "Signing was requested" in result.stderr


def test_release_is_tag_exact_attested_and_smoke_tested():
    workflow = read(".github/workflows/release.yml")
    assert "ref: ${{ env.RELEASE_TAG }}" in workflow
    assert "git describe --exact-match --tags HEAD" in workflow
    assert "Source version $version does not match tag" in workflow
    assert "signpath" not in workflow.lower()
    assert "AAC_EDITOR_SIGNING_THUMBPRINT" not in workflow
    assert "Get-AuthenticodeSignature" not in workflow
    assert "packaging/smoke_test.ps1" in workflow
    assert "actions/attest@" in workflow
    assert "Get-FileHash $installer -Algorithm SHA256" in workflow
    assert "draft: true" in workflow
    assert "Windows protected your PC" in workflow
    assert "python -m pip install --constraint packaging/release-constraints.txt pip" in workflow

    smoke = read("packaging/smoke_test.ps1")
    assert "Get-AuthenticodeSignature" not in smoke
    assert "verify_manifest.ps1" in smoke
    assert 'Invoke-RestMethod "$base/api/health"' in smoke
    assert "Packaged version" in smoke
    assert "unins000.exe" in smoke

    package_workflow = read(".github/workflows/package-smoke.yml")
    assert "New-SelfSignedCertificate" not in package_workflow
    assert "-Sign" not in package_workflow
    assert "packaging/smoke_test.ps1" in package_workflow


def test_project_metadata_is_the_dependency_source_of_truth():
    project = read("pyproject.toml")
    assert not (ROOT / "requirements.txt").exists()
    assert not (ROOT / "scripts" / "make_icon.py").exists()
    assert "python -m pip install ." in read("launch.bat")
    assert "python3 -m pip install ." in read("launch.sh")
    assert '"requests' not in project
    assert "coverage[toml]" in project
    assert "pip-audit" in project
    assert "ruff" in project

    # Every direct release input is pinned exactly; Dependabot moves the numbers.
    constraints = read("packaging/release-constraints.txt")
    for name in ("pip", "pytest", "pyinstaller", "llama-cpp-python"):
        # Two parts or more: pip itself numbers its feature releases 26.3.
        assert re.search(rf"^{re.escape(name)}==\d+(\.\d+)+$", constraints, re.M), name

    quality_workflow = read(".github/workflows/tests.yml")
    assert "python -m pip_audit ." in quality_workflow


def test_repository_hygiene_covers_windows_and_grid3():
    attributes = read(".gitattributes")
    assert "*.bat text eol=crlf" in attributes
    assert "*.ps1 text eol=crlf" in attributes
    assert "*.png binary" in attributes

    issue_template = read(".github/ISSUE_TEMPLATE/bug_report.yml")
    assert "Live Grid 3 editing" in issue_template


def test_release_documentation_says_unsigned_and_how_to_verify():
    readme = read("README.md")
    contributing = read("CONTRIBUTING.md")
    security = read("SECURITY.md")

    assert "Releases are not code-signed" in readme
    assert "Windows protected your PC" in readme
    assert "gh attestation verify" in readme
    assert "UIAccess" not in readme
    assert "SignPath" not in readme
    assert "Releases are not code-signed" in contributing
    assert 'uiAccess="false"' in contributing
    assert "SIGNPATH" not in contributing
    assert "Releases are not code-signed" in security
    assert not (ROOT / "docs" / "UIACCESS_TESTING.md").exists()


def test_launch_scripts_never_close_a_running_copy_and_try_the_ai_extra():
    """REL-007 / REL-028 (roadmap A9).

    The scripts used to POST /api/quit to whatever answered on port 8765,
    which closed the installed app (and its unsaved work) whenever launch.bat
    was double-clicked. They now leave it running; ``python -m tdsnap.web``
    brings an open copy to the front. They also try to install the AI extra
    from prebuilt wheels only, so a launch.bat copy has the same built-in
    engine as the installer when one is available for this Python.
    """
    for name in ("launch.bat", "launch.sh"):
        script = read(name)
        assert "/api/quit" not in script, name
        assert ".[ai]" in script, name
        assert "--only-binary llama-cpp-python" in script, name
        assert "-m tdsnap.web" in script, name


def test_the_same_suggestion_engine_is_installed_everywhere():
    """The engine's Windows builds do not all run on the same computers.

    0.3.30 to 0.3.33 and 0.3.38 were compiled for AVX-512, which most laptops
    lack; 0.3.34 to 0.3.36 were not. An unpinned install took whichever was
    newest, so suggestions worked or crashed depending on the day.
    """
    for name in ("launch.bat", "launch.sh"):
        script = read(name).replace("\\", "/")
        assert "--constraint packaging/release-constraints.txt" in script, name
        # An engine already installed at another version is replaced too.
        assert "packaging/check_ai_engine.py" in script, name
    for workflow in ("tests.yml", "package-smoke.yml", "release.yml"):
        for line in read(f".github/workflows/{workflow}").splitlines():
            if "pip install" in line and "ai" in line and "llama-cpp" in line:
                assert "--constraint packaging/release-constraints.txt" in line, line


def _script(folder, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / folder / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_an_engine_at_another_version_is_noticed(monkeypatch):
    check = _script("packaging", "check_ai_engine")
    pinned = check.pinned_version()
    assert re.fullmatch(r"\d+(\.\d+)+", pinned)
    monkeypatch.setattr(check, "installed_version", lambda: pinned)
    assert check.main() == 0
    monkeypatch.setattr(check, "installed_version", lambda: f"{pinned}.1")
    assert check.main() == 1
    monkeypatch.setattr(check, "installed_version", lambda: None)
    assert check.main() == 1


def test_an_engine_built_for_newer_processors_only_is_refused():
    portable = _script("scripts", "check_engine_portability")
    good = "  10: vfmadd231ps %ymm1,%ymm2,%ymm3\n  18: movaps %xmm0,%xmm1\n"
    assert portable.avx512_instructions(good) == 0
    assert portable.avx512_instructions(good + "  20: vaddps %zmm1,%zmm2,%zmm3\n") == 1
    assert portable.avx512_instructions("  8: vmovups %ymm1{%k1},(%rax)\n") == 1
    assert "check_engine_portability.py" in read(".github/workflows/tests.yml")


def test_the_installed_app_is_asked_for_a_real_suggestion():
    """The smoke test only started the app, so an engine that crashes on its
    first request passed it."""
    smoke = read("packaging/smoke_test.ps1")
    assert "/api/ai/words" in smoke
    assert "engine_problem" in smoke


def test_the_checked_installer_can_be_downloaded_with_its_checksum():
    """The test build people try is the one the smoke check installed."""
    workflow = (ROOT / ".github/workflows/package-smoke.yml").read_text(encoding="utf-8")
    checked = workflow.index("smoke_test.ps1")
    assert "Get-FileHash" in workflow[checked:]
    upload = workflow.index("actions/upload-artifact", checked)
    assert "test-build" in workflow[upload:]
    assert ".sha256" in workflow[upload:]


def test_a_test_build_version_cannot_be_released_by_a_tag():
    workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
    pattern = re.search(r"-notmatch '([^']+)'", workflow).group(1)
    assert not re.match(pattern, "v2.4.0rc1")
    assert re.match(pattern, "v2.4.0")
